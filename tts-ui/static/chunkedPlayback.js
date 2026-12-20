// ── chunkedPlayback.js — per-chunk fetch orchestration (third mode) ──────────
// The FE chunks the text (chunker.js) and requests ONE chunk at a time via
// POST /api/audio/speech (OpenAI-shaped, OpenAI-compatible passthrough in
// server.py which resolves the backend server-side — descriptor fields like
// `instructions`/`send_model`/`format` never reach the client).
// Deliberately isolated from playback.js's stream coroutine: no shared
// streamGen/waitingForNext machinery. Audio decisions stay in playback.js
// (sendPart/beginChunked). Failure semantics: bounded retry with backoff per
// chunk, then mark unavailable (skipped) — never fake silence, never abort
// the whole stream (unlike the multipart path).

import { chunkTextSpans } from './chunker.js';
import { getChunkSizes } from './api.js';
import { dispatch, getState, downloadedCount } from './state.js';
import { beginChunked, sendPart, rearmChunked, completeChunked, reviveChunked } from './playback.js';
import { computePin } from './settingsPin.js';
import { getBlock, blocksForEntry, save as cacheSave } from './audioCache.js';
import { missMessage } from './cacheLookup.js';
import { library } from './library.js';
import { decideReconnect } from './reconnect.js';

const API = '/api/audio/speech';
const MAX_ATTEMPTS = 3;      // 1 initial + 2 retries
const BACKOFF_MS = [500, 2000];
const CONCURRENCY = 1;       // max in-flight chunk requests (1 = strictly one after another)

// ── Network availability (cache-only mode) ──────────────────────────────────
// A chunk fetch that rejects (TypeError) is ambiguous: the browser is offline
// OR the self-signed-cert exception was dropped OR the server is down — all
// three reject identically from JS. Never conclude "offline" from the
// rejection alone: classify with decideReconnect() (HEAD to origin, then a
// public URL). Cert-loss reports as 'go' (internet up, origin not answering),
// which is a reconnect remedy, not an offline one.
let _networkMode = 'unknown';   // 'unknown' | 'ok' | 'offline' | 'unreachable'
let _networkChecked = false;    // probe at most once per connectivity epoch;
                                // onNetworkOnline() re-arms it so a reconnect retries

const NETWORK_MESSAGES = {
    offline: 'Offline — playing cached audio only.',
    unreachable: "Can't reach the server — use Reload & reconnect.",
};

/** Map a decideReconnect() result to a pump mode. Pure — unit-tested. */
export function networkModeFromDecision(decision) {
    switch (decision) {
        case 'offline':
        case 'no-internet': return 'offline';
        case 'go': return 'unreachable';
        default: return 'ok'; // 'reachable' or anything unexpected
    }
}

/** True when the pump must not attempt the network for a cache miss. */
export function skipNetwork(mode) {
    return mode === 'offline' || mode === 'unreachable';
}

/**
 * Chunk sizes for a session. A remembered parameter set carries its own sizes
 * because chunk texts (and therefore cache keys) depend on them; otherwise use
 * the /config-derived fallback.
 */
export function resolveChunkSizes(chunk, fallback) {
    if (chunk && Number.isFinite(chunk.target) && Number.isFinite(chunk.hard)) {
        return { target: Math.trunc(chunk.target), hard: Math.trunc(chunk.hard) };
    }
    return fallback;
}

// ── Session state (module-level: one chunked session at a time) ──────────────
// The pump is restartable: seekChunked() aborts the in-flight requests of the
// current pump (network-level cancel — no orphaned downloads) and starts a new
// pump at the selected index, running forward to the end. Already-downloaded
// chunks are skipped, so seek-back costs no traffic.
let _session = null;   // { text, voice, model, instruct, backend, spans, pin, libraryId }
let _pumpCtrl = null;  // AbortController for the current pump's in-flight fetches
let _pumpGen = 0;      // generation — stale pumps observe this and exit
let _pumpStart = -1;   // first index the LIVE pump is filling from (-1 = none)
let _cacheReported = { read: false, write: false }; // once-per-session error latch

