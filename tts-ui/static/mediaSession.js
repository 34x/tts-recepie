// ── mediaSession.js — lockscreen / Control Center surface ─────────────────
// The SECOND UI: everything the OS shows about the session (metadata,
// playbackState, position) and every action coming back from it (play,
// pause, prev, next, scrub). This module owns navigator.mediaSession ONLY —
// it never mutates app state and never touches the audio element's src; every
// action routes back through closures injected by app.js, so audio decisions
// keep their single owner (playback.js). See lockscreen-plan.md REQ-1..REQ-3.
//
// The timeline is character-estimated seconds (SPEECH_RATE chars/sec) — the
// same convention as the in-app "~N s" row estimates. The app has no time
// model anywhere else (the play bar is char-proportional), so the lockscreen
// scrubber speaks the app's existing language instead of inventing a second
// one. Intra-chunk progress uses the element's REAL current duration once
// known; the char estimate fills in for everything not yet played.

import { getState, subscribe, SPEECH_RATE } from './state.js';
import { deriveTitle } from './navTitle.js';

// ── Pure timeline math (REQ-2) ─────────────────────────────────────────────

/**
 * Lockscreen position/duration in estimated seconds.
 *   total = Σ chars / SPEECH_RATE
 *   pos   = (chars before playIdx + chars[playIdx]·(t/dur)) / SPEECH_RATE
 * Unknown/invalid duration → intra progress 0 (the boundary, never a guess).
 */
export function timelineOf(chunks, playIdx, t, dur) {
    let totalChars = 0;
    for (const c of chunks) totalChars += (c?.chars || 0);
    const total = totalChars / SPEECH_RATE;
    if (!chunks.length || !Number.isInteger(playIdx) || playIdx < 0 || playIdx >= chunks.length) {
        return { pos: 0, total };
    }
    let before = 0;
    for (let i = 0; i < playIdx; i++) before += (chunks[i]?.chars || 0);
    const chars = chunks[playIdx].chars || 0;
    let intra = 0;
    if (Number.isFinite(dur) && dur > 0 && Number.isFinite(t) && t > 0) {
        intra = Math.min(chars * (t / dur), chars);
    }
    return { pos: (before + intra) / SPEECH_RATE, total };
}

/**
 * Inverse map: estimated seconds → { idx, frac } into the chunk list.
 * An exact chunk boundary belongs to the NEXT chunk at frac 0; positions
 * beyond the end clamp to the last chunk at frac 1.
 */
export function chunkAt(chunks, globalSec) {
    if (!chunks.length) return null;
    const charPos = Math.max(0, Number.isFinite(globalSec) ? globalSec : 0) * SPEECH_RATE;
    let before = 0;
    for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i]?.chars || 0;
        if (charPos < before + c || i === chunks.length - 1) {
            const frac = c > 0
                ? Math.min(1, Math.max(0, (charPos - before) / c))
                : 0;
            return { idx: i, frac };
        }
        before += c;
    }
    return { idx: chunks.length - 1, frac: 1 };
}

/**
 * A scrub target: which chunk, and how many seconds into it (REQ-3).
 * Uses the measured duration when this chunk has played before, the char
 * estimate otherwise — so a replayed range is consistent with what the
 * scrubber displays, and a never-played chunk is at least self-consistent
 * in char space (FS-7's accepted estimate error).
 */
export function seekTargetIn(chunks, globalSec, durations) {
    const at = chunkAt(chunks, globalSec);
    if (!at) return null;
    const chars = chunks[at.idx]?.chars || 0;
    const measured = durations?.get(at.idx);
    const dur = Number.isFinite(measured) && measured > 0 ? measured : chars / SPEECH_RATE;
    return { idx: at.idx, offsetSec: at.frac * dur };
}

// ── Metadata (REQ-1) ────────────────────────────────────────────────────────

const ARTWORK_PATHS = ['/icons/icon-192.png', '/icons/icon-512.png'];

function absolute(p) {
    try { return new URL(p, globalThis.location?.href || 'https://localhost').href; }
    catch { return p; }
}

/**
 * Lockscreen card for a state snapshot, or null when nothing should show
 * (input/library mode, no active chunk). Pure: describeSession supplies the
 * model/voice names (app.js reads the live selectors).
 */
export function metadataFor(s, describeSession) {
    if (!s || s.mode !== 'play') return null;
    const idx = s.playIdx;
    const chunk = s.chunks?.[idx];
    if (!Number.isInteger(idx) || idx < 0 || !chunk) return null;
    const total = s.totalChunks || s.chunks.length || 0;
    let info = null;
    try { info = describeSession ? describeSession() : null; } catch { info = null; }
    return {
        title: deriveTitle(chunk.text) || 'TTS',
        artist: total ? `Chunk ${idx + 1} / ${total}` : 'TTS',
        album: info
            ? `${info.model || '—'} · ${info.voice || 'auto'}`
            : 'TTS',
        artwork: ARTWORK_PATHS.map((p) => ({ src: absolute(p) })),
    };
}

// ── Wiring (REQ-1, REQ-2, REQ-3) ─────────────────────────────────────────────────

// Measured seconds per chunk index, recorded as each chunk's metadata loads.
// Cleared whenever a session ends or a new session starts — indexes alone
// mean nothing across sessions.
const durations = new Map();

