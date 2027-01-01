"""Volitelné AI čtení. Přihlašovací údaje vlastní Codex, trvale jsou jen v šifrovaném řádku DB."""

import base64
import hashlib
import io
import json
import re
from contextlib import contextmanager
from datetime import timedelta
from queue import Empty, Queue
from threading import Thread

from cryptography.fernet import Fernet, InvalidToken
from django.conf import settings
from django.contrib.sessions.models import Session
from django.db import connection, connections, transaction
from django.utils import timezone
from PIL import Image, ImageDraw, ImageFont
from rest_framework import serializers

from apps.accounts.models import User
from apps.audit.models import record
from apps.core.errors import Problem
from apps.refuelings.serializers import RefuelingInput
from apps.refuelings.services import require_tag
from apps.vehicles.services import lock_users

from . import codex_client
from .models import IntegrationSetting


def cipher():
    return Fernet(
        base64.urlsafe_b64encode(
            hashlib.sha256((settings.SECRET_KEY + ":tanklog:codex:v1").encode()).digest()
        )
    )


def load():
    row = IntegrationSetting.objects.filter(pk="codex").first()
    if not row:
        return IntegrationSetting(name="codex", version=0), {"state": "local"}
    try:
        state = json.loads(cipher().decrypt(row.encrypted_secret.encode()))
    except InvalidToken, ValueError:
        return row, {"state": "broken"}
    if state["state"] == "pending" and row.updated_at < timezone.now() - timedelta(minutes=15):
        state = {"state": "expired"}
    return row, state


def store(row, state, *, changed=True):
    row.encrypted_secret = cipher().encrypt(json.dumps(state).encode()).decode()
    if changed:
        row.version += 1
    row.save()


def status(state):
    mode = state["state"]
    return {
        "state": mode if mode in ("active", "error", "broken") else "local",
        "checked_at": state.get("checked_at"),
    }


def tag(row):
    return f'"codex:{row.version}"'


@transaction.atomic
def locked(request=None):
    if request is not None:
        lock_users(request, admin=True)
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_advisory_xact_lock(83641528)")
    row, state = load()
    if request is not None:
        require_tag(request, tag(row))
    return row, state


@contextmanager
def exclusive():
    # Jeden obnovovací token smí v daný okamžik použít jen jeden proces. Ostatní fotky čte Tesseract.
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_try_advisory_lock(83641529)")
        acquired = cursor.fetchone()[0]
    try:
        yield acquired
    finally:
        if acquired:
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_advisory_unlock(83641529)")


def login_worker(version, actor_id, epoch, session_id, challenge):
    def active():
        return IntegrationSetting.objects.filter(pk="codex", version=version).exists()

    state = {}
    try:
        try:
            with codex_client.session(state) as client:
                models = client.login(challenge.put, active)
            if not state.get("auth"):
                raise codex_client.Unavailable
            state.update(state="ready", models=models, efforts=client.efforts)
        except Exception:
            # Výjimky klienta mohou obsahovat přihlašovací údaje. Nikdy je nelogovat.
            state = {"state": "failed"}
        with transaction.atomic():
            admin = (
                User.objects.select_for_update()
                .filter(
                    pk=actor_id,
                    auth_epoch=epoch,
                    system_role="ADMIN",
                    is_active=True,
                    must_change_password=False,
                )
                .first()
            )
            row, current = locked()
            if row.version != version or current["state"] != "pending":
                return
            if (
                not admin
                or not Session.objects.filter(session_key=session_id, expire_date__gt=timezone.now()).exists()
            ):
                state = {"state": "failed"}
            store(row, state)
    finally:
        challenge.put(None)
        connections.close_all()


def start_login(request):
    with transaction.atomic():
        row, state = locked(request)
        if state.get("auth") or state["state"] == "pending":
            raise Problem("already_connected", "Nejdříve odpojte stávající připojení.", 409)
        store(row, {"state": "pending"})
        record(request, "integration.codex_login_started")
    queue = Queue()
    Thread(
        target=login_worker,
        args=(row.version, request.user.pk, request.user.auth_epoch, request.session.session_key, queue),
        daemon=True,
    ).start()
    try:
        code = queue.get(timeout=15)
    except Empty:
        code = None
    with transaction.atomic():
        lock_users(request, admin=True)
        current, data = locked()
        if not code or current.version != row.version or data["state"] != "pending":
            if current.version == row.version:
                store(current, {"state": "failed"})
            code = None
    if not code:
        raise Problem(
            "codex_unavailable", "Přihlašovací kód se nepodařilo získat. Zkontrolujte dostupnost Codexu.", 503
        )
    return code


