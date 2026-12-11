"""Serve the configured Putian pronunciation through the existing test API."""

import logging
import re

import requests
from django.conf import settings
from django.core import signing
from django.http import HttpResponse, JsonResponse
from django.urls import reverse
from django.views.decorators.http import require_safe

from utils.token import get_request_user


logger = logging.getLogger(__name__)
TICKET_SALT = "hinghwa.putian-city-tts.audio.v1"
TICKET_SECONDS = 900
MODES = {"words": "text", "ipas": "ipa", "pinyins": "pinyin"}
VERSION = re.compile(r"[0-9a-f]{64}\Z")
BYTE_RANGE = re.compile(r"bytes=(\d{0,12})-(\d{0,12})\Z")


class ServiceError(Exception):
    def __init__(self, status, message, missing=None):
        super().__init__(message)
        self.status = status
        self.missing = missing or []

    def response(self):
        return JsonResponse(
            {"msg": str(self), "missing": self.missing}, status=self.status
        )


def configured():
    return bool(settings.CITY_TTS_INTERNAL_URL and settings.CITY_TTS_SHARED_KEY)


def can_preview(request):
    if not configured():
        return False
    user = get_request_user(request)
    return user.is_active and (user.is_staff or user.is_superuser)


def call_synthesizer(action, payload):
    try:
        response = requests.post(
            settings.CITY_TTS_INTERNAL_URL.rstrip("/") + "/" + action,
            json=payload,
            headers={"Authorization": "Bearer " + settings.CITY_TTS_SHARED_KEY},
            timeout=(2, 10),
            allow_redirects=False,
        )
        if response.status_code in (400, 409, 422):
            problem = response.json()
            raise ServiceError(
                response.status_code, problem["message"], problem.get("missing")
            )
        if response.status_code != 200:
            raise ServiceError(503, "莆田城里语音合成暂不可用。")
        return response
    except (requests.RequestException, ValueError, KeyError, TypeError):
        logger.warning("Putian synthesis provider could not serve %s", action)
        raise ServiceError(503, "莆田城里语音合成暂不可用。") from None


def preview(request, notation, text, *, result_key="url", recording=None):
    style = request.GET.get("style", "connected" if notation == "text" else "citation")
    if style not in ("citation", "connected") or not text.strip() or len(text) > 256:
        return JsonResponse({"msg": "请提供有效读音，并选择逐字或连读。"}, status=400)
    payload = {"notation": notation, "text": text, "style": style}
    try:
        plan = call_synthesizer("plan", payload).json()
        version = plan["version"]
        if not VERSION.fullmatch(version):
            raise ValueError("Invalid Putian model version")
        ticket = signing.dumps({**payload, "version": version}, salt=TICKET_SALT)
        playback_path = reverse(
            "word.pronunciation:city-audio", kwargs={"ticket": ticket}
        )
        base_url = settings.CITY_TTS_PLAYBACK_ORIGIN.rstrip("/")
        url = (
            base_url + playback_path
            if base_url
            else request.build_absolute_uri(playback_path)
        )
        fields = {**(recording or {}), result_key: url, "ipa": plan["ipa"]}
    except ServiceError as error:
        return error.response()
    except (ValueError, TypeError, KeyError):
        logger.warning("The Putian provider sent an invalid plan")
        return JsonResponse({"msg": "莆田城里语音合成暂不可用。"}, status=503)
    return JsonResponse(
        fields,
        headers={
            "Cache-Control": "private, no-store",
            "X-Hinghwa-TTS-Version": version,
        },
    )


def preview_v2(request):
    for name, notation in MODES.items():
        if name in request.GET:
            return preview(request, notation, request.GET[name])
    return JsonResponse({"msg": "请提供 words、ipas 或 pinyins。"}, status=400)


def audio_response(request, audio, version):
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
        "X-Hinghwa-TTS-Version": version,
    }
    size = len(audio)
    byte_range = request.headers.get("Range")
    if not byte_range:
        return HttpResponse(
            audio,
            content_type="audio/mpeg",
            headers={**headers, "Content-Length": size},
        )

    match = BYTE_RANGE.fullmatch(byte_range)
    if match is not None and (match[1] or match[2]):
        if match[1]:
            start = int(match[1])
            end = min(int(match[2]), size - 1) if match[2] else size - 1
        else:
            start, end = max(0, size - int(match[2])), size - 1
        if start <= end:
            headers.update(
                {
                    "Content-Range": f"bytes {start}-{end}/{size}",
                    "Content-Length": end - start + 1,
                }
            )
            return HttpResponse(
                audio[start : end + 1],
                status=206,
                content_type="audio/mpeg",
                headers=headers,
            )
    headers["Content-Range"] = f"bytes */{size}"
    return HttpResponse(status=416, headers=headers)


@require_safe
def playback(request, ticket):
    if not configured() or len(ticket) > 4096:
        return HttpResponse(status=404)
    try:
        payload = signing.loads(ticket, salt=TICKET_SALT, max_age=TICKET_SECONDS)
    except signing.SignatureExpired:
        return HttpResponse(status=410, headers={"Cache-Control": "private, no-store"})
    except signing.BadSignature:
        return HttpResponse(status=404)
    try:
        response = call_synthesizer("speak", payload)
        if (
            not response.headers.get("Content-Type", "").startswith("audio/mpeg")
            or not response.content
        ):
            raise ServiceError(503, "合成音频暂不可用。")
        return audio_response(request, response.content, payload["version"])
    except ServiceError as error:
        return error.response()
