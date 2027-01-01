import csv
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path

from django.conf import settings
from django.db import transaction
from django.shortcuts import get_object_or_404
from django.utils import timezone
from PIL import Image, ImageChops, ImageFilter, ImageOps

from apps.audit.models import record
from apps.core.errors import Problem
from apps.refuelings import services as fuel
from apps.refuelings.models import ReceiptAttachment
from apps.refuelings.selectors import refueling_for
from apps.vehicles.selectors import vehicle_for

from . import ai_reader
from .integrations import reserve
from .models import IntegrationGate, ReceiptExtraction

# Mezery tisíců se přijímají jen ve skupinách po třech, ne jako oddělovač sloupců.
MONEY_NUMBER = r"(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?(?![\d.,])"


def decimal_text(value):
    return re.sub(r"\s", "", value).replace(",", ".")


FUEL_PATTERNS = {
    "PETROL": r"\b(?:benz[ií]n|natural|(?:efecta|verva|ba)\s*(?:95|98|100))\b",
    "DIESEL": r"\b(?:nafta|diesel)\b",
    "LPG": r"\b(?:lpg|autoplyn)\b",
    "ETHANOL": r"\b(?:ethanol|e85)\b",
}


TAX_LINE = re.compile(r"\b(?:da[nň]|dph|z[aá]klad|spot[rř]ebn[ií]|storno)\b|/\s*1\s?000\s*l\b", re.I)
PRODUCT = re.compile(
    r"(?<![\d.,+\-])(\d{1,4}[.,]\d{1,3})\s*(?:[lI|01]\s*)?[x×*]\s*(?:—-?\s*)?"
    r"(\d{1,3}(?:[.,]| )\d{2})(?!\d)",
    re.I,
)
COLUMNS = re.compile(
    r"(?<![\d.,+\-])(\d{1,4}[.,]\d{1,3})\s+(\d{1,3}[.,]\d{2})(?![\d.,])"
    r"(?:\s+(\d{1,6}[.,]\d{2}))?"
)


def fuel_kinds(text):
    return {kind for kind, pattern in FUEL_PATTERNS.items() if re.search(pattern, text, re.I)}


def consistent_product(quantity, price, amount):
    # Sloupce s pouhými dvěma desetinnými místy mohou být zaokrouhlené oba.
    tolerance = quantity * Decimal("0.005") + Decimal("0.01")
    if quantity.as_tuple().exponent == -2:
        tolerance += price * Decimal("0.005")
    return abs(quantity * price - amount) <= tolerance