/**
 * Surface a broken audio cache to the UI, at most once per operation per
 * session. A cache failure never blocks playback (callers degrade to plain
 * fetch), but it MUST be visible: otherwise "chunk downloaded" silently means
 * "not persisted", and the user only discovers it when offline replay fails.
 */
function _reportCacheFailure(op, err) {
    if (_cacheReported[op]) return;
    _cacheReported[op] = true;
    // The error's identity is the whole diagnostic value here: SecurityError
    // (storage blocked), VersionError (DB at a higher version), NotFoundError
    // (store missing) and QuotaExceededError (write only) need different fixes
    // and must never be flattened into one generic sentence.
    const OP_LABEL = { read: 'read', write: 'write' };
    const opLabel = OP_LABEL[op] || op;
    console.error(`[audioCache] ${opLabel} failed:`, err);
    const name = err?.name || 'Error';
    const detail = err?.message ? `: ${err.message}` : '';
    dispatch({
        type: 'CACHE_ERROR',
        msg: `Audio cache ${opLabel} failed (${name}${detail}). This session works, but audio will not be available offline.`,
    });
}

/**
 * True when the live pump is filling the forward range that contains `idx`.
 * The pump always runs [start → end], skipping cached chunks, so any index
 * >= start is (or will be) downloaded by it. Indices before start are NOT
 * covered — e.g. seeking back from 12 to 3 leaves 4…11 as a hole the pump
 * (starting at 12) will never fill. Callers use this to decide whether a
 * cached target can be played as-is or needs the pump retargeted.
 */
export function pumpCovers(idx) {
    return _pumpStart >= 0 && idx >= _pumpStart;
}

/** Abort the current pump (if any). Called on seek, and on session end. */
function _abortPump() {
    _pumpGen++;
    if (_pumpCtrl) { try { _pumpCtrl.abort(); } catch {} _pumpCtrl = null; }
    // In-flight chunks are now dead (their AUDIO_PART will never arrive).
    // Clear their 'downloading' spinners back to 'pending' so no row is stuck
    // "generating" after a seek. No-op when nothing was in flight.
    dispatch({ type: 'CHUNK_FETCH_RESET' });
}

/**
 * Retarget the download+playback cursor to `idx`. Aborts in-flight fetches
 * from the previous cursor and starts a fresh pump at idx → end. Cached
 * chunks (< idx, or later ones already fetched) are preserved and skipped.
 */
export function seekChunked(idx) {
    if (!_session) return;
    const spans = _session.spans;
    const target = Math.max(0, Math.min(spans.length - 1, Math.trunc(idx) || 0));
    dispatch({ type: 'SEEK_AT', idx: target });
    reviveChunked();        // pump may have completed; sendPart needs a live session
    rearmChunked(target);   // move audio cursor (instant if cached)
    resumePump(target);
}