def disconnect(request):
    with transaction.atomic():
        row, _ = locked(request)
        store(row, {"state": "local"})
        record(request, "integration.codex_disconnected")


def infer(state, raw, model, meter):
    with codex_client.session(state, timeout=22) as client:
        return client.read(raw, model, meter, state.get("effort", ""))


def sample():
    image = Image.new("RGB", (640, 180), "white")
    ImageDraw.Draw(image).text((35, 45), "ODO 123456 km", fill="black", font=ImageFont.load_default(size=72))
    output = io.BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


def available_efforts(state):
    models = state.get("models") or []
    catalog = state.get("efforts")
    if models and catalog is None:
        try:
            catalog = codex_client.local_efforts()
        except codex_client.Unavailable, OSError, ValueError, KeyError, TypeError:
            return {}
    return {model: catalog.get(model, []) for model in models} if catalog else {}


def configure(request, action, model, effort=""):
    with exclusive() as acquired:
        if not acquired:
            raise Problem("codex_busy", "Právě se čte fotografie. Zkuste to za chvíli.", 409)
        with transaction.atomic():
            row, state = locked(request)
            if not state.get("auth") or (action == "enable" and model not in state["models"]):
                raise serializers.ValidationError("Připojte účet a vyberte dostupný obrazový model.")
        previous_effort = state.get("effort", "")
        if action == "enable" and effort and effort not in available_efforts(state).get(model, []):
            raise serializers.ValidationError(
                {"effort": "Tuto úroveň model nepodporuje. Obnovte seznam modelů."}
            )
        success = False
        try:
            if action == "refresh":
                with codex_client.session(state) as client:
                    state["models"] = client.models()
                    state["efforts"] = client.efforts
                success = True
            else:
                trial = {**state, "effort": effort}
                try:
                    success = infer(trial, sample(), model, True).get("odometer_km") == "123456"
                finally:
                    # Codex mohl během zkoušky obnovit přihlášení i při chybném čtení.
                    state["auth"] = trial["auth"]
        except Exception:
            pass
        with transaction.atomic():
            current, _ = locked(request)
            if action == "enable":
                if success:
                    state.update(
                        state="active", model=model, effort=effort, checked_at=timezone.now().isoformat()
                    )
                elif model == state.get("model") and effort == previous_effort:
                    state.update(state="error", checked_at=timezone.now().isoformat())
            store(current, state, changed=success)
            record(request, "integration.codex_" + action, changes={"success": success})
        if not success:
            raise Problem(
                "codex_test_failed",
                "Codex neodpověděl správně. Ověřte přihlášení, limit a zvolený model.",
                503,
            )


def mileage(value):
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,8}", value):
        return str(int(value))
    return None


def suggestions(data):
    fields = RefuelingInput()
    result = {}
    for key in codex_client.FIELDS:
        value = data.get(key)
        if not isinstance(value, str) or not value.strip() or len(value) > 120:
            continue
        if key in ("liters", "total_amount", "unit_price_entered"):
            if not re.fullmatch(r"[0-9]{1,9}(?:[.,][0-9]{1,4})?", value):
                continue
            value = value.replace(",", ".")
        if key == "odometer_km":
            value = mileage(value)
            if value is None:
                continue
        if key == "station_custom_name" and not value.isprintable():
            continue
        try:
            parsed = fields.fields[key].run_validation(value)
            if key == "date":
                fields.validate_date(parsed)
        except serializers.ValidationError:
            continue
        result[key] = {"value": value.strip(), "source": "Codex"}
    if result.get("station_code", {}).get("value") != "OTHER":
        result.pop("station_custom_name", None)
    elif not result.get("station_custom_name"):
        result.pop("station_code")
    return result


def read(raw, meter=False):
    with exclusive() as acquired:
        if not acquired:
            return None
        row, state = load()
        if not state.get("auth") or not state.get("model"):
            return None
        try:
            data = infer(state, raw, state["model"], meter)
            value = mileage(data.get("odometer_km")) if meter else suggestions(data)
            state["state"] = "active"
        except Exception:
            state["state"] = "error"
            value = None
        state["checked_at"] = timezone.now().isoformat()
        with transaction.atomic():
            current, _ = locked()
            if current.version != row.version:
                return None
            store(current, state, changed=False)
        return value