def table_suggestions(lines, found):
    """Potvrzení řádku paliva přes cenu a nezávisle přečtenou částku."""
    if len({Decimal(item["value"]) for item in found.get("total_amount", [])}) > 1:
        return {}
    payments = {Decimal(item["value"]): item for item in found.get("total_amount", [])}
    candidates = {}
    partial = {}
    evidence = {}
    for text, confidence in lines:
        if re.search(r"\bstorno\b", text, re.I):
            return {}
        # Rekapitulace DPH může doložit zaplacenou částku pouze shodou s násobením.
        for value in re.findall(r"(?<![\d.,+\-])(\d{1,6}[.,]\d{2})(?!\d)", text):
            evidence[Decimal(decimal_text(value))] = {
                "value": decimal_text(value),
                "confidence": str(min(confidence, 50)),
                "source": text[:250],
            }
        match = re.search(r"\bPRODEJ\s*[:=]?\s*(" + MONEY_NUMBER + r")\s*(?:K[čc]|CZK)\b", text, re.I)
        if match and "total_amount" not in found:
            value = decimal_text(match[1])
            payments[Decimal(value)] = {
                "value": value,
                "confidence": str(min(confidence, 50)),
                "source": text[:250],
            }
    if len(payments) > 1 or len(evidence) > 300:
        return {}
    evidence.update(payments)
    for i, (text, confidence) in enumerate(lines):
        if TAX_LINE.search(text):
            continue
        nearby = " ".join(line for line, _ in lines[max(0, i - 3) : i + 2])
        kinds = fuel_kinds(nearby)
        if len(kinds) > 1:
            continue
        match = PRODUCT.search(text)
        if not match:
            if not re.search(r"mno[zž]stv|dph\s*%|cena\s*/", nearby, re.I) and not (kinds and payments):
                continue
            match = COLUMNS.search(text)
            # Nespojujeme předchozí palivo s druhou položkou (např. občerstvením).
            if kinds and not fuel_kinds(text):
                before = [line for line, _ in reversed(lines[max(0, i - 3) : i])]
                fuel_index = next((idx for idx, line in enumerate(before) if fuel_kinds(line)), None)
                if fuel_index is None or any(COLUMNS.search(line) for line in before[:fuel_index]):
                    continue
        if not match:
            continue
        quantity = Decimal(decimal_text(match[1]))
        price = Decimal(match[2].replace(" ", ".").replace(",", "."))
        if quantity <= 0 or price <= 0:
            continue
        # Nepřevádíme jiné nákupy ani částky odhadnuté z ceny na tankování.
        # Při ztrátě počáteční číslice množství musí souhlasit částka na řádku
        # i nezávisle přečtená platba. Bez jediné možné opravy se množství nenavrhuje.
        quantity_text = decimal_text(match[1])
        if (
            match.re == COLUMNS
            and kinds
            and match[3]
            and len(payments) == 1
            and Decimal(decimal_text(match[3])) in payments
            and re.fullmatch(r"\d\.\d{2}", quantity_text)
        ):
            payment = next(iter(payments))
            options = [Decimal(str(prefix) + quantity_text) for prefix in range(10)]
            possible = [value for value in options if consistent_product(value, price, payment)]
            if len(possible) == 1:
                quantity = possible[0]
                quantity_text = str(quantity)
        matches = {
            value: item
            for value, item in evidence.items()
            if value > 0 and consistent_product(quantity, price, value)
        }
        # U některých tiskáren je cena za litr před slevou. Použijeme jen
        # přímo vytištěné množství, žádné dopočítávání ceny ani množství.
        if not matches and match.re == PRODUCT:
            repeated = {}
            if re.search(r"\(\s*\d+[.,]\d{3}", text) and re.search(r"czk|k[čc]", text, re.I):
                # Celková částka položky nad násobením se musí opakovat i níže.
                for prev, _ in lines[max(0, i - 2) : i]:
                    for value in re.findall(r"(?<![\d.,+\-])(\d{1,6}[.,]\d{2})(?!\d)", prev):
                        amount = Decimal(decimal_text(value))
                        if amount > price and amount in evidence and evidence[amount]["source"] != prev[:250]:
                            repeated[amount] = evidence[amount]
            if len(repeated) == 1:
                matches = repeated
            elif kinds and len(payments) == 1 and re.search(r"\d[.,]\d{3}\s*[x×]", text, re.I):
                matches = payments
        if len(matches) != 1:
            # Čitelný sloupec množství, ale nečitelná nebo zlevněná cena.
            # Jednoznačný řádek musí následovat přímo po názvu paliva.
            if (
                not matches
                and match.re == COLUMNS
                and kinds
                and i
                and fuel_kinds(lines[i - 1][0])
                and re.search(r"mno[zž]stv", nearby, re.I)
                and match[3]
                and "%" in text[: match.start()]
                and quantity >= 10
                and len(payments) == 1
            ):
                item = {"value": quantity_text, "source": text[:250], "confidence": str(min(confidence, 35))}
                partial[(quantity, next(iter(kinds)))] = {
                    "liters": item,
                    "fuel_type": {**item, "value": next(iter(kinds))},
                }
            continue
        amount, payment = next(iter(matches.items()))
        if (
            not kinds
            and amount not in payments
            and not (match.re == PRODUCT and re.search(r"czk|k[čc]", text, re.I))
        ):
            continue
        if (
            match.re == COLUMNS
            and amount not in payments
            and (not match[3] or Decimal(decimal_text(match[3])) != amount)
        ):
            continue
        kind = next(iter(kinds), None)
        item = {
            "value": quantity_text,
            "source": text[:250],
            "confidence": str(min(confidence, 35 if quantity_text != decimal_text(match[1]) else 50)),
        }
        candidate = {"liters": item, "total_amount": payment}
        if kind:
            candidate["fuel_type"] = {**item, "value": kind}
        candidates[(quantity, amount, kind)] = candidate
    if not candidates and len(partial) == 1:
        return next(iter(partial.values()))
    if len(candidates) != 1:
        return {}
    return next(iter(candidates.values()))


