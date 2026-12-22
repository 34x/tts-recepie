// ── playback.js — imperative audio control for the chunked session ──────────
// The FE chunks the text (chunker.js) and fetches ONE chunk at a time
// (chunkedPlayback.js). This module owns every audio decision: start,
// continue, finish. The player is driven by explicit commands at those
// decision points, NOT by subscribing to state diffs.
//
// Chunk audio lives in state.chunks[i].audio (blob URL + metadata); download
// state lives in state.chunks[i].state. See state.js for the model.

import { dispatch, getState } from './state.js';
import { SilentHoldKeeper, seekWhenReady } from './keepAlive.js';
import { InterruptionRecovery } from './interruption.js';

const MIME = 'audio/mpeg';
// Build marker — if this line is missing from the console, you are running
// STALE code (service worker cache). Every code change bumps this version.
console.log('[tts-build] playback.js v12-resume-guard');

let player = null;          // <audio> element (set via init)
let t0 = 0;                 // session start timestamp (for timing logs)
let waitingForNext = false; // onended fired, next chunk not yet downloaded
let streamComplete = false; // ingestion finished (success or error)
// Chunked-session state (fed via sendPart, see beginChunked)
let chunkedStartAt = 0;       // first chunk to auto-play
let chunkedAudioStarted = false;
let chunkedFinish = null;     // completion callback set by beginChunked
let keeper = null;            // iOS silent-hold keeper (keepAlive.js), created in init
let interruption = null;     // OS-pause / play-rejection recovery (interruption.js), created in init
let pendingSeekOffset = 0;     // seconds into the next-started chunk (lockscreen scrub, REQ-3 of
                              // lockscreen-plan.md): staged when a scrub retargets to a chunk
                              // that is not downloaded yet; consumed by the next _startAudioAt.

export function init(audioEl, opts = {}) {
    player = audioEl;

    // Interruption recovery (lockscreen-plan.md REQ-5, decision D6). The
    // clock / visibility / watcher deps are injectable via opts.interruption
    // (tests); production gets real setTimeout + document.
    interruption = new InterruptionRecovery({
        tryResume: () => player.play(),
        onRecovered: () => { dispatch({ type: 'STATUS', text: '' }); },
        onGiveUp: (context) => {
            // Honest UI: the element is stalled/paused — say so, visibly.
            // This replaces the old silent .catch(() => warn) (root cause C2).
            dispatch({ type: 'SET_PAUSED', paused: true });
            dispatch({
                type: 'STATUS',
                text: context === 'rejected'
                    ? 'Playback stalled — tap ▶ to continue'
                    : 'Paused — tap ▶ to resume',
            });
        },
        onStatus: (text) => dispatch({ type: 'STATUS', text }),
        ...(opts.interruption || {}),
    });

    // iOS silent-hold keeper (lockscreen-plan.md REQ-4). The gate is injected
    // by app.js (Settings toggle ∧ iOS); the default gate never activates,
    // so non-iOS and tests keep the plain native pause. The keeper's native
    // pauses (hard-pause, exit) are INTENTIONAL: they mark the flag so the
    // pause listener below classifies their element events correctly — a
    // recovery probe must never wake the battery-saver hard-pause.
    keeper = new SilentHoldKeeper(player, {
        shouldActivate: opts.shouldKeepAlive ?? (() => false),
        hardPauseMs: opts.hardPauseMs ?? 5 * 60 * 1000,
        onNativePause: () => interruption.markIntentional(),
    });

    // Reconcile the media element's REAL state into app state so the UI can't
    // get stuck showing "playing" when the browser pauses it on its own while
    // the tab is visible (resume() then works, since isPaused flips back).
    // Feeds the existing SET_PAUSED reducer (already guards on a live session),
    // so no new state/flag is added. We reconcile in BOTH directions: a
    // seek/restart internally pauses the element before swapping src and
    // replaying, and that internal pause would otherwise leave the icon stuck
    // on "play" until the next dispatch — the 'playing' event fired by the
    // replay restores it, so listening to both keeps the icon faithful.
    player.addEventListener('pause', () => {
        if (keeper.isHolding()) return; // REQ-4a: hold machinery owns element events
        // A chunk that reached its end fires 'pause' BEFORE 'ended' — that is
        // the session's own heartbeat, not an OS interruption. Classifying it
        // as one would arm a probe that races the auto-advance and litters
        // the status with a false "Interrupted" at every chunk boundary.
        if (player.ended) {
            dispatch({ type: 'SET_PAUSED', paused: true });
            return;
        }
        // Capture the chain status BEFORE the SET_PAUSED dispatch clears it —
        // the reducer sets chainPlaying=false, and this event's meaning (plain
        // paused vs OS interruption) depends on what was true a moment ago.
        const wasChainPlaying = getState().chainPlaying && !getState().finished;
        if (interruption.consumeIntentional()) {
            dispatch({ type: 'SET_PAUSED', paused: true });
            return;
        }
        // UNEXPECTED pause (call / Siri / route change): the UI shows the
        // truth, and REQ-5/D6 recovery decides whether to probe-resume.
        dispatch({ type: 'SET_PAUSED', paused: true });
        if (wasChainPlaying) interruption.onUnexpectedPause();
    });
    player.addEventListener('playing', () => {
        if (keeper.isHolding()) return; // the silent loop's own start is not a resume
        interruption.consumeIntentional(); // a stale mark never leaks into a later pause
        interruption.notePlaying();         // audio is flowing — any pending recovery is moot
        dispatch({ type: 'SET_PAUSED', paused: false });
    });
}

