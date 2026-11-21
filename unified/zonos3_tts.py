#!/usr/bin/env python3
"""ZONOS3-Mini (HF transformers build) — backend for the generic OpenAI TTS server.

The ~2.39 GB checkpoint is cached under the persistent /root/.cache mount and
loaded on the first synthesize() call, so /health and discovery stay immediate.

Run:  python3 zonos3_tts.py
Env:  ZONOS3_MODEL       HF repo id (default Zyphra/ZONOS3-Mini-hf)
      ZONOS3_REVISION    pinned commit (default upstream release commit)
      ZONOS3_VOICE       default voice (default Savannah)
      ZONOS3_LANG        fallback language code (default en_us)
      ZONOS3_THREADS     torch CPU threads (0 = library default)
Instruction: the `instruct` request field accepts either a JSON object using
the generate() parameter names of the HF checkpoint docs (condition_values,
condition_buckets, speaker_cfg_scale, temperature, topk, top_p, seed, ...)
or free-form keywords (deep/dark/old/wise/slow/fast/quiet/whisper/loud/
bright/energetic) with optional key=value overrides.
"""

import ast
import json
import os

import numpy as np

from openai_tts_server import TTSSynthesizer, run_server

MODEL = os.environ.get("ZONOS3_MODEL", "Zyphra/ZONOS3-Mini-hf")
REVISION = os.environ.get(
    "ZONOS3_REVISION", "e39d30df560125d9c434acd5cb0e83e4c2d64e0d"
)
VOICE = os.environ.get("ZONOS3_VOICE", "Savannah")
LANG = os.environ.get("ZONOS3_LANG", "en_us").replace("-", "_").lower()
THREADS = int(os.environ.get("ZONOS3_THREADS", "0"))
# Deterministic chunks: autoregressive sampling with a per-request random
# seed makes every chunk a fresh take (varying pace/prosody/loudness), so
# long-form playback sounds inconsistent. A fixed seed plus a pinned
# loudness keeps chunks uniform. ZONOS3_SEED=random / ZONOS3_CONDITIONS=none
# restore per-request randomness.
_seed_env = os.environ.get("ZONOS3_SEED", "0")
DEFAULT_SEED = None if _seed_env.lower() == "random" else int(_seed_env)
_conditions_env = os.environ.get("ZONOS3_CONDITIONS", '{"loudness": -20}')
DEFAULT_CONDITIONS = (
    {} if _conditions_env.lower() == "none" else json.loads(_conditions_env)
)

VOICE_LANGUAGES = {
    "Cillian": "en_us",
    "Imogen": "en_gb",
    "Jett": "en_us",
    "Morgana": "en_us",
    "Rupert": "en_gb",
    "Sakura": "en_us",
    "Savannah": "en_us",
    "Thaddeus": "en_us",
    "Willow": "en_us",
    "Wyatt": "en_us",
    "Gaspard": "fr_fr",
    "Liesel": "de",
    "Wolfgang": "de",
    "Ananya": "hi",
    "Arjun": "hi",
    "Ginevra": "it",
    "Lorenzo": "it",
    "Minjun": "ko",
    "Seoyeon": "ko",
    "Haoran": "cmn",
    "Meilin": "cmn",
    "Leonor": "pt_br",
    "Thiago": "pt_br",
    "Rodrigo": "es",
    "Ximena": "es",
    "Chaitanya": "te",
    "Sravya": "te",
}

VOICE_GENDERS = {
    "Cillian": "m", "Imogen": "f", "Jett": "m", "Morgana": "f",
    "Rupert": "m", "Sakura": "f", "Savannah": "f", "Thaddeus": "m",
    "Willow": "f", "Wyatt": "m", "Gaspard": "m", "Liesel": "f",
    "Wolfgang": "m", "Ananya": "f", "Arjun": "m", "Ginevra": "f",
    "Lorenzo": "m", "Minjun": "m", "Seoyeon": "f", "Haoran": "m",
    "Meilin": "f", "Leonor": "f", "Thiago": "m", "Rodrigo": "m",
    "Ximena": "f", "Chaitanya": "m", "Sravya": "f",
}

VOICE_STYLES = {
    "Cillian": "Irish", "Imogen": "British", "Jett": "energetic",
    "Morgana": "witch", "Rupert": "British", "Sakura": "anime",
    "Savannah": "American", "Thaddeus": "announcer", "Willow": "ASMR",
    "Wyatt": "American", "Haoran": "energetic", "Meilin": "energetic",
}


def _voice_label(name: str) -> str:
    parts = [VOICE_GENDERS[name]]
    if name in VOICE_STYLES:
        parts.append(VOICE_STYLES[name])
    return f"{name} ({', '.join(parts)})"


_LOUD_QUIET = -26.0
_LOUD_LOUD = -15.0
_FMAX_DARK = 7000.0
_FMAX_BRIGHT = 16000.0
_RATE_SLOW = 9.0
_RATE_FAST = 22.0

KEYWORD_CONDITIONS = {
    "deep": {"fmax": _FMAX_DARK, "loudness": _LOUD_QUIET},
    "dark": {"fmax": _FMAX_DARK},
    "old": {"fmax": _FMAX_DARK, "speaking_rate": _RATE_SLOW},
    "wise": {"speaking_rate": _RATE_SLOW},
    "slow": {"speaking_rate": _RATE_SLOW},
    "fast": {"speaking_rate": _RATE_FAST},
    "energetic": {"speaking_rate": _RATE_FAST},
    "quiet": {"loudness": _LOUD_QUIET},
    "whisper": {"loudness": _LOUD_QUIET - 4.0},
    "loud": {"loudness": _LOUD_LOUD},
    "bright": {"fmax": _FMAX_BRIGHT},
}