def fuel_row(text):
    """Množství za názvem paliva; nejednoznačnou číslici 1 ověřuje cena × litry."""
    if not fuel_kinds(text):
        return {}
    quantity = re.search(
        r"(?<![\d.,+-])(\d{1,4}[.,]\d{1,3})\s*(lit(?:ru|rů|ry)?|[lI1|])\.?(?=\s|$)", text, re.I
    )
    if not quantity:
        return {}
    liters = decimal_text(quantity[1])
    if Decimal(liters) <= 0:
        return {}
    money = re.findall(r"(?<![\d.,])(" + MONEY_NUMBER + r")\s*(?:K[čc]|CZK)\b", text[quantity.end() :], re.I)
    consistent = False
    if len(money) == 2:
        price, amount = (Decimal(decimal_text(value)) for value in money)
        consistent = price > 0 and abs(Decimal(liters) * price - amount) <= Decimal("0.01")
    ambiguous = quantity[2] in ["1", "I", "i", "|"]
    if quantity[2] == "1" and not consistent:
        return {}
    result = {"liters": (liters, ambiguous)}
    if consistent:
        result["unit_price_entered"] = (decimal_text(money[0]), ambiguous)
    return result


def parse_tsv(tsv):
    lines = {}
    for token in csv.DictReader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE):
        text = token.get("text", "").strip()
        if not text:
            continue
        key = tuple(token.get(v, "") for v in ["page_num", "block_num", "par_num", "line_num"])
        try:
            confidence = max(0, min(100, float(token.get("conf", "0"))))
        except ValueError:
            confidence = 0
        line = lines.setdefault(key, [])
        line.append((text, confidence))
    raw = "\n".join(" ".join(word for word, _ in tokens) for tokens in lines.values())[:60000]
    suggestions = {}
    patterns = {
        "liters": r"(?:litry|litru|mnozstvi|množství|objem)\s*[:=]?\s*(\d+[.,]\d{1,3})\s*(?:lit(?:ru|rů|ry)?|[lI1|])(?=\s|$|[.,;])",
        "unit_price_entered": r"(?:cena\s*(?:za\s*)?(?:litr|/l)|kc/l|kč/l)\s*[:=]?\s*(\d+[.,]\d{1,4})",
        "total_amount": (
            r"\b(?:celkem(?:\s+k\s*[úu]hrad[eě])?|celkova castka|celková částka|total|k\s*[úu]hrad[eě])\s*[:=]?\s*("
            + MONEY_NUMBER
            + r")(?=\s*(?:K[čc]\b|CZK\b|$|[|&=]))"
        ),
        "odometer_km": r"(?:tachometr|stav km|km)\s*[:=]?\s*(\d{1,8})\b",
    }
    found = {}
    receipt_lines = []
    merchant_header = True
    for tokens in lines.values():
        text = " ".join(word for word, _ in tokens)
        confidence = round(min(value for _, value in tokens), 1)
        text = re.sub(r"(?<=\d),\s+(?=\d)", ",", text)
        receipt_lines.append((text, confidence))
        for field, pattern in patterns.items():
            if field == "total_amount" and TAX_LINE.search(text):
                continue
            match = re.search(pattern, text, re.I)
            if match:
                value = decimal_text(match[1])
                found.setdefault(field, []).append(
                    {
                        "value": value,
                        "confidence": str(
                            min(confidence, 50)
                            if field == "liters" and re.search(r"\d\s*[I1|](?=\s|$|[.,;])", text)
                            else confidence
                        ),
                        "source": text[:250],
                    }
                )
        row = fuel_row(text)
        if row or re.search(r"\b(?:palivo|produkt)\s*[:=]", text, re.I):
            for kind, pattern in FUEL_PATTERNS.items():
                if re.search(pattern, text, re.I):
                    found.setdefault("fuel_type", []).append(
                        {
                            "value": kind,
                            "confidence": str(confidence),
                            "source": text[:250],
                        }
                    )
        if row:
            merchant_header = False
        if merchant_header:
            merchant = re.search(
                r"(?<!\w)([^\W\d_][\w&'’.-]*(?:\s+[\w&'’.-]+){0,6})\s+"
                r"(?:s\.?\s*r\.?\s*o\.?|a\.?\s*s\.?)(?=\s|$|[|=])",
                re.sub(r"(?i)\b(?:provozovatel|prodávající|dodavatel)\s*[:=-]?\s*", "", text),
            )
            explicit = re.search(r"název\s+(?:čerpací\s+)?stanice\s*[:=]\s*([^|=]{3,80})", text, re.I)
            name = (merchant[1] if merchant else explicit[1].strip() if explicit else "").strip()
            if name and len(name) <= 120:
                found.setdefault("station_custom_name", []).append(
                    {
                        "value": name,
                        "confidence": str(confidence),
                        "source": text[:250],
                    }
                )
        for field, (value, ambiguous) in row.items():
            found.setdefault(field, []).append(
                {
                    "value": value,
                    "confidence": str(min(confidence, 50) if ambiguous else confidence),
                    "source": text[:250],
                }
            )
        match = re.search(r"\b(\d{1,2})[./]\s*(\d{1,2})[.,/]\s*(20\d{2})\b", text)
        if not match and re.search(r"datum|duzp|doklad", text, re.I):
            match = re.search(r"\b(\d{1,2})[.,/](\d{1,2})[.,/ ](20\d{2})\b", text)
        if match:
            try:
                value = date(int(match[3]), int(match[2]), int(match[1]))
            except ValueError:
                continue
            if value <= timezone.localdate():
                found.setdefault("date", []).append(
                    {
                        "value": str(value),
                        "confidence": str(confidence),
                        "source": text[:250],
                    }
                )
        for code in ["ORLEN", "SHELL", "MOL", "OMV", "EUROOIL", "TANK ONO"]:
            if re.search(r"\b" + re.escape(code) + r"\b", text, re.I):
                found.setdefault("station_code", []).append(
                    {
                        "value": "TANK_ONO" if code == "TANK ONO" else code,
                        "confidence": str(confidence),
                        "source": text[:250],
                    }
                )
    for field, values in found.items():
        if len({item["value"] for item in values}) == 1:
            suggestions[field] = max(values, key=lambda item: Decimal(item["confidence"]))
    table = table_suggestions(receipt_lines, found)
    if "liters" not in found or (
        "liters" in suggestions
        and table
        and Decimal(suggestions["liters"]["value"]) == Decimal(table["liters"]["value"])
    ):
        for field, candidate in table.items():
            if field not in found:
                suggestions[field] = candidate
    # Známý řetězec a vlastní název jsou v API vzájemně výlučné.
    if "station_code" in found:
        suggestions.pop("station_custom_name", None)
    elif "station_custom_name" in suggestions:
        suggestions["station_code"] = {**suggestions["station_custom_name"], "value": "OTHER"}
    return raw, suggestions