// ── Internal: low-level audio element control ───────────────────────────────

function _startAudioAt(i, offsetSec = 0) {
    const state = getState();
    const audio = state.chunks[i]?.audio;
    if (!audio) return;

    // Consume any staged scrub offset: it belongs to the chunk this seek
    // targeted, never to a later auto-advance (the halted old chunk cannot
    // chain-advance while we wait for the target).
    const off = offsetSec > 0 ? offsetSec : pendingSeekOffset;
    pendingSeekOffset = 0;

    // A live hold is always overridden here (REQ-4c): this function replaces
    // the element source, so the keeper must stop referencing the old one.
    // A new chunk start also supersedes any pending recovery probe (REQ-5).
    interruption.cancelRecovery();
    if (keeper.isHolding()) keeper.exitHold();

    interruption.markIntentional();
    player.pause();
    player.src = audio.url;
    player.onended = () => _onChunkEnded(i);
    console.log(`[tts-timing] CHUNK_STARTED_PLAY idx=${i} +${(performance.now() - t0).toFixed(0)}ms`);
    console.log(`[playback] ▶ chunk ${i}${off > 0 ? ` @${off.toFixed(1)}s` : ''}`);
    const p = player.play();
    if (p && typeof p.catch === 'function') p.catch((e) => {
        // REQ-5: AbortError = src replaced mid-play (normal); anything else
        // (gesture chain lost on background auto-advance, …) probes — and if
        // the probes fail too, gives up VISIBLY instead of a silent stall.
        if (interruption.onPlayRejection(e) === 'abort') return;
        console.warn('[playback] play() rejected:', e?.message);
    });
    if (off > 0) seekWhenReady(player, off);   // duration arrives with metadata
}

function _stopAudio() {
    // REQ-4c: exit the hold before tearing the element down — no hold may
    // reference a source that is about to be cleared.
    interruption.cancelRecovery();
    keeper.exitHold({ toNativePause: true });
    interruption.markIntentional();
    player.pause();
    // REQ-4b: the silent loop's blob URL is page-lifetime — never revoke it.
    if (player.src && player.src.startsWith('blob:') && !keeper.isSilentSrc(player.src)) {
        URL.revokeObjectURL(player.src);
    }
    player.removeAttribute('src');
    player.load();
}

// Pause and detach the current source WITHOUT revoking its blob URL. Used on
// seek: the old chunk must stop immediately, but it stays cached/playable
// (D1.1 preserves downloaded audio across seeks).
function _haltAudio() {
    // REQ-4c: a seek to an undownloaded target overrides a live hold.
    interruption.cancelRecovery();
    keeper.exitHold({ toNativePause: true });
    interruption.markIntentional();
    player.pause();
    player.onended = null;
    player.removeAttribute('src');
    player.load();
}

// Decision point: current chunk finished. Advance or finish?
/**
 * First chunk index >= `from` that has audio, or -1. Pure (no DOM, no
 * module state) so it is unit-testable; holes in a document are skipped by
 * `_onChunkEnded` and by the `sendPart` resume path.
 */
export function nextPlayableIndex(chunks, from) {
    for (let i = from; i < chunks.length; i++) {
        if (chunks[i]?.audio) return i;
    }
    return -1;
}

function _nextPlayable(from) {
    return nextPlayableIndex(getState().chunks, from);
}

