# TTS — Project Pipeline

## Overview
Text-to-speech stack: multiple interchangeable TTS engine backends, a
thin OpenAI-compatible proxy/UI, and a container-based deployment.

Two deployment modes:
- **Unified container** (default) — one image, supervisord manages all
  backends + UI. Managed by `start.py`.
- **Pod** (optional) — one container per backend + UI in a shared
  podman pod. Managed by `start_pod.py`.

## Repository layout

```
/
├── start.py              ← unified container orchestrator
├── start_pod.py          ← pod orchestrator
├── .env.example
├── unified/             ← unified container (supervisord)
│   ├── Containerfile
│   ├── pyproject.toml / uv.lock
│   ├── supervisord.conf
│   ├── entrypoint-backend.sh
│   ├── wait_health.py
│   ├── piper_tts.py
│   └── supertonic_tts.py
├── pod/                 ← multi-container pod mode
│   ├── tts-dev-pod.yaml.tmpl
│   ├── Containerfile.*
│   └── <engine>.py per backend
├── shared/              ← shared engine code
│   ├── openai_tts_server.py
│   └── text_cleaner.py
├── tts-ui/              ← UI (proxy + PWA)
└── refs/                ← assets
```

## Pipeline (request flow)

1. **UI** (`tts-ui/`) — PWA (static JS, see “UI modules” below). User
   types/pastes text, picks a model/voice, taps Speak. Long text is chunked
   **client-side** and one request per chunk is issued; finished chunks are
   persisted in IndexedDB so a previously generated text replays offline.

2. **UI proxy** (`tts-ui/server.py`, Python). Serves static files,
   `/config` (backend + model discovery), and TTS endpoint(s):
   - `/api/audio/speech` — **active**: single request → one mp3 response.
     This is the only endpoint used by the current client (`chunkedPlayback.js`).
   - `/api/speech/multipart` — **deprecated, server-side only**. No client consumer;
     lives in `server.py` but no JS file calls it. Do not extend or debug this path.

3. **Backend engines** (one Python file per engine, e.g. `piper_tts.py`,
   `supertonic_tts.py`, `kokoro_tts.py`, …). Each exposes an
   OpenAI-compatible `/v1/audio/speech` (and `/v1/models`/`/v1/audio/voices`)
   on a distinct port. Pipers clean input via `shared/text_cleaner.py`
   (extensible, step-based `preprocess()`).

4. **Unified container** (`unified/Containerfile`, `unified/supervisord.conf`,
   `start.py`). Single image with all CPU backends + UI under supervisord.
   `start.py` builds, starts, stops, and tests the container.
   **Adding a backend** = synthesizer file in `unified/` + dep in
   `unified/pyproject.toml` + `[program:]` entry in `unified/supervisord.conf`
   + port in `TTS_BACKENDS`.
   Run: `python3 start.py build|start|stop|restart|status|logs|test`.

5. **Pod** (optional) (`pod/tts-dev-pod.yaml.tmpl`, `start_pod.py`).
   One container per backend, shared pod netns. `start_pod.py`
   auto-detects every container labeled `tts.backend: "true"`, builds the
   `TTS_BACKENDS` JSON, and injects it into the UI container.
   **Adding a backend** = one container block in the template + its
   `pod/Containerfile.*`. Run: `python3 start_pod.py start|status|stop|restart|logs`.

## UI modules (`tts-ui/static/`)

Entry point is `/app.js` (module graph, no bundler). Every local import must
be listed in `sw.js` `STATIC_ASSETS` — `precache.test.mjs` enforces it.

| Module | Owns |
|---|---|
| `app.js` | event wiring, effects, SW registration |
| `state.js` | the single state object + reducer (`dispatch`) |
| `render.js` | DOM sync from state |
| `playback.js` | every audio decision (start / continue / finish / seek) |
| `chunkedPlayback.js` | per-chunk fetch pump, cache read/write, retries |
| `mediaSession.js` | lockscreen/Control-Center surface: MediaSession metadata, char-estimated positionState, OS action routing via closures injected from app.js (audio decisions stay in `playback.js`) |
| `keepAlive.js` | iOS silent-hold keep-alive: `SilentHoldKeeper` (pause without native pause, audio-clock hard-pause, never-revoked silent WAV source), `seekWhenReady`, `isIOSLike` |
| `interruption.js` | OS-interruption & play-rejection recovery: probe-resume schedule, AbortError/NotAllowedError classification, D6 visibility rules (visible pause → probes; hidden → resume on next foreground; rejected `play()` retries regardless) |
| `chunker.js` | client-side chunking (must stay parity with `server.py`) |
| `api.js` | `/config` fetch + snapshot, model/voice selectors, selection persistence |
| `library.js` | saved-text store (localStorage) |
| `audioCache.js` | audio block store (IndexedDB) |
| `cacheLookup.js` | pure span/overlap queries, miss messages, failsafe options |
| `variantPick.js` | which remembered parameter set to replay an entry with |
| `textNormalizer.js` | deterministic text cleanup before chunking |
| `settings.js`, `settingsPin.js` | settings blob, request fingerprint |
| `reconnect.js`, `theme.js`, `navTitle.js`, `progressBar.js`, `icons.js` | UI plumbing |

### Storage contract (all local — works with zero network)