@transaction.atomic
def acquire():
    now = timezone.now()
    for slot in range(2):
        gate, _ = IntegrationGate.objects.get_or_create(
            name=f"ocr-slot-{slot}", defaults={"window": now - timedelta(seconds=60)}
        )
        gate = IntegrationGate.objects.select_for_update().get(pk=gate.pk)
        if gate.window <= now:
            gate.window = now + timedelta(seconds=45)
            gate.save(update_fields=["window"])
            return gate.pk, gate.window
    raise Problem("ocr_busy", "OCR právě zpracovává jiné účtenky. Zkuste to později.", 429)


def engine(raw, psm=6):
    binary = shutil.which(settings.OCR_BINARY)
    data = Path(settings.OCR_DATA)
    if not binary or not data.exists():
        raise Problem(
            "ocr_not_configured",
            "Lokální OCR není nainstalované. Údaje lze zadat ručně.",
            503,
        )
    try:
        version = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Problem(
            "ocr_not_configured", "OCR engine není dostupný. Údaje lze zadat ručně.", 503
        ) from error
    if "tesseract 5.5.4" not in version.stdout:
        raise Problem("ocr_not_configured", "OCR neodpovídá zamčené verzi 5.5.4.", 503)
    lock = json.loads(Path(settings.OCR_LOCK_FILE).read_text())
    for language, spec in lock["models"].items():
        path = data / (language + ".traineddata")
        if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest() != spec["sha256"]:
            raise Problem("ocr_not_configured", "OCR modely neodpovídají zamčeným součtům.", 503)
    deadline = time.monotonic() + 15
    with tempfile.TemporaryDirectory(prefix="tanklog-ocr-") as folder:
        folder = Path(folder)
        with Image.open(io.BytesIO(raw)) as image:
            image = ImageOps.exif_transpose(image).convert("L")
        if psm == "odometer":
            image = ImageOps.autocontrast(image)
            if image.resize((1, 1)).getpixel((0, 0)) < 115:
                image = ImageOps.invert(image)
            text, _ = scan(image, folder, binary, data, 6, 2100, deadline)
            if not odometer_value(text):
                extra, _ = scan(image, folder, binary, data, 11, 2400, deadline)
                text += "\n" + extra
            return text, {}
        text, fields = scan(image, folder, binary, data, psm, 2000, deadline)
        if psm != 6:
            return text, fields
        for layout, size in [(4, 3800), (11, 2600)]:
            if {"date", "liters", "total_amount", "fuel_type", "station_code"} <= fields.keys():
                break
            if time.monotonic() >= deadline:
                break
            try:
                extra_text, extra_fields = scan(image, folder, binary, data, layout, size, deadline)
            except Problem:
                break
            if (
                "date" in fields
                and "date" in extra_fields
                and fields["date"]["value"] != extra_fields["date"]["value"]
            ):
                fields.pop("date")
                extra_fields.pop("date")
            for key in ("total_amount", "liters"):
                if (
                    key in fields
                    and key in extra_fields
                    and Decimal(fields[key]["value"]) != Decimal(extra_fields[key]["value"])
                ):
                    for dependent in ("liters", "total_amount", "fuel_type", "unit_price_entered"):
                        extra_fields.pop(dependent, None)
                    break
            if "station_code" in fields:
                extra_fields.pop("station_custom_name", None)
            fields = {**extra_fields, **fields}
            if extra_fields:
                text = (text + "\n" + extra_text)[:60000]
        return text, fields