export function startChunked(opts) {
    const {
        text, voice, model, instruct, backend,
        getResumeAt,    // () -> first chunk index to fetch/play (client concern)
    } = opts;

    // Chunk sizes come from the caller when replaying a remembered parameter
    // set (the cache key is computed from these chunk texts, so they must match
    // the sizes that generated the cached audio). Otherwise they come from
    // /config, falling back to the chunker.js defaults.
    const sizes = resolveChunkSizes(opts.chunk, getChunkSizes({ target: 200, hard: 1000 }));
    const spans = chunkTextSpans(text, sizes.target, sizes.hard);
    if (!spans.length) {
        dispatch({ type: 'STREAM_ERROR', msg: 'Nothing to synthesize.' });
        return;
    }

    // Order matters: START_STREAM (dispatched inside beginChunked) resets the
    // whole state, so METADATA/SET_TOTAL must come after it or the chunk rows
    // get wiped.
    const pin = computePin({ backend, model, voice, instruct });
    const resume = getResumeAt ? Math.max(0, Math.trunc(getResumeAt()) || 0) : 0;
    beginChunked(resume, pin); // dispatches START_STREAM + resets

    // Total up front so render/seek show the full timeline immediately
    dispatch({ type: 'METADATA', chunks: spans.map(s => s.text), charCounts: null }); // chunk list rows + statuses
    dispatch({ type: 'SET_TOTAL', count: spans.length });

    _session = { text, voice, model, instruct, backend, spans, pin,
                 libraryId: library.idFor(text) };
    _cacheReported = { read: false, write: false };  // fresh latch per session
    _networkMode = 'unknown';
    _networkChecked = false;
    // Fast, safe path: no interface up means no network — no probe needed.
    // (onLine=true is unreliable the other way, so it only short-circuits here.)
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        _networkMode = 'offline';
        dispatch({ type: 'NOTIFY', msg: NETWORK_MESSAGES.offline });
    }
    // Make cached audio before the resume point visible/playable. The pump
    // only walks [resume -> end], so without this those chunks look pending
    // even though they are on disk (and are excluded from Download).
    _hydratePrefix(_session, resume);
    _abortPump();                    // cancel any previous session's pump
    const gen = _pumpGen;            // capture this session's generation
    _pump(resume, gen, spans.length - 1);
}

/**
 * Mark chunks [0, resume) that already exist in the audio cache as downloaded.
 * Deliberately does NOT move the play cursor (unlike AUDIO_PART): hydration is
 * about visibility, the resume point still decides where playback starts.
 */
async function _hydratePrefix(session, resume) {
    const { spans, voice, model, pin, libraryId } = session;
    for (let i = 0; i < resume && i < spans.length; i++) {
        if (_session !== session) return;   // superseded by a new session
        let rec = null;
        try {
            rec = await getBlock(libraryId, spans[i].start, spans[i].len, model, voice);
        } catch (e) {
            _reportCacheFailure('read', e);
            return;
        }
        if (_session !== session) return;
        if (!rec?.audio) continue;
        if (typeof Blob !== 'undefined' && !(rec.audio instanceof Blob)) continue;
        let url;
        try { url = URL.createObjectURL(rec.audio); } catch { continue; }
        dispatch({
            type: 'CHUNK_CACHED', chunkIdx: i,
            url, bytes: rec.audio.size || 0, pin,
        });
    }
}

/**
 * Fetch chunks sequentially from `start` to `last`, feeding each via sendPart.
 * Runs at most CONCURRENCY requests in flight at once; already-cached indices
 * are skipped without a network call. A pump becomes stale when _pumpGen changes
 * (seek/new session) — it then stops and its in-flight requests are aborted
 * by _abortPump().
 */