PARAM_ALIASES = {
    "loudness": "loudness",
    "fmax": "fmax",
    "rate": "speaking_rate",
    "speaking_rate": "speaking_rate",
    "cfg": "cfg",
    "seed": "seed",
    "temp": "temperature",
    "temperature": "temperature",
    "topk": "topk",
    "top_p": "top_p",
    "min_p": "min_p",
}


def parse_instruct(instruct: str) -> tuple[dict, dict]:
    """Map free-form instruction text to (condition_values, generate kwargs).

    Keywords (deep/dark/old/wise/slow/fast/quiet/whisper/loud/bright/
    energetic) accumulate acoustic conditions; explicit ``key=value``
    tokens (loudness/fmax/rate/cfg/seed/temp/topk/...) override them.
    Unrecognised words are ignored.
    """
    conditions: dict[str, float] = {}
    params: dict[str, float] = {}
    for token in instruct.replace(",", " ").split():
        key, eq, raw = token.partition("=")
        if eq and key.lower() in PARAM_ALIASES:
            try:
                value = float(raw)
            except ValueError:
                continue
            name = PARAM_ALIASES[key.lower()]
            if name in ("loudness", "fmax", "speaking_rate"):
                conditions[name] = value
            else:
                params[name] = value
        else:
            conditions.update(KEYWORD_CONDITIONS.get(token.lower(), {}))
    return conditions, params


GENERATE_PARAMS = {
    "condition_values", "condition_buckets", "speaker_cfg_scale",
    "silence_prefill_frames", "decode_context", "decode_context_frames",
    "temperature", "topk", "top_p", "min_p", "repetition_penalty",
    "repetition_window", "repetition_codebooks", "max_new_frames",
    "seed", "headroom_db", "fade_out_ms",
}
CONDITION_KEYS = ("loudness", "fmax", "speaking_rate")


def json_kwargs(raw: dict) -> tuple[dict, dict]:
    """Map a JSON instruction object (docs parameter names) onto
    (condition_values, generate kwargs). Top-level ``loudness``/``fmax``/
    ``speaking_rate`` shorthand and ``condition_values`` merge into one
    conditions dict; ``cfg``/``temp`` alias their full names; unknown keys
    are dropped with a notice.
    """
    conditions: dict = {}
    params: dict = {}
    for key, value in raw.items():
        k = key.lower()
        if k == "condition_values" and isinstance(value, dict):
            conditions.update(value)
        elif k in CONDITION_KEYS:
            conditions[k] = float(value)
        elif k == "cfg":
            params["speaker_cfg_scale"] = float(value)
        elif k == "temp":
            params["temperature"] = float(value)
        elif k == "seed":
            params["seed"] = int(value)
        elif k in GENERATE_PARAMS:
            params[k] = value
        else:
            print(f"[zonos3] instruct: ignoring unknown key {key!r}", flush=True)
    return conditions, params


def parse_instruction(instruct: str) -> tuple[dict, dict]:
    """Parse the instruct field: strict JSON, then lenient Python-dict
    literals (single quotes accepted via ast.literal_eval), else the
    free-form keyword parser."""
    for loader in (json.loads, ast.literal_eval):
        try:
            raw = loader(instruct)
        except (json.JSONDecodeError, ValueError, SyntaxError):
            continue
        if isinstance(raw, dict):
            conditions, params = json_kwargs(raw)
            print(f"[zonos3] instruct(JSON) -> {conditions} {params}", flush=True)
            return conditions, params
    conditions, params = parse_instruct(instruct)
    print(f"[zonos3] instruct(keywords) -> {conditions} {params}", flush=True)
    return conditions, params


class Zonos3Synthesizer(TTSSynthesizer):
    name = "zonos3-mini"
    voices = [_voice_label(n) for n in VOICE_LANGUAGES]

    def __init__(self):
        self._model = None

    def _ensure_model(self):
        if self._model is not None:
            return
        import torch
        from transformers import AutoModel

        if THREADS > 0:
            torch.set_num_threads(THREADS)
        print(f"[zonos3] loading {MODEL} @ {REVISION} ...", flush=True)
        self._model = AutoModel.from_pretrained(
            MODEL,
            revision=REVISION,
            trust_remote_code=True,
            dtype=torch.float32,
        )
        print("[zonos3] model loaded", flush=True)
        print(
            f"[zonos3] defaults: seed={DEFAULT_SEED} conditions={DEFAULT_CONDITIONS}",
            flush=True,
        )

    def synthesize(self, text, voice="", lang="", instruct=""):
        self._ensure_model()
        requested = voice.split(" ")[0].strip() if voice else ""
        voice_name = requested if requested in VOICE_LANGUAGES else VOICE
        language = (
            lang.replace("-", "_").lower()
            if lang
            else VOICE_LANGUAGES[voice_name]
        )
        conditions, params = parse_instruction(instruct) if instruct else ({}, {})
        conditions = {**DEFAULT_CONDITIONS, **conditions}
        if "seed" not in params and DEFAULT_SEED is not None:
            params["seed"] = DEFAULT_SEED
        kwargs: dict = {}
        if conditions:
            kwargs["condition_values"] = conditions
        if "cfg" in params:
            kwargs["speaker_cfg_scale"] = params.pop("cfg")
        if "seed" in params:
            kwargs["seed"] = int(params.pop("seed"))
        kwargs.update(params)
        if kwargs:
            print(f"[zonos3] instruct -> {kwargs}", flush=True)
        out = self._model.generate(
            text,
            voice=voice_name,
            language=language,
            text_normalization=True,
            **kwargs,
        )
        return out.waveform.detach().cpu().numpy().astype(np.float32), out.sampling_rate


if __name__ == "__main__":
    run_server([Zonos3Synthesizer()])
