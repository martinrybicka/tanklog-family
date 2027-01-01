from drf_spectacular.utils import OpenApiTypes, extend_schema
from rest_framework import serializers
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import Administrator
from apps.accounts.views import validated
from apps.core.serializers import StrictSerializer

from . import ai_reader
from .integrations import reserve


class AiAction(StrictSerializer):
    action = serializers.ChoiceField(choices=["login", "refresh", "enable", "disconnect"])
    effort = serializers.CharField(max_length=24, required=False, allow_blank=True, default="")
    model = serializers.CharField(max_length=64, required=False, allow_blank=True, default="")


class StatusView(APIView):
    @extend_schema(responses=OpenApiTypes.OBJECT)
    def get(self, request):
        return Response(ai_reader.status(ai_reader.load()[1]), headers={"Cache-Control": "private, no-store"})


class AiSettingsView(APIView):
    permission_classes = [Administrator]

    @extend_schema(responses=OpenApiTypes.OBJECT)
    def get(self, request):
        row, state = ai_reader.load()
        data = {key: state.get(key) for key in ("state", "model", "models", "checked_at")}
        data.update(effort=state.get("effort", ""), efforts=ai_reader.available_efforts(state))
        return Response(data, headers={"ETag": ai_reader.tag(row), "Cache-Control": "private, no-store"})

    @extend_schema(request=AiAction, responses=OpenApiTypes.OBJECT)
    def post(self, request):
        options = validated(AiAction, request.data)
        action = options["action"]
        if action == "disconnect":
            ai_reader.disconnect(request)
        else:
            reserve(request, "codex", 5, 12)
            if action == "login":
                code = ai_reader.start_login(request)
                response = self.get(request)
                response.data["user_code"] = code
                return response
            ai_reader.configure(request, action, options["model"], options["effort"])
        return self.get(request)