function _pump(start, gen, last) {
    const { spans, voice, model, instruct, backend, pin, libraryId } = _session;
    const ctrl = new AbortController();
    _pumpCtrl = ctrl;
    _pumpStart = start;
    const stale = () => gen !== _pumpGen;

    const fetchChunk = async (idx) => {
        const span = spans[idx];
        // Single source of truth: this exact object is serialized as the
        // request body. The cache key is the block's compound key
        // (library_id, start, len, model, voice) — start/len come from the
        // span, so key identity is span identity by construction.
        const fetchBody = { input: span.text, voice, model, instruct, backend };

        // Exact-hit lookup: same span + selected model/voice. A cache failure
        // degrades to a fetch (and is reported once), never a silent miss.
        let rec = null;
        try {
            rec = await getBlock(libraryId, span.start, span.len, model, voice);
        } catch (e) {
            _reportCacheFailure('read', e);
        }
        if (rec?.audio) {
            console.log(`[audioCache] HIT chunk=${idx}`);
            return rec.audio;   // Blob — bypasses CHUNK_FETCHING spinner phase
        }

        // Cache-only mode: do not attempt the network for a miss. Report the
        // precise reason this chunk cannot be played (R3) and mark it errored.
        if (skipNetwork(_networkMode)) {
            let msg = null;
            try {
                msg = missMessage(await blocksForEntry(libraryId), span.start, span.len);
            } catch (e) {
                _reportCacheFailure('read', e);
            }
            if (msg != null) dispatch({ type: 'NOTIFY', msg });
            dispatch({ type: 'CHUNK_UNAVAILABLE', idx });
            return null;
        }

        dispatch({ type: 'CHUNK_FETCHING', idx }); // row shows a spinner while in flight
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            if (stale()) return null;
            try {
                const resp = await fetch(API, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(fetchBody),
                    signal: ctrl.signal,   // network-level cancel on seek
                });
                if (resp.ok) {
                    const blob = await resp.blob();
                    // Persist for future offline replay. Fire-and-forget: a
                    // cache write failure must not disturb the live session.
                    cacheSave({
                        library_id: libraryId,
                        start: span.start,
                        len: span.len,
                        model,
                        voice,
                        audio: blob,
                    }).catch(e => {
                        // Playback proceeds either way, but the user
                        // must know the chunk will NOT be replayable
                        // offline — otherwise "generated" silently
                        // means "not persisted".
                        console.warn('[audioCache] save failed:', e);
                        _reportCacheFailure('write', e);
                    });
                    return blob;
                }
                const code = resp.status;
                if (attempt < MAX_ATTEMPTS) {
                    dispatch({ type: 'RETRY_SCHEDULED', chunkIdx: idx, code, attempt });
                    await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]);
                    continue;
                }
                dispatch({ type: 'RETRY_FAILED', chunkIdx: idx, code }); // mark unavailable, skip
                return null;
            } catch (e) {
                if (stale() || e.name === 'AbortError') return null;
                // First network-level rejection: classify the reason once. A
                // rejection is NOT proof of offline — it may be a dropped cert
                // exception, which decideReconnect reports as 'go'.
                if (_networkMode === 'unknown' && !_networkChecked) {
                    _networkChecked = true;
                    try {
                        const onLine = typeof navigator !== 'undefined' ? navigator.onLine : true;
                        _networkMode = networkModeFromDecision(await decideReconnect({ onLine }));
                    } catch {
                        _networkMode = 'ok'; // probe blew up — keep retrying
                    }
                    if (skipNetwork(_networkMode)) {
                        dispatch({ type: 'NOTIFY', msg: NETWORK_MESSAGES[_networkMode] });
                        dispatch({ type: 'CHUNK_UNAVAILABLE', idx });
                        return null;
                    }
                    // 'ok': the origin actually answers — fall through to retry.
                }
                if (skipNetwork(_networkMode)) {
                    // Already classified on an earlier chunk.
                    dispatch({ type: 'CHUNK_UNAVAILABLE', idx });
                    return null;
                }
                if (attempt < MAX_ATTEMPTS) {
                    dispatch({ type: 'RETRY_SCHEDULED', chunkIdx: idx, code: 0, attempt });
                    await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]);
                    continue;
                }
                dispatch({ type: 'RETRY_FAILED', chunkIdx: idx, code: 0 });
                return null;
            }
        }
        return null;
    };

    // Windowed pipeline: keep up to CONCURRENCY requests ahead of the cursor.
    // CONCURRENCY=1 means strictly one fetch at a time — a seek starts exactly
    // one request (the target), not target+1.
    (async () => {
        let next = start;
        const inflight = new Map(); // idx -> Promise<blob|null>

        const launch = (i) => {
            if (i < start || i > last || i >= spans.length) return;
            if (inflight.has(i)) return;
            if (getState().chunks[i]?.audio) return; // already downloaded — skip, no traffic
            inflight.set(i, fetchChunk(i));
        };
        launch(start);

        for (; next <= last; next++) {
            if (stale()) return;
            const p = inflight.get(next);
            inflight.delete(next);
            if (getState().chunks[next]?.audio) {
                // Already downloaded (e.g. seek-back): feed nothing, but keep
                // the window filled so the downloader runs forward.
                for (let k = 1; k <= CONCURRENCY; k++) launch(next + k);
                continue;
            }
            const blob = p ? await p : null;
            if (stale()) return;
            if (blob) {
                // Await: sendPart ingests the blob (arrayBuffer) and dispatches
                // AUDIO_PART. Without this the loop can reach the tail and call
                // completeChunked() while the final chunk's AUDIO_PART is still
                // pending -> STREAM_DONE with nothing downloaded.
                await sendPart(next, blob, next === last, pin);
                if (stale()) return;
            }
            // Fill the window from the tail
            for (let k = 1; k <= CONCURRENCY; k++) launch(next + k);
        }

        // Reached the end of the text. Only a pump that ran to the text's
        // final chunk completes the session; a stale pump exited above.
        // Idempotent: if the last chunk was already cached (and thus never fed
        // through sendPart), this is what closes the session.
        if (stale() || last !== spans.length - 1) return;
        const s = getState();
        if (!downloadedCount(s) && !s.finished) {
            // Nothing ever arrived (all failed / nothing queued)
            dispatch({ type: 'STATUS', text: 'No chunks available — tap a chunk or re-Play' });
        }
        completeChunked();
    })().catch(e => { if (!stale()) dispatch({ type: 'STREAM_ERROR', msg: e.message }); });
}