def scan(image, folder, binary, data, psm, max_side, deadline):
    source = folder / "receipt.png"
    output = folder / "output"
    tsv = output.with_suffix(".tsv")
    tsv.unlink(missing_ok=True)
    prepared = image.copy()
    prepared.thumbnail((max_side, max_side))
    if psm == 11:
        # Místní kontrast pro nerovnoměrně osvětlený termopapír.
        background = prepared.filter(ImageFilter.GaussianBlur(radius=12))
        prepared = ImageChops.subtract(background, prepared).point(lambda v: max(0, 255 - max(0, v - 5) * 6))
    prepared.save(source, "PNG")
    command = [
        sys.executable,
        str(Path(__file__).with_name("ocr_worker.py")),
        binary,
        str(source),
        str(output),
        "--tessdata-dir",
        str(data),
        "-l",
        "ces+eng",
        "--oem",
        "1",
        "--psm",
        str(psm),
        "-c",
        "tessedit_create_tsv=1",
    ]
    try:
        process = subprocess.Popen(
            command,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env={
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "OMP_THREAD_LIMIT": "1",
                "LANG": "C.UTF-8",
            },
        )
        try:
            while process.poll() is None:
                if time.monotonic() >= deadline:
                    raise subprocess.TimeoutExpired(command, 15)
                if sys.platform == "darwin":
                    try:
                        memory = subprocess.check_output(
                            ["/bin/ps", "-o", "rss=", "-p", str(process.pid)],
                            text=True,
                        )
                        if int(memory.strip() or "0") > 512 * 1024:
                            raise Problem("ocr_limit", "OCR překročilo limit paměti.", 422)
                    except subprocess.CalledProcessError:
                        pass
                time.sleep(0.05)
            if process.returncode != 0:
                raise Problem(
                    "ocr_failed",
                    "OCR obrázek nezpracovalo. Zadejte údaje ručně.",
                    422,
                )
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
        if not tsv.is_file() or tsv.stat().st_size > 2 * 1024**2:
            raise Problem("ocr_failed", "Výstup OCR je příliš velký.", 422)
        return parse_tsv(tsv.read_text())
    except subprocess.TimeoutExpired as error:
        raise Problem("ocr_timeout", "Rozpoznání překročilo časový limit.", 504) from error


