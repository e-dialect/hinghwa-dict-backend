from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from django.contrib.auth import get_user_model
from django.core import signing
from django.test import TestCase, override_settings
from django.urls import reverse

from utils.token import generate_token
from word.pronunciation.city_tts import TICKET_SALT


REVISION = "a" * 64


@override_settings(
    CITY_TTS_INTERNAL_URL="http://city-tts:8080",
    CITY_TTS_SHARED_KEY="fixture-service-key",
    CITY_TTS_PLAYBACK_ORIGIN="https://api.example.test",
)
class PutianCityTtsTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.staff = user_model.objects.create_user("preview-tester", is_staff=True)
        self.reader = user_model.objects.create_user("dictionary-reader")

    @patch("word.pronunciation.city_tts.requests.post")
    def test_ipa_link_and_mpeg_byte_range(self, service):
        plan = Mock(status_code=200)
        plan.json.return_value = {"version": REVISION, "ipa": "tsʰai13", "count": 1}
        mp3 = b"fixture bytes representing an mp3"
        rendered = Mock(
            status_code=200, headers={"Content-Type": "audio/mpeg"}, content=mp3
        )
        service.side_effect = [plan, rendered]

        result = self.client.get(
            "/pronunciation/combine",
            {"ipas": "tsʰai¹³"},
            HTTP_TOKEN=generate_token(self.staff),
        )
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["ipa"], "tsʰai13")
        self.assertEqual(result.headers["X-Hinghwa-TTS-Version"], REVISION)
        url = urlsplit(result.json()["url"])
        self.assertEqual(url.netloc, "api.example.test")
        self.assertEqual(
            service.call_args.kwargs["json"],
            {"notation": "ipa", "style": "citation", "text": "tsʰai¹³"},
        )

        audio = self.client.get(url.path, HTTP_RANGE="bytes=0-8")
        self.assertEqual(audio.status_code, 206)
        self.assertEqual(audio["Content-Type"], "audio/mpeg")
        self.assertEqual(audio["Cache-Control"], "private, no-store")
        self.assertEqual(audio["Content-Range"], f"bytes 0-8/{len(mp3)}")
        self.assertEqual(audio.content, mp3[:9])
        self.assertEqual(service.call_args.kwargs["json"]["version"], REVISION)

    @patch("word.pronunciation.city_tts.requests.post")
    def test_legacy_ipa_keeps_recording_fields(self, service):
        service.return_value.json.return_value = {
            "version": REVISION,
            "ipa": "ɬø42",
            "count": 1,
        }
        service.return_value.status_code = 200
        result = self.client.get(
            "/pronunciation/ɬø42", HTTP_TOKEN=generate_token(self.staff)
        )
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["contributor"], "null")
        self.assertEqual(result.json()["url"], "null")
        self.assertTrue(
            result.json()["tts"].startswith(
                "https://api.example.test/pronunciation/city-audio/"
            )
        )

    @patch("word.pronunciation.city_tts.requests.post")
    def test_text_style_and_no_substitution_for_missing_ipa(self, service):
        upstream = Mock(status_code=422)
        upstream.json.return_value = {"message": "missing", "missing": ["未收录字"]}
        service.return_value = upstream
        for params, style in (
            ({"words": "未收录字"}, "connected"),
            ({"words": "未收录字", "style": "citation"}, "citation"),
        ):
            with self.subTest(style=style):
                result = self.client.get(
                    "/pronunciation/combine",
                    params,
                    HTTP_TOKEN=generate_token(self.staff),
                )
                self.assertEqual(result.status_code, 422)
                self.assertEqual(result.json()["missing"], ["未收录字"])
                self.assertEqual(
                    service.call_args.kwargs["json"],
                    {"notation": "text", "style": style, "text": "未收录字"},
                )

    @patch("word.pronunciation.city_tts.requests.post")
    @patch(
        "word.pronunciation.views.upload_file",
        return_value="https://legacy.example.test/test.mp3",
    )
    @patch("word.pronunciation.views.MergeAudio", return_value=0)
    @patch("word.pronunciation.views.os.listdir", return_value=["cai2.mp3"])
    def test_ordinary_reader_uses_existing_endpoint(self, _, merge, publish, service):
        result = self.client.get(
            "/pronunciation/combine",
            {"pinyins": "cai2"},
            HTTP_TOKEN=generate_token(self.reader),
        )
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json(), {"url": "https://legacy.example.test/test.mp3"})
        service.assert_not_called()
        merge.assert_called_once()
        publish.assert_called_once()

    @patch("word.pronunciation.city_tts.requests.post")
    def test_audio_requires_a_fresh_ticket(self, service):
        url = reverse(
            "word.pronunciation:city-audio", kwargs={"ticket": "not-a-ticket"}
        )
        self.assertEqual(self.client.get(url).status_code, 404)
        with patch("django.core.signing.time.time", return_value=1024):
            ticket = signing.dumps({"version": REVISION}, salt=TICKET_SALT)
        url = reverse("word.pronunciation:city-audio", kwargs={"ticket": ticket})
        self.assertEqual(self.client.get(url).status_code, 410)
        service.assert_not_called()