/** Abort the live pump and start a fresh one at `start` → end. The caller
 * owns whether the play cursor moves (seekChunked) or stays put
 * (onNetworkOnline). */
function resumePump(start) {
    _abortPump();
    const gen = _pumpGen;
    // isLast: the last *chunk index in the whole text* — sendPart uses it to
    // close the session, so a partial pump (start → end) still finishes when
    // the text's final chunk lands.
    _pump(start, gen, _session.spans.length - 1);
}

/**
 * Browser 'online' transition: the cache-only latch was a snapshot of the
 * connectivity at classification time, not a live status. Re-arm the probe
 * and resume the pump from the first chunk that never made it into the
 * cache, so a reconnect downloads without restarting the app. Deliberately
 * does NOT move the play cursor (unlike seekChunked): a reconnect must not
 * halt or restart whatever the user is currently listening to. No-op when
 * there is no session or the latch was never set (never classified, or
 * already 'ok' — the normal retry path already handles that).
 */
export function onNetworkOnline() {
    if (!_session || !skipNetwork(_networkMode)) return false;
    _networkMode = 'unknown';
    _networkChecked = false;
    const firstMissing = getState().chunks.findIndex(
        c => c && !c.audio && c.state !== 'downloading');
    if (firstMissing < 0) return true; // latch reset; nothing to fetch
    reviveChunked(); // pump may have completed; sendPart needs a live session
    resumePump(firstMissing);
    return true;
}

/** Clear the session (used when leaving playback) so a later seek is a no-op. */
export function endChunked() {
    _abortPump();
    _pumpStart = -1;
    _session = null;
}

/**
 * Session accessor for the failsafe selector: the active library id and the
 * chunk spans (start/len into the entry text). Null when not playing.
 */
export function currentSession() {
    if (!_session) return null;
    return { libraryId: _session.libraryId, spans: _session.spans };
}

/**
 * Switch the live session to a cached (model, voice) set — the failsafe path.
 * Backend follows from the model (model ids are globally unique). `instruct`
 * is deliberately NOT switched: it is a global request-time setting, not part
 * of a block's identity. Re-targets the pump from the current chunk so cached
 * blocks for this set play and the rest are reported via R3.
 */
export function retargetSession(model, voice) {
    if (!_session) return false;
    _session.model = model;
    _session.voice = voice;
    _session.backend = model;
    _session.pin = computePin({
        backend: model, model, voice, instruct: _session.instruct,
    });
    const idx = getState().playIdx;
    if (idx >= 0) seekChunked(idx);
    return true;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }