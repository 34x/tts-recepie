#!/usr/bin/env python3
"""KittenTTS 2 Mini — backend for the generic OpenAI TTS server.

The int8 ONNX graph (~83 MB) is shared by all 16 languages; only the voice
packs (voices_<lang>.npz) are per language. We fetch a pinned snapshot into
the persistent /root/.cache mount on first use, so /health and discovery stay
immediate and the weights survive container rebuilds.

Voices are labelled `Name (lang)` (e.g. `Felix (de)`) because nine English
names are reused in de/es/it/pt/ru and the label is what selects the pack.

Run:  python3 kitten_tts.py
Env:  KITTEN_MODEL       HF repo id (default KittenML/kitten-tts-2-mini)
      KITTEN_REVISION    pinned commit (default upstream release commit)
      KITTEN_CACHE_DIR   local snapshot dir (default /root/.cache/kitten-tts-2-mini)
      KITTEN_VOICE       default voice label, e.g. "Eleanor (en)"
      KITTEN_LANG        fallback language (default en)
      KITTEN_SPEED       speech rate multiplier (default 1.0)
      KITTEN_THREADS     ONNX intra-op threads (0 = library default)
Instruction: the `instruct` field accepts JSON (`{"speed":1.1,"language":"de"}`)
or the same values as tokens (`speed=1.1 language=de`).
"""

import json
import os
import re

import numpy as np

from openai_tts_server import TTSSynthesizer, run_server

MODEL = os.environ.get("KITTEN_MODEL", "KittenML/kitten-tts-2-mini")
REVISION = os.environ.get(
    "KITTEN_REVISION", "8e89ae2a718ee4bb893c67d67657e520e6112faf"
)
CACHE_DIR = os.environ.get("KITTEN_CACHE_DIR", "/root/.cache/kitten-tts-2-mini")
VOICE = os.environ.get("KITTEN_VOICE", "")
LANG = os.environ.get("KITTEN_LANG", "en")
SPEED = float(os.environ.get("KITTEN_SPEED", "1.0"))
THREADS = int(os.environ.get("KITTEN_THREADS", "0"))

SNAPSHOT_PATTERNS = [
    "config.json",
    "vocab.json",
    "kitten_tts_2_mini.onnx",
    "voices_*.npz",
    "g2p/**",
]

# Names from the pinned revision's config.json, grouped in config order.
VOICE_NAMES = {
    "en": "Eleanor Martha Serena Iris Grace Edith Diana Otis Vincent Max Danny",
    "de": "Lena Greta Jonas Felix Eleanor Martha Serena Iris Grace Edith Diana Otis Vincent",
    "es": "Lucia Carmen Javier Diego Eleanor Martha Serena Iris Grace Edith Diana Otis Vincent",
    "it": "Giulia Chiara Marco Luca Eleanor Martha Serena Iris Grace Edith Diana Otis Vincent",
    "pt": "Beatriz Camila Rafael Thiago Eleanor Martha Serena Iris Grace Edith Diana Otis Vincent",
    "ru": "Anastasia Natasha Dmitri Ivan Eleanor Martha Serena Iris Grace Edith Diana Otis Vincent",
    "hi": "Priya Ananya Arjun Vikram",
    "da": "Freja Mads Rasmus",
    "fi": "Aino Helmi Eero Juho Ville",
    "fr": "Camille Chloe Manon Louis Antoine Julien Mathis Etienne",
    "ja": "Yuki Sakura Haruka Aoi Haruto",
    "ko": "Seoyeon Minjun Jihoon",
    "nl": "Sanne Fenna Daan Bram Joris",
    "sv": "Astrid Elsa Oskar",
    "sw": "Zawadi Neema Baraka Juma",
    "tr": "Elif Zeynep",
}

VOICES = [
    f"{name} ({lang})"
    for lang, names in VOICE_NAMES.items()
    for name in names.split()
]

_LABEL_RE = re.compile(r"^(.+?) \(([a-z]{2})\)$")


def parse_voice(label: str) -> tuple[str, str]:
    """Split a `Name (lang)` label into (name, language); plain text passes through."""
    label = (label or "").strip()
    match = _LABEL_RE.fullmatch(label)
    return (match.group(1), match.group(2)) if match else (label, "")


def parse_instruct(instruct: str) -> tuple[float | None, str]:
    """Extract speed and language overrides from JSON or key=value tokens."""
    speed: float | None = None
    language = ""
    try:
        raw = json.loads(instruct)
    except (json.JSONDecodeError, TypeError):
        raw = None
    if isinstance(raw, dict):
        if "speed" in raw:
            try:
                speed = float(raw["speed"])
            except (TypeError, ValueError):
                pass
        lang_value = raw.get("language") or raw.get("lang") or ""
        language = str(lang_value).lower()
    else:
        for token in instruct.replace(",", " ").split():
            key, sep, value = token.partition("=")
            if not sep:
                continue
            if key.lower() == "speed":
                try:
                    speed = float(value)
                except ValueError:
                    pass
            elif key.lower() in ("language", "lang"):
                language = value.lower()
    if speed is not None:
        speed = max(0.25, min(4.0, speed))
    return speed, language


class KittenSynthesizer(TTSSynthesizer):
    name = "kitten-tts-2-mini"
    voices = VOICES

    def __init__(self):
        self._model = None

    def _ensure_model(self):
        if self._model is not None:
            return
        from huggingface_hub import snapshot_download
        from kittenml.kittentts2_tiny import KittenTTS2Tiny

        print(f"[kitten] fetching {MODEL} @ {REVISION} -> {CACHE_DIR}", flush=True)
        snapshot_download(
            repo_id=MODEL,
            revision=REVISION,
            local_dir=CACHE_DIR,
            allow_patterns=SNAPSHOT_PATTERNS,
        )
        self._model = KittenTTS2Tiny(
            CACHE_DIR, backend="onnx", device="cpu", threads=THREADS or None
        )
        print(f"[kitten] model loaded (sr={self._model.sample_rate})", flush=True)

    def synthesize(self, text, voice="", lang="", instruct=""):
        self._ensure_model()
        name, voice_lang = parse_voice(voice)
        default_lang = ""
        if not name and VOICE:
            name, default_lang = parse_voice(VOICE)
        speed_override, instruct_lang = parse_instruct(instruct) if instruct else (None, "")
        language = voice_lang or instruct_lang or lang or default_lang or LANG
        speed = speed_override if speed_override is not None else SPEED

        try:
            resolved_lang, key = self._model.resolve_voice(name or None, language)
        except ValueError as e:
            print(f"[kitten] {e}; falling back to {LANG}", flush=True)
            name, language = "", LANG
            resolved_lang, key = self._model.resolve_voice(None, language)
        print(f"[kitten] lang={resolved_lang} voice={key} speed={speed}", flush=True)

        audio = self._model.generate(text, voice=key, language=resolved_lang, speed=speed)
        return np.asarray(audio, dtype=np.float32), self._model.sample_rate


if __name__ == "__main__":
    run_server([KittenSynthesizer()])
