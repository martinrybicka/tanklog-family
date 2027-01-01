import io
from unittest.mock import patch

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from PIL import Image

from apps.extensions import ocr
from apps.extensions.models import IntegrationSetting
from apps.family.models import ReceiptDraft
from apps.refuelings.models import ReceiptAttachment, Refueling
from apps.vehicles.models import Vehicle

from .conftest import csrf, login

URL = "/api/v1/admin/integrations/codex/"
STATUS = "/api/v1/ocr/status/"


@pytest.mark.parametrize(
    "text,expected",
    [
        ("ODO 123 456 km\nTRIP 42.6 km\n50 km/h", "123456"),
        ("Dojezd 350 km\n78 420 km", "78420"),
        ("ODO: 000043", "43"),
        ("124503 km\n125555 km", None),
        ("TRIP A 12345 km\n845 km\n20 °C", None),
        ("ODO 1000 mi\n100 km/h\nRANGE 54321 km", None),
        ("TRIP 12.345 km\n80 km/h", None),
        ("ODO 123.6 km", None),
        ("65555 km/h", None),
    ],
)
def test_odometer(text, expected):
    assert ocr.odometer_value(text) == expected


def test_receipt_fields():
    from apps.extensions.ai_reader import suggestions

    fields = suggestions(
        dict(
            date="2025-01-17",
            liters="42,37",
            total_amount="1563.45",
            fuel_type="PETROL",
            station_code="OTHER",
            station_custom_name="PetrolFlex",
            odometer_km="184100",
            note="nepřebírat",
        )
    )
    assert {k: v["value"] for k, v in fields.items()} == dict(
        date="2025-01-17",
        liters="42.37",
        total_amount="1563.45",
        fuel_type="PETROL",
        station_code="OTHER",
        station_custom_name="PetrolFlex",
        odometer_km="184100",
    )
    assert (
        suggestions(
            dict(
                date="2099-12-31",
                liters="-5",
                total_amount="3e4",
                fuel_type="B7",
                station_code="OTHER",
                odometer_km="8.5",
                note="ignorovat",
            )
        )
        == {}
    )


@pytest.mark.django_db
def test_permissions(client, users):
    assert client.get(STATUS).status_code == 403
    login(client, "user")
    assert client.get(STATUS).json() == {"state": "local", "checked_at": None}
    assert client.get(URL).status_code == 403
    assert (
        client.post(URL, {"action": "login"}, format="json", HTTP_X_CSRFTOKEN=csrf(client)).status_code == 403
    )


def change(client, action, model="", tag=None):
    return client.post(
        URL,
        {"action": action, "model": model},
        format="json",
        HTTP_X_CSRFTOKEN=csrf(client),
        HTTP_IF_MATCH=tag or client.get(URL)["ETag"],
    )


@pytest.mark.django_db
def test_setting(admin_client):
    from apps.extensions import ai_reader

    auth = "synthetic-session-for-test"
    row = IntegrationSetting(name="codex")
    ai_reader.store(row, {"auth": auth, "models": ["gpt-example"], "state": "ready"})
    assert auth not in row.encrypted_secret
    assert auth not in str(admin_client.get(URL).json())
    assert change(admin_client, "enable", "gpt-fake").status_code == 400
    tag = admin_client.get(URL)["ETag"]
    with patch.object(ai_reader, "infer", return_value={"odometer_km": "123456"}):
        assert change(admin_client, "enable", "gpt-example").json()["state"] == "active"
    assert change(admin_client, "disconnect", tag=tag).status_code == 412
    assert set(admin_client.get(STATUS).json()) == {"state", "checked_at"}
    with (
        patch.object(ai_reader, "infer", side_effect=TimeoutError),
        patch.object(ocr, "engine", return_value=("text", {})) as local,
    ):
        assert ocr.read_receipt(b"image")[0] == "text"
        local.assert_called_once()
    assert admin_client.get(STATUS).json()["state"] == "error"
    with patch.object(ai_reader, "infer", return_value={"liters": "40.2", "total_amount": "1230"}) as ai:
        with patch.object(ocr, "engine", return_value=("lokální", {})):
            assert ocr.read_receipt(b"image")[1]["liters"]["value"] == "40.2"
    ai.assert_called_once()
    assert admin_client.get(STATUS).json()["state"] == "active"
    assert change(admin_client, "disconnect").json()["state"] == "local"
    assert not ai_reader.load()[1].get("auth")