def odometer_value(text):
    labeled, distances = set(), set()
    for line in text.lower().splitlines():
        # Krátká vzdálenost bez popisku může být dojezd nebo denní počítadlo.
        if re.search(r"trip|range|dojezd|servis|service|reset|denn[ií]|\bmi(?:les)?\b|km\s*/\s*h", line):
            continue
        for match in re.finditer(
            r"(?<![\d.,+\-])(?P<label>\b(?:odo(?:meter)?|tachometr|celkem|total)\s*[:=]?\s*)?(?P<km>[0-9]{1,3}(?: [0-9]{3}){1,2}|[0-9]{1,8})(?![\d.,])(?P<unit>\s*km\b)?",
            line,
        ):
            value = ai_reader.mileage(match["km"].replace(" ", ""))
            if value is None:
                continue
            if match["label"]:
                labeled.add(value)
            elif match["unit"] and int(value) >= 10000:
                distances.add(value)
    candidates = labeled or distances
    return next(iter(candidates)) if len(candidates) == 1 else None


def read_receipt(raw):
    fields = ai_reader.read(raw)
    if fields:
        return "", fields, "Codex"
    text, fields = engine(raw)
    return text, fields, "Tesseract 5.5.4 / ces+eng fast / psm6+4+11"


def read_meter(raw):
    value = ai_reader.read(raw, meter=True)
    if value is not None:
        return value, "Codex"
    text, _ = engine(raw, psm="odometer")
    return odometer_value(text), "Tesseract"


def recognize(request, item_id):
    item = refueling_for(request.user, item_id)
    car = vehicle_for(request.user, item.vehicle_id)
    fuel.authorize(request.user, car, "edit", item)
    fuel.require_tag(request, fuel.etag(item))
    receipt = ReceiptAttachment.objects.filter(refueling=item).first()
    if not receipt:
        raise Problem("not_found", "Nejdříve nahrajte účtenku.", 404)
    reserve(request, "ocr", 3, 20)
    slot, lease = acquire()
    try:
        raw, suggestions, source = read_receipt(bytes(receipt.original_bytes))
    finally:
        IntegrationGate.objects.filter(pk=slot, window=lease).update(window=timezone.now())
    with transaction.atomic():
        current, vehicle = fuel.locked_item(request, item_id)
        fuel.authorize(request.user, vehicle, "edit", current)
        actual = ReceiptAttachment.objects.filter(refueling=current).first()
        if not actual or (actual.sha256, actual.version) != (
            receipt.sha256,
            receipt.version,
        ):
            raise Problem("stale_extraction", "Účtenka se změnila. Spusťte OCR znovu.", 412)
        result = ReceiptExtraction.objects.create(
            refueling=current,
            applicant=request.user,
            receipt_hash=receipt.sha256,
            receipt_version=receipt.version,
            engine=source,
            raw_text=raw,
            suggestions=suggestions,
        )

        record(
            request,
            "receipt.recognized",
            result,
            {"engine": result.engine},
            vehicle_id=current.vehicle_id,
        )
        return result


def extraction(request, item_id, result_id):
    item = refueling_for(request.user, item_id)
    result = get_object_or_404(ReceiptExtraction, pk=result_id, refueling=item)
    receipt = ReceiptAttachment.objects.filter(refueling=item).first()
    stale = not receipt or (receipt.sha256, receipt.version) != (
        result.receipt_hash,
        result.receipt_version,
    )
    return {
        "id": str(result.pk),
        "engine": result.engine,
        "suggestions": result.suggestions,
        "raw_text": result.raw_text,
        "stale": stale,
        "created_at": result.created_at,
    }
