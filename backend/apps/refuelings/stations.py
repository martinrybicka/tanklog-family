import re
import unicodedata

from django.db.models import Max
from rest_framework import serializers

from apps.core.serializers import StrictSerializer

from .models import FuelStation


def normalize(value):
    decomposed = unicodedata.normalize("NFKD", value.casefold())
    folded = "".join(c for c in decomposed if not unicodedata.combining(c))
    return re.sub(r"\b(\d{3})\s+(\d{2})\b", r"\1\2", folded)


class StationQuery(StrictSerializer):
    q = serializers.CharField(min_length=2, max_length=100)
    page = serializers.IntegerField(min_value=1, required=False)
    page_size = serializers.IntegerField(min_value=1, max_value=100, required=False)


def search(query):
    latest = FuelStation.objects.aggregate(date=Max("source_date"))["date"]
    stations = FuelStation.objects.filter(source_date=latest)
    for term in normalize(query).split():
        stations = stations.filter(search_text__contains=term)
    return stations.order_by("municipality", "street", "source_number")