@pytest.mark.django_db
def test_meter_upload_does_not_save_photo(client, users):
    car = Vehicle.objects.create(
        owner=users["user"], initial_odometer_km=0, name="Test", make="Test", model="Test", fuel_type="PETROL"
    )
    buf = io.BytesIO()
    Image.new("RGB", (80, 80), "white").save(buf, "PNG")

    def send():
        return client.post(
            "/api/v1/family/odometer/",
            {"file": SimpleUploadedFile("test.png", buf.getvalue(), "image/png"), "vehicle_id": str(car.pk)},
            format="multipart",
            HTTP_X_CSRFTOKEN=csrf(client),
        )

    with patch.object(ocr, "engine", return_value=("ODO 65432 km", {})) as local:
        login(client, "other")
        assert send().status_code == 404
        local.assert_not_called()
        login(client, "user")
        assert send().json()["odometer_km"] == "65432"
    assert (
        not ReceiptDraft.objects.exists()
        and not Refueling.objects.exists()
        and not ReceiptAttachment.objects.exists()
    )


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("cancel", [True, False])
def test_device_login_in_separate_worker(admin_client, cancel):
    import time
    from contextlib import contextmanager
    from threading import Event

    from apps.audit.models import AuditEvent
    from apps.extensions import ai_reader

    proceed = Event()
    finished = Event()

    class SyntheticClient:
        efforts = {"gpt-example": ["medium"]}

        def login(self, notify, active):
            notify("TEST-CODE")
            assert proceed.wait(5)
            if not active():
                raise TimeoutError
            return ["gpt-example"]

    @contextmanager
    def session(state):
        try:
            yield SyntheticClient()
            state["auth"] = "synthetic"
        finally:
            finished.set()

    with patch.object(ai_reader.codex_client, "session", session):
        result = change(admin_client, "login")
        assert result.json()["user_code"] == "TEST-CODE"
        assert "TEST-CODE" not in str(admin_client.get(URL).json())
        assert not ai_reader.load()[1].get("auth")
        if cancel:
            assert change(admin_client, "disconnect").status_code == 200
        proceed.set()
        assert finished.wait(5)
        for _ in range(100):
            if ai_reader.load()[1]["state"] != "pending":
                break
            time.sleep(0.02)
        assert ai_reader.load()[1]["state"] == ("local" if cancel else "ready")
        assert "TEST-CODE" not in str(list(AuditEvent.objects.values()))


def test_isolated_app_server_protocol(tmp_path, monkeypatch):
    import sys

    from apps.extensions import ai_reader, codex_client

    fake = tmp_path / "codex"
    fake.write_text(
        f"#!{sys.executable}\n"
        + r"""
import json,os,sys,pathlib
assert os.environ["HOME"]==os.environ["CODEX_HOME"]
assert not os.getenv("DJANGO_SECRET_KEY")
assert pathlib.Path("auth.json").read_text()=="{}"
def send(data):
    print(json.dumps(data),flush=True)
for line in sys.stdin:
    msg=json.loads(line)
    op=msg["method"]
    opts=msg.get("params")
    result={}
    if op=="initialized":
        continue
    if op=="model/list":
        result={"data":[{"model":"gpt-image-test","inputModalities":["image"],"supportedReasoningEfforts":[{"reasoningEffort":"high"}]},{"model":"gpt-text-test","inputModalities":["text"]}]}
    if op=="thread/start":
        assert opts["ephemeral"] and opts["sandbox"]=="read-only" and opts["approvalPolicy"]=="never"
        result={"model":opts["model"],"thread":{"id":"a"}}
    if op=="turn/start":
        assert opts["effort"]=="high"
        assert opts["outputSchema"]["required"]==["odometer_km"]
        assert pathlib.Path(opts["input"][1]["path"]).read_bytes().startswith(b"\xff\xd8")
        pathlib.Path("auth.json").write_text('{"test":1}')
        result={"turn":{"id":"b"}}
    send({"id":msg["id"],"result":result})
    if op=="turn/start":
        send({"method":"item/completed","params":{"threadId":"a","turnId":"b","item":{"type":"agentMessage","text":'{"odometer_km":"123456"}'}}})
        send({"method":"turn/completed","params":{"threadId":"a","turn":{"id":"b","status":"completed"}}})
"""
    )
    fake.chmod(0o700)
    monkeypatch.setenv("TANKLOG_CODEX_BINARY", str(fake))
    state = {"auth": "{}"}
    with codex_client.session(state) as client:
        assert client.models() == ["gpt-image-test"]
        assert client.efforts == {"gpt-image-test": ["high"]}
        assert client.read(ai_reader.sample(), "gpt-image-test", True, "high") == {"odometer_km": "123456"}
    assert state["auth"] == '{"test":1}'
    assert not client.home.exists()