function _onChunkEnded(endedIdx) {
    const s = getState();
    // Stale-end guard: a seek moves playIdx while the OLD chunk's audio may
    // still be playing. When that old chunk ends, endedIdx is no longer the
    // active chunk — advancing from it (endedIdx+1) would hijack playback
    // back to a chunk the user already seeked away from.
    if (endedIdx !== s.playIdx) {
        console.log(`[playback] ignoring stale onended chunk=${endedIdx} playIdx=${s.playIdx}`);
        return;
    }
    const next = endedIdx + 1;
    console.log(`[playback] ■ chunk ${endedIdx} ended, playIdx=${s.playIdx}`);

    if (s.chunks[next]?.audio) {
        // Next chunk is already downloaded — advance state and start audio together
        dispatch({ type: 'PLAY_AT', idx: next });
        _startAudioAt(next);
        return;
    }
    // A hole (errored / never downloaded) must not stop the listener when a
    // later chunk is already on disk: skip to the next playable chunk. The
    // hole keeps its error/absent glyph, so the skip is visible, not silent.
    const playable = _nextPlayable(next);
    if (playable >= 0) {
        dispatch({ type: 'PLAY_AT', idx: playable });
        _startAudioAt(playable);
        return;
    }
    if (!s.finished && !streamComplete) {
        // Downloader still working, next chunk hasn't arrived yet — wait for it
        waitingForNext = true;
        console.log(`[playback] ⏳ waiting for chunk ${next}`);
        dispatch({ type: 'STATUS', text: `Waiting for chunk ${next + 1}…` });
    } else {
        // No more chunks coming — mark finished via state machine
        dispatch({ type: 'CHUNK_ENDED' });
        console.log(`[playback] ■ session done after chunk ${endedIdx}`);
    }
}

// ── Public imperative API — called from app.js at explicit decision points ───

/** Start (or restart) playback at a specific chunk index (audio must exist).
 *  `offsetSec` (lockscreen scrub) seeks into the chunk once it loads; a
 *  plain jump clears any staged scrub offset so it cannot leak into a
 *  chunk the user tapped directly. */
export function playAt(idx, offsetSec = 0) {
    const s = getState();
    if (idx < 0 || !s.chunks[idx]?.audio) return; // I3: no audio at target

    waitingForNext = false;
    if (!(offsetSec > 0)) pendingSeekOffset = 0;
    dispatch({ type: 'PLAY_AT', idx });
    _startAudioAt(idx, offsetSec);
}

/** Stage a scrub offset for a chunk that is not downloaded yet: consumed by
 *  the next _startAudioAt — the seek target when its audio arrives. */
export function setPendingSeekOffset(sec) {
    pendingSeekOffset = Number.isFinite(sec) && sec > 0 ? sec : 0;
}

/** True while the iOS silent-hold is masking a pause. app.js feeds this to
 *  mediaSession.js (positionState freeze, triple-lock) and to the flip-flop. */
export function isHolding() {
    return keeper ? keeper.isHolding() : false;
}

/** Pause current playback. With the iOS keep-alive gate on this enters the
 *  silent-hold instead of a native pause (REQ-4): the element keeps playing
 *  a generated silent loop so iOS cannot evict the CoreAudio decoder — the
 *  lockscreen ▶ then resumes instantly at the saved breakpoint. */
export function pause() {
    const s = getState();
    if (s.isPaused || s.finished) return;
    interruption.cancelRecovery(); // a deliberate pause ends any probing
    if (keeper.tryEnterHold()) {
        dispatch({ type: 'SET_PAUSED', paused: true });
        console.log('[playback] ⏸ holding (silent keep-alive)');
        return;
    }
    interruption.markIntentional();
    player.pause();
    dispatch({ type: 'SET_PAUSED', paused: true });
    console.log('[playback] ⏸ paused');
}

/** Resume from pause — or from a silent hold: restore the chunk source at
 *  the breakpoint, then play. */
export function resume() {
    const s = getState();
    if (s.finished) return;
    // Trust the ELEMENT over the state flag. After a rejected background
    // auto-advance (the C2 stall) PLAY_AT has already run — and if a
    // lockscreen ▶ then rejected too, resume() has already optimistically
    // flipped the state — so the state says "playing" while the element sits
    // paused. ▶ must recover that desync, not no-op on it. togglePlayPause
    // checks player.paused for exactly the same reason.
    if (!s.isPaused && !player.paused) return;
    if (keeper.isHolding() && keeper.resumeFromHold()) {
        dispatch({ type: 'SET_PAUSED', paused: false });
        console.log('[playback] ▶ resumed from hold');
        return;
    }
    const p = player.play();
    if (p && typeof p.catch === 'function') p.catch((e) => {
        if (interruption.onPlayRejection(e) === 'abort') return;
        console.warn('[playback] resume rejected:', e?.message);
    });
    dispatch({ type: 'SET_PAUSED', paused: false });
    console.log('[playback] ▶ resumed');
}

/** Stop all audio and clean up media element. */
export function stopAll() {
    waitingForNext = false;
    _stopAudio();
}