/** Wired scrub target: state chunks + the durations this module recorded. */
export function seekTarget(globalSec) {
    return seekTargetIn(getState().chunks, globalSec, durations);
}

function playbackStateOf(s) {
    if (!s || s.mode !== 'play' || !Number.isInteger(s.playIdx) || s.playIdx < 0 || s.finished) {
        return 'none';
    }
    return s.isPaused ? 'paused' : 'playing';
}

/**
 * Attach the lockscreen surface to a player element.
 *
 * handlers (all optional, all read dynamically so tests can swap them):
 *   onPlay/onPause/onPrev/onNext  — app.js closures; audio decisions stay
 *                                  in playback.js (REQ-1a)
 *   onSeekTo(sec)                — estimated-seconds scrub position
 *   describeSession() → {model, voice} — album line (live selectors)
 *   isHolding() → bool           — true while W2's silent-hold is active;
 *                                   freezes positionState at the breakpoint
 *                                   (triple-lock, REQ-4)
 *
 * ms/opts are injectable for tests; production defaults pick up the global
 * mediaSession, MediaMetadata and a 1 s position throttle (REQ-1b — flooding
 * setPositionState resets iOS lockscreen controls to seek buttons).
 */
export function initMediaSession(player, handlers = {}, ms, opts = {}) {
    const mediaSession = ms ?? (typeof navigator !== 'undefined' ? navigator.mediaSession : undefined);
    if (!mediaSession || !player || typeof mediaSession.setActionHandler !== 'function') {
        return () => {};   // unsupported environment — nothing to attach
    }

    const MMCtor = opts.MediaMetadata
        ?? (typeof MediaMetadata !== 'undefined' ? MediaMetadata : null);
    const throttleMs = Number.isFinite(opts.throttleMs) ? opts.throttleMs : 1000;
    const nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const isHolding = () => { try { return Boolean(handlers.isHolding?.()); } catch { return false; } };

    let lastPosEmit = -Infinity;

    // ── Action routing (the lockscreen's buttons call app.js closures) ────
    const set = (action, fn) => { try { mediaSession.setActionHandler(action, fn); } catch {} };
    set('play', () => handlers.onPlay?.());
    set('pause', () => handlers.onPause?.());
    set('previoustrack', () => handlers.onPrev?.());
    set('nexttrack', () => handlers.onNext?.());
    // seekbackward/seekforward deliberately NOT registered (REQ-1): the
    // lockscreen keeps ⏮ ⏭ chunk navigation instead of 15 s skip buttons.
    set('seekto', (d) => {
        const sec = Number.isFinite(d?.seekTime) ? d.seekTime : d?.fastSeek;
        if (Number.isFinite(sec)) handlers.onSeekTo?.(sec);
    });

    // ── Outbound sync ─────────────────────────────────────────────────────
    function syncMetadata(s) {
        const m = metadataFor(s, handlers.describeSession);
        try { mediaSession.metadata = m && MMCtor ? new MMCtor(m) : null; } catch {}
    }

    function syncPosition(s, force = false) {
        if (typeof mediaSession.setPositionState !== 'function') return;
        if (!s || s.mode !== 'play' || isHolding()) return;   // frozen during hold
        const { pos, total } = timelineOf(s.chunks, s.playIdx, player.currentTime, player.duration);
        if (!(total > 0)) return;
        const n = nowFn();
        if (!force && n - lastPosEmit < throttleMs) return;
        lastPosEmit = n;
        try {
            mediaSession.setPositionState({
                duration: total,
                playbackRate: 1,   // the timeline is the app's own estimated scale
                position: Math.min(pos, total),
            });
        } catch {}
    }

    // ── Element clock: real durations + position ticks ────────────────────
    const onMeta = () => {
        const s = getState();
        if (s.mode === 'play' && s.playIdx >= 0 && Number.isFinite(player.duration) && player.duration > 0) {
            durations.set(s.playIdx, player.duration);
        }
    };
    const onTime = () => { if (!isHolding()) syncPosition(getState()); };
    try {
        player.addEventListener('timeupdate', onTime);
        player.addEventListener('loadedmetadata', onMeta);
    } catch {}

    // ── State sync: metadata on chunk boundaries, position ≤ 1/s otherwise ─
    const unsub = subscribe((s, prev) => {
        const leftPlay = prev.mode === 'play' && s.mode !== 'play';
        const newSession = s.mode === 'play' && prev.mode === 'play' && prev.playIdx >= 0 && s.playIdx < 0;
        if (leftPlay || newSession) durations.clear();

        const boundary = s.playIdx !== prev.playIdx || s.mode !== prev.mode;
        if (boundary) { syncMetadata(s); syncPosition(s, true); }
        if (s.isPaused !== prev.isPaused) syncPosition(s, true);

        const st = playbackStateOf(s);
        if (st !== playbackStateOf(prev)) { try { mediaSession.playbackState = st; } catch {} }
    });

    const s0 = getState();
    syncMetadata(s0);
    syncPosition(s0, true);
    try { mediaSession.playbackState = playbackStateOf(s0); } catch {}

    return () => {
        unsub();
        try { player.removeEventListener('timeupdate', onTime); } catch {}
        try { player.removeEventListener('loadedmetadata', onMeta); } catch {}
    };
}