@pytest.mark.django_db
def test_ai_first_meter_and_invalid_response_fallback():
    from apps.extensions import ai_reader

    row = IntegrationSetting(name="codex")
    ai_reader.store(row, {"auth": "synthetic", "state": "active", "model": "gpt-example"})
    with (
        patch.object(ai_reader, "infer", return_value={"odometer_km": "90001"}),
        patch.object(ocr, "engine") as local,
    ):
        assert ocr.read_meter(b"test") == ("90001", "Codex")
        local.assert_not_called()
    with (
        patch.object(ai_reader, "infer", return_value={"odometer_km": None}),
        patch.object(ocr, "engine", return_value=("ODO 90001 km", {})),
    ):
        assert ocr.read_meter(b"test") == ("90001", "Tesseract")


@pytest.mark.django_db
def test_effort_scoped_to_model_and_used_for_both_photos(admin_client):
    from apps.extensions import ai_reader

    state = {
        "auth": "test",
        "state": "active",
        "models": ["gpt-example", "gpt-fast"],
        "model": "gpt-fast",
        "efforts": {"gpt-example": ["low", "medium"], "gpt-fast": ["low"]},
        "effort": "low",
    }
    ai_reader.store(IntegrationSetting(name="codex"), state)

    def enable(model, level):
        return admin_client.post(
            URL,
            {"action": "enable", "model": model, "effort": level},
            format="json",
            HTTP_X_CSRFTOKEN=csrf(admin_client),
            HTTP_IF_MATCH=admin_client.get(URL)["ETag"],
        )

    with patch.object(ai_reader, "infer", return_value={"odometer_km": "123456"}) as ai:
        assert enable("gpt-fast", "medium").status_code == 400
        assert enable("gpt-example", "invented").status_code == 400
        ai.assert_not_called()
        result = enable("gpt-example", "medium")
        assert result.status_code == 200
        assert result.json()["effort"] == "medium" and result.json()["efforts"] == state["efforts"]
        assert ai.call_args.args[0]["effort"] == "medium"
        assert ocr.read_meter(b"img") == ("123456", "Codex")
        assert ai.call_args.args[0]["effort"] == "medium"
        assert ocr.read_receipt(b"img")[2] == "Codex"
        assert ai.call_args.args[0]["effort"] == "medium"
        ai.side_effect = TimeoutError
        assert enable("gpt-example", "low").status_code == 503
        assert ai_reader.load()[1]["effort"] == "medium"
        assert ai_reader.load()[1]["state"] == "active"
    assert "effort" not in admin_client.get(STATUS).json()


@pytest.mark.django_db
def test_previous_connection_reads_effort_catalog_without_writing(admin_client):
    from apps.extensions import ai_reader

    state = {"auth": "test", "state": "active", "models": ["gpt-test"], "model": "gpt-test"}
    row = IntegrationSetting(name="codex")
    ai_reader.store(row, state)
    with patch.object(
        ai_reader.codex_client, "local_efforts", return_value={"gpt-test": ["medium"], "gpt-hidden": ["low"]}
    ):
        response = admin_client.get(URL)
        assert response.json()["efforts"] == {"gpt-test": ["medium"]}
        assert response.json()["effort"] == ""
    assert ai_reader.load()[1] == state