// ── Part ingestion for the chunked session ──────────────────────────────────
// chunkedPlayback.js fetches chunks and feeds them here; audio start / continue
// / finish decisions stay in this file, so the imperative audio logic has
// exactly one owner.

export async function sendPart(idx, blob, isLast = false, pin = null) {
    if (!chunkedFinish) return; // no active chunked session
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const url = URL.createObjectURL(new Blob([bytes], { type: MIME }));
    dispatch({ type: 'AUDIO_PART', chunkIdx: idx, bytes, url, genTime: null, pin });

    const s = getState();
    console.log(`[tts-timing] CHUNK_ARRIVED(idxed) idx=${idx} +${(performance.now() - t0).toFixed(0)}ms`);

    if (waitingForNext) {
        // Resume at the first chunk >= playIdx+1 that has audio. `idx` is the
        // chunk that just arrived, but an errored chunk before it means the
        // listener should jump forward to THIS one, not wait for the hole.
        const resumeAt = _nextPlayable(s.playIdx + 1);
        if (resumeAt >= 0) {
            waitingForNext = false;
            dispatch({ type: 'PLAY_AT', idx: resumeAt });
            _startAudioAt(resumeAt);
        }
    } else if (!chunkedAudioStarted && idx >= chunkedStartAt) {
        chunkedAudioStarted = true;
        _startAudioAt(idx);
    }
    if (isLast) {
        completeChunked();
    }
}

// Idempotent session completion. Called by sendPart (final chunk arrived) and
// by the chunked pump when it reaches the end of the text — the latter covers
// the case where the final chunk was already downloaded and therefore never
// fed through sendPart.
export function completeChunked() {
    if (!chunkedFinish) return; // no session, or already completed
    const fin = chunkedFinish;
    chunkedFinish = null;
    streamComplete = true;
    dispatch({ type: 'STREAM_DONE', elapsedMs: performance.now() - t0 });
    if (waitingForNext) {
        waitingForNext = false;
        _onChunkEnded(getState().playIdx);
    }
    fin?.();
}

/**
 * Re-open a chunked session whose pump already completed (completeChunked
 * cleared chunkedFinish). Without this, seekChunked() after the tail would
 * fetch a missing chunk but sendPart() would discard it on the
 * `!chunkedFinish` guard — the blob would be cached yet never ingested or
 * played. No-op while a session is live. rearmChunked() still decides
 * play-vs-halt for the target.
 */
export function reviveChunked() {
    if (chunkedFinish) return;
    chunkedFinish = () => {};
    streamComplete = false;
}

export function beginChunked(resumeAt = 0, pin = null) {
    waitingForNext = false;
    streamComplete = false;
    pendingSeekOffset = 0;   // a scrub offset never survives a session restart
    interruption.cancelRecovery(); // a new session supersedes any pending probe
    // REQ-4c: exit BEFORE the revoke loop below — a hold must never reference
    // a chunk URL the loop is about to revoke.
    keeper.exitHold({ toNativePause: true });
    chunkedStartAt = Math.max(0, Math.trunc(resumeAt) || 0);
    chunkedAudioStarted = false;
    chunkedFinish = () => {}; // session is live until completeChunked() clears it

    for (const c of getState().chunks) {
        if (c.audio?.url) URL.revokeObjectURL(c.audio.url);
    }

    t0 = performance.now();
    dispatch({ type: 'START_STREAM', transport: 'chunked', statusText: 'Fetching chunks…', resumeAt: chunkedStartAt, pin });
}

/**
 * Retarget playback to `idx` (user tapped a chunk / the progress bar).
 * Called by chunkedPlayback.seekChunked() right after it moves the fetch
 * cursor. If the target audio is already downloaded, start it immediately;
 * otherwise sendPart()'s auto-start plays it the moment it arrives.
 * Blob URLs are intentionally NOT revoked — downloaded chunks stay playable.
 */
export function rearmChunked(idx) {
    const s = getState();
    const c = s.chunks[idx];
    if (!c) return;
    chunkedStartAt = idx;
    waitingForNext = false;
    if (c.audio) {
        // Downloaded audio plays even after the pump finished
        // (completeChunked() clears chunkedFinish). Seeking back after the
        // stream is done must not be a silent no-op.
        chunkedAudioStarted = true; // suppress sendPart's auto-start for this idx
        _startAudioAt(idx);
        return;
    }
    if (!chunkedFinish) return; // no live session and nothing already on disk
    chunkedAudioStarted = false;
    // Seek target not downloaded yet: stop the chunk that was playing.
    // Otherwise it keeps sounding (and its stale onended could fire) while
    // the user waits for the new target — playback must follow the seek.
    _haltAudio();
    dispatch({ type: 'STATUS', text: `Fetching chunk ${idx + 1}…` });
}
