import hashlib
from datetime import date
from pathlib import Path
from urllib.request import urlopen

import xlrd
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from apps.refuelings.models import FuelStation
from apps.refuelings.stations import normalize

SOURCE = "https://mpo.gov.cz/assets/cz/energetika/statistika/statistika-a-evidence-cerpacich-a-dobijecich-stanic/2026/11/Seznam-verejnych-cerpacich-stanic-pohonnych-hmot-stav-k-04-11-2026.xls"
SHA256 = "bdcf78a285bf668ab2c80d338478e61f2288c3c444446a4835060e1592dd5d53"
SNAPSHOT = date(2026, 11, 4)
FUELS = ("Benzín", "Nafta", "LPG", "CNG", "LNG", "Vodík", "Ostatní")


def collect(rows, datemode):
    stations = []
    for number, street, location, postcode, municipality, lau, opened, *flags in rows:
        street, location, postcode, municipality = (
            s.strip() for s in (street, location, postcode, municipality)
        )
        station = FuelStation(
            source_date=SNAPSHOT,
            source_number=int(number),
            municipality=municipality,
            street=street,
            location=location,
            postcode=postcode,
            lau1=lau.strip(),
            opened_on=xlrd.xldate_as_datetime(opened, datemode).date(),
            fuels=[name for name, flag in zip(FUELS, flags, strict=True) if flag == "x"],
            search_text=normalize(" ".join([municipality, street, location, postcode])),
        )
        if not station.fuels or len(station.label) > 120:
            raise CommandError(f"Neplatná data na řádku MPO {number}.")
        stations.append(station)
    return stations


@transaction.atomic
def insert(stations):
    existing = {s.source_number: s for s in FuelStation.objects.filter(source_date=SNAPSHOT)}
    additions = []
    for station in stations:
        saved = existing.get(station.source_number)
        if saved is None:
            additions.append(station)
        elif any(
            getattr(saved, f.name) != getattr(station, f.name)
            for f in FuelStation._meta.fields
            if not f.primary_key
        ):
            raise CommandError(f"Řádek MPO {station.source_number} se liší. Import byl zrušen.")
    FuelStation.objects.bulk_create(additions, batch_size=500)
    return len(additions)


class Command(BaseCommand):
    help = "Doplní veřejné stanice z ověřeného seznamu MPO. Existující řádky nepřepisuje."

    def add_arguments(self, parser):
        parser.add_argument("--file", type=Path, help="Místní kopie původního XLS místo stažení od MPO.")

    def handle(self, *args, **options):
        try:
            if options["file"]:
                data = options["file"].read_bytes()
            else:
                with urlopen(SOURCE, timeout=30) as response:
                    data = response.read(2_000_000)
        except OSError as exc:
            raise CommandError(f"Nelze načíst seznam MPO. {exc}") from exc
        if hashlib.sha256(data).hexdigest() != SHA256:
            raise CommandError("Nesouhlasí SHA-256 vydání MPO. Nic se neuložilo.")
        with xlrd.open_workbook(file_contents=data) as book:
            sheet = book.sheet_by_name("Seznam_CS_MPO")
            stations = collect((sheet.row_values(i) for i in range(2, sheet.nrows)), book.datemode)
        if len(stations) != 3808 or len({s.source_number for s in stations}) != len(stations):
            raise CommandError("Nesouhlasí počet nebo čísla řádků MPO.")
        count = insert(stations)
        self.stdout.write(f"MPO {SNAPSHOT}, načteno {len(stations)}, přidáno {count}.")