| Store | Where | Key | Holds |
|---|---|---|---|
| `tts-ui.library` | localStorage | entry `id` | `{id, text, lastUsedAt, lastChunk, variants}` |
| `tts-ui.config` | localStorage | — | last successful `/config` (offline selector source) |
| `tts-ui.selection` | localStorage | — | `{backend, model, voice}` |
| `tts-ui-audio` v2 | IndexedDB | `['library_id','start','len','model','voice']` | one blob per chunk per parameter set |

- `library_id` is `library.id` = 64-bit FNV-1a hex of the **normalized** text,
  so it is content-derived and stable across sessions. It is the join key into
  the entry's `text`; a chunk's text is `text.slice(start, start+len)` — never
  stored in the block.
- The block key is `(start, len, model, voice)`: **chunk sizes are part of the
  cache identity**. Changing `TTS_CHUNK_CHARS`/`TTS_CHUNK_HARD` re-slices the
  text, so old exact keys no longer match (the overlap query in
  `cacheLookup.js` then reports the block as “downloaded under different
  voices” only if the spans still overlap; a full re-chunk usually does not).
- `backend` is not part of the key — model ids are globally unique. `instruct`
  is not part of the key either (global request-time setting).
- Empty voice is stored as `''`, never `null` (IndexedDB rejects null keys).
- **No migration:** the store is fresh-policy. `audioCache._open()` deletes
  the old v1 `tts-audio` store on upgrade; nothing reads old record shapes.
- Cache writes are best-effort for playback but failures are surfaced through
  `CACHE_ERROR` — “generated” must never silently mean “not persisted”.

### Offline replay path

1. Boot with no network: `/config` falls back to the SW runtime cache, then to
   the `tts-ui.config` snapshot; `applyConfig` populates `#model`/`#voice`.
2. Library replay picks a parameter set whose resume chunk is in the block
   store (`variantPick.chooseVariant`) and applies it to the selectors, so the
   visible selection equals the parameters actually being replayed.
3. A miss produces exactly one of two messages from `cacheLookup.missMessage`:
   `The chunk was not downloaded` or
   `The chunk is downloaded under different voices:\n<model>-<voice>…`.
4. `#failsafe` (player controls, above the transport row) lists every
   model-voice the **current** chunk is cached under; choosing one switches the
   GLOBAL model+voice (`api.selectModelVoice`) and retargets the session.

## Endpoint contracts

| Endpoint | Owner | In | Out |
|---|---|---|---|
| `/v1/audio/speech` | every backend | `{input, voice, model, instruct?, response_format}` | mp3/wav audio |
| `/v1/models`, `/v1/audio/voices` | backends (some) | — | JSON lists |
| `/config` | UI proxy | — | `{backends, models, voices}` |
| `/api/audio/speech` | UI proxy (active) | JSON `{input, voice, model, instruct}` | mp3 |
| `/api/speech/multipart` | UI proxy (deprecated) | same JSON | multipart per-chunk audio. **No client consumer — do not use.** |

## Notes / constraints

- **The UI binds dual-stack `"::"`, not `0.0.0.0`.** `localhost` resolves to `::1`
  first on most hosts; a v4-only bind leaves every v6 client with a TCP connection
  that is reset mid-handshake (browser shows a "dead container" error page).
  `tts-ui/server.py` uses `DualStackServer` (`IPV6_V6ONLY=0`) so one socket carries
  v4 and v6; it falls back to `0.0.0.0` only if v6 bind fails. Do **not** revert
  to `ThreadingHTTPServer(("0.0.0.0", ...))`.
- **The UI is TLS-only when a cert exists.** `unified/entrypoint-backend.sh`
  generates a self-signed cert into the persistent `/root/.cache/certs` volume
  (`~/.cache/tts-models/certs` on the host); a plain-HTTP request against that
  socket is reset, not answered. `start.py` probes `127.0.0.1:PORT/config`
  (https then http) and reports the observed scheme — it does not guess from
  the cert file's presence or print an http fallback.
- **The cert persists across rebuilds.** The entrypoint only regenerates when
  the cert is missing or lacks the `[::1]` IP SAN; if the SAN or IP set is
  changed, the on-disk cert is stale and breaks `[::1]`/`localhost` access —
  delete the cert files in `~/.cache/tts-models/certs/` to force a fresh one.
- `start.py` probe targets `127.0.0.1`, never `localhost` — a host-side v6
  mismatch must not decide the reported scheme.
- UI proxy is JSON-only POST; **no multipart upload support** on the server.
  No client-side multipart response parser exists either — `/api/speech/multipart`
  has no consumer and should not be extended.
- `shared/text_cleaner.py` is per-engine (Piper) — not used by the UI proxy.
- **The SW `CACHE` name must be bumped whenever a precached module changes**
  (`tts-ui-v19` today). Precache is the offline boot fallback; `precache.test.mjs`
  asserts every local import is listed and `sw-cache.test.mjs` asserts the
  version/`/config` split. A new module that is not precached boots online
  only and fails offline.
- **Text cleaning and trimming order matters.** `speak()` trims *after*
  `cleanText()`: `cleanText` strips a leading/trailing emoji but leaves its
  surrounding whitespace, so the stored entry text and the replay text would
  otherwise differ by a boundary space — which shifts every chunk span and
  makes span-keyed cache lookups miss.
- Long-form content is chunked + streamed; a 100k-char cap applies.
- Unified container: `unified/Containerfile` + `unified/pyproject.toml`.
- Pod: one `pod/Containerfile.*` per backend plus `tts-ui/Containerfile`.
- Env vars use a `TTS_` prefix; the internal Python constant drops it (`TTS_CHUNK_HARD` → `CHUNK_HARD`).
