# 🎙️ TTS — Your Private Speech Appliance

Turn any home computer into a high-performance, offline text-to-speech server. Serve studio-quality speech to your phone, tablet, or browser via a lightweight PWA.

**The Experience**: 
1. Run one command on your server.
2. Open the URL on your phone.
3. Type text, pick a voice, and **Listen**.

[Evaluation notes & benchmarks](EVALUATIONS.md) — compare models by latency and quality.

---

## 🚀 Quick Start (Zero-Config)

**Requirements**: Linux or macOS, [Podman](https://podman.io) or [Docker](https://www.docker.com/), Python 3.10+.

The **Unified Container** is the fastest way to get started. It bundles the UI and the best CPU-compatible engines (Piper, SuperTonic, ZONOS3-Mini, KittenTTS 2 Mini) into one image.

```bash
# 1. Clone the repository and enter the directory
git clone https://github.com/34x/tts-recepie.git
cd tts-recepie

# 2. Build the image and start the server (first run will build the image)
python3 start.py
```

3. **Open the UI**: Navigate to `http://localhost:18110` in your browser.
4. **Speak**: Type any text and hit **Speak**. The default English Piper voice will be downloaded automatically on the first request.
5. **Try SuperTonic**: Click the gear icon ⚙️, select **SuperTonic**, pick a voice, and hit **Speak** to experience studio-quality audio.

> 💡 **First Run**: The engines download their models automatically on the first request. This may take a few minutes (Piper: ~60MB, SuperTonic: ~380MB, KittenTTS 2 Mini: ~83MB, ZONOS3-Mini: ~2.4GB — the ZONOS3 model additionally loads for ~30–60s on its first generation).
> Run `python3 start.py logs` to watch the download progress.

### Useful Commands
```bash
python3 start.py status   # Check if the server is running
python3 start.py logs     # View synthesis and download logs
python3 start.py test     # Full smoke test (build + start + verify audio)
python3 start.py stop     # Stop and remove the server
```

---

## 📱 Access from your Phone (Remote Setup)

Since the UI is a PWA, you can use it as a native app on your phone. To connect your phone to your home server:

### Option A: Tailscale (Recommended)
1. Install **Tailscale** on both your server and your phone.
2. Open the browser on your phone and go to `http://<your-server-tailscale-ip>:18110`.
3. "Add to Home Screen" to use it as a standalone app.

### Option B: Local Network
If both devices are on the same Wi-Fi, simply use `http://<your-server-local-ip>:18110`.

---

## 🛠 Architecture

The project is designed as a modular pipeline:

**PWA UI** $\rightarrow$ **UI Proxy** $\rightarrow$ **TTS Backends** $\rightarrow$ **Audio**

- **PWA**: A static JS interface that handles text input and audio playback.
- **UI Proxy**: Chunks long text into sentences and streams them to the backends so you hear the first sentence immediately, without waiting for the whole book to generate.
- **Backends**: OpenAI-compatible servers that wrap various TTS engines.

### Request Lifecycle
1. **Chunking**: Long text is split on sentence boundaries by the client
   (`tts-ui/static/chunker.js`, a parity-tested port of the server's
   `chunk_text`). Target size comes from `/config` — `TTS_CHUNK_CHARS`
   (default 200) and `TTS_CHUNK_HARD` (default 1000).
2. **Synthesis**: Each chunk is sent to the backend as an OpenAI-style JSON request.
3. **Streaming**: The client fires one `/api/audio/speech` request per chunk and
   plays each as it lands, so playback starts after the first chunk. A bounded
   retry/backoff runs per chunk; a failed chunk is skipped, never faked.
4. **Caching**: Two layers.
   - Server: identical text/voice requests are served from an in-memory LRU.
   - Client: every synthesized chunk is persisted in IndexedDB
     (`tts-ui-audio`) as a block keyed by
     `(library_id, start, len, model, voice)`, so previously generated texts
     replay with **no network at all** — the source text is kept in the
     library, a chunk's text is `text.slice(start, start+len)`.

### Offline replay
Once a text has been generated online, deleting the network does not break it:

- `/config` falls back to the service-worker cache, then to the localStorage
  snapshot, so the model/voice selectors still populate.
- Replaying a library entry selects the parameter set whose resume chunk is
  actually cached, and reflects it in the settings selectors.
- A chunk that is not cached says so exactly: *"The chunk was not downloaded"*,
  or *"The chunk is downloaded under different voices: …"* with one
  `model-voice` line per cached set.
- A **failsafe selector** in the player lists every cached model-voice for the
  current chunk; picking one switches the global model+voice to it.

Chunk sizes are part of the cache identity: changing `TTS_CHUNK_CHARS` or
`TTS_CHUNK_HARD` re-slices the text, so audio cached under the old sizes is no
longer hit by exact lookups.

---

## 📚 Supported Backends

| Backend | Quality | Speed | Notes |
|---|---|---|---|
| **Piper** | ⭐⭐⭐ | ⚡⚡⚡ | Extremely fast, best for long-form text. |
| **SuperTonic 3**| ⭐⭐⭐⭐⭐| ⚡⚡ | Studio quality, highly natural. |
| **ZONOS3-Mini** | ⭐⭐⭐⭐⭐ | ⚡ | 43 languages, steerable via instructions (CPU RTF ≈ 2.5). |
| **KittenTTS 2 Mini** | ⭐⭐⭐⭐ | ⚡⚡ | 82M params, 16 languages, 118 voices; shared 83MB int8 ONNX graph. |
| **Kokoro-82M** | ⭐⭐⭐⭐ | ⚡⚡ | Great balance of size and quality. |
| **Qwen-TTS** | ⭐⭐⭐⭐ | ⚡ | Strong multilingual, voice-clone capable. |
| **MOSS-TTS** | ⭐⭐⭐⭐ | ⚡ | Massive variety of voices and languages. |

### ZONOS3-Mini

Zyphra's compact voice-cloning model ([HF checkpoint](https://huggingface.co/Zyphra/ZONOS3-Mini-hf)), served on port 8097 via the plain-`transformers` CPU build. The ~2.4 GB of weights are cached under `TTS_MODELS_ROOT` on the first request and persist across rebuilds.

- **Voices**: 27 release voices across 43 languages, listed as `Name (m/f[, Style])` — e.g. `Rupert (m, British)`, `Savannah (f)`. The voice also picks the text-normalization language (British voices normalize as `en_gb`, Gaspard as `fr_fr`, …).
- **Speed**: autoregressive at 15 frames/s; measured ≈ 2.5 s of compute per 1 s of audio on CPU (SuperTonic remains the fast option).
- **Instructions**: the UI instruct box accepts a JSON object using the checkpoint's own parameter names (from the [model card](https://huggingface.co/Zyphra/ZONOS3-Mini-hf)), e.g.

  ```json
  {"condition_values": {"loudness": -24, "fmax": 8000, "speaking_rate": 9}, "speaker_cfg_scale": 1.5, "seed": 42}
  ```

  | Key | Meaning |
  |---|---|
  | `condition_values.loudness` | Target loudness in LUFS (edges −29.8…−16.0; ~−24 = quiet) |
  | `condition_values.fmax` | Bandwidth in Hz (edges 8437…19945; low = dark/muffled) |
  | `condition_values.speaking_rate` | UTF-8 bytes/s (edges 6.5…29.3; low = slow, deliberate) |
  | `condition_buckets` | Same three as bucket ids (loudness/fmax 0–9, rate 0–29) |
  | `speaker_cfg_scale` | >1 strengthens the voice's timbre (CFG twin pass) |
  | `temperature` / `topk` / `top_p` / `min_p` | Sampling (defaults 0.75 / 80 / 0.69 / 0.0) |
  | `repetition_penalty` / `_window` / `_codebooks` | Anti-loop on codec tokens |
  | `seed` | Reproducible takes |
  | `headroom_db` / `fade_out_ms` | Output gain and tail fade |
  | `max_new_frames` | Length cap (15 frames = 1 s of audio) |

  Non-JSON text is parsed as free-form keywords with optional `key=value` overrides: `old wise deep slow loudness=-24 cfg=1.5` maps `deep/dark/old` → low `fmax`, `wise/slow` → low rate, `quiet/whisper`/`loud` → loudness, `bright` → high `fmax`, `fast/energetic` → high rate. Unknown words are ignored.

- **Chunk consistency**: every chunk is synthesized with the same seed (`ZONOS3_SEED`, default `0`) and a pinned loudness (`ZONOS3_CONDITIONS`, default `{"loudness": -20}`), so long-form playback is uniform. Set `ZONOS3_SEED=random` / `ZONOS3_CONDITIONS=none` to restore per-request randomness; an instruct JSON overrides both per request.

- **Engine env knobs** (in `.env`): `ZONOS3_VOICE` (default voice), `ZONOS3_LANG` (fallback language), `ZONOS3_THREADS` (CPU threads), `ZONOS3_REVISION` (pinned HF commit), `ZONOS3_MODEL`.

> Not available in this build: clip-based voice cloning, emotion/accent steering and word-level delivery — those require Zyphra's native runtimes.

### KittenTTS 2 Mini

KittenML's tiny multilingual model ([HF checkpoint](https://huggingface.co/KittenML/kitten-tts-2-mini)) served on port 8098 via its int8 ONNX graph (~83 MB, 24 kHz). One shared graph covers all 16 languages; only the voice packs are per-language. Weights are fetched once under `TTS_MODELS_ROOT/kitten-tts-2-mini` and persist across rebuilds.

- **Languages**: en, de, es, it, pt, ru, hi, da, fi, fr, ja, ko, nl, sv, sw, tr.
- **Voices**: all 118 official voices, labelled `Name (lang)` — e.g. `Felix (de)`, `Sakura (ja)`, `Eleanor (en)`. Nine names (`Eleanor`, `Martha`, `Serena`, `Iris`, `Grace`, `Edith`, `Diana`, `Otis`, `Vincent`) are reused across de/es/it/pt/ru, so the suffix is required to select the right pack. Plain names fall back to the default language.
- **Instructions**: the UI instruct box accepts `speed=1.1 language=de` or JSON `{"speed":1.1,"language":"de"}`; speed is clamped to 0.25–4.0. An explicit voice suffix wins over `language` from the instruct box.
- **Engine env knobs** (in `.env`): `KITTEN_VOICE` (default `Eleanor (en)`), `KITTEN_LANG`, `KITTEN_SPEED`, `KITTEN_THREADS`, `KITTEN_MODEL`, `KITTEN_REVISION`.
- **Dependencies**: `kittenml==0.9.8` is installed without its full dependency set; only the modules used by the tiny ONNX path are pulled in via `unified/pyproject.toml`. `misaki.en` additionally needs spaCy's `en_core_web_sm` model, installed during the image build.

---

## ⚙️ Configuration

The appliance is zero-config by default, but you can override settings in a `.env` file:

| Variable | Default | Description |
|---|---|---|
| `TTS_MODELS_ROOT` | `~/.cache/tts-models` | Root directory for all model weights |
| `TTS_RUNTIME` | `podman` $\rightarrow$ `docker` | Force a specific container runtime |
| `TTS_API_KEY` | *(none)* | Optional API key for the UI proxy |
| `TTS_CHUNK_CHARS` | `200` | Target chunk size in chars (published in `/config`) |
| `TTS_CHUNK_HARD` | `1000` | Hard cap for a single pathological sentence |

> Chunk sizes are part of the client's audio-cache key. Changing either one
> re-slices the text, so audio cached under the previous sizes will not be hit
> by exact lookups (see *Offline replay*).

---

## 🧪 Adding New Engines

### For Developers (Unified)
1. Create a synthesizer class in `unified/` inheriting from `TTSSynthesizer`.
2. Add the dependency to `unified/pyproject.toml`.
3. Add a `[program:]` block to `unified/supervisord.conf` and a port to `unified/Containerfile`.

### For Power Users (Pod Mode)
If you need GPU support (CUDA/ROCm) or process isolation, use the **Pod Mode**.
This runs each backend in its own container.

```bash
# Start the experimental pod
python3 start_pod.py start
# Open UI at http://localhost:18100
```
*See `start_pod.py` for more details on pod orchestration.*

---

## 📄 License

GPLv3 — see [LICENSE](LICENSE).
