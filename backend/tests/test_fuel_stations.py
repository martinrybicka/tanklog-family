from datetime import date

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError

from apps.refuelings.management.commands.import_fuel_stations import collect, insert
from apps.refuelings.models import FuelStation

from .conftest import login

pytestmark = pytest.mark.django_db
URL = "/api/v1/fuel-stations/"


def sample():
    return collect(
        [
            [1.0, "Hlavní 5", "u mostu", "123 45", "Žďár", "0001", 41000.0, "x", "x", "", "", "", "", ""],
            [3.0, "Hlavní 5", "u mostu", "123 45", "Žďár", "0001", 42000.0, "", "", "x", "", "", "", ""],
            [4.0, "Lesní", "", "012 34", "Aš", "0002", 43000.0, "", "", "", "x", "", "", ""],
        ],
        datemode=0,
    )


def test_import_does_not_merge_shared_addresses_or_replace_existing_rows():
    assert insert(sample()) == 3
    assert insert(sample()) == 0
    assert FuelStation.objects.count() == 3
    station = FuelStation.objects.get(source_number=1)
    assert station.opened_on == date(2012, 4, 1)
    assert station.fuels == ["Benzín", "Nafta"]
    changed = sample()
    changed[0].street = "Jiná"
    changed[-1].source_number = 5
    with pytest.raises(CommandError):
        insert(changed)
    station.refresh_from_db()
    assert station.street == "Hlavní 5"
    assert not FuelStation.objects.filter(source_number=5).exists()


def test_import_rejects_unknown_file_before_parsing(tmp_path):
    path = tmp_path / "stanice.xls"
    path.write_bytes(b"neocekavany obsah")
    with pytest.raises(CommandError, match="SHA-256"):
        call_command("import_fuel_stations", file=path)
    assert not FuelStation.objects.exists()


def test_catalog_is_private_and_read_only(client, users):
    insert(sample())
    assert client.get(URL, {"q": "zdar"}).status_code in (401, 403)
    assert login(client, "user").status_code == 200
    assert client.get(URL, {"q": "x"}).status_code == 400
    assert client.get(URL, {"q": "Lesni"}).json()["results"][0]["postcode"] == "012 34"
    assert client.get(URL, {"q": "Aš"}).json()["count"] == 1
    assert client.get(URL, {"q": "123 45"}).json()["count"] == 2
    params = {"q": "MOSTU zdar 12345", "page_size": 1}
    page = client.get(URL, params).json()
    assert page["count"] == 2
    assert page["next"]
    assert page["results"][0]["label"] == "Žďár · Hlavní 5 · u mostu"
    assert page["results"][0]["fuels"] == ["Benzín", "Nafta"]
    assert client.get(URL, {**params, "page": 2}).json()["results"][0]["fuels"] == ["LPG"]
    assert client.get(URL, {"q": "neexistuje"}).json()["count"] == 0
