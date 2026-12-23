// ── app.js — TTS PWA entry point (event wiring, effects, SW) ─────────────
import { getState, dispatch, subscribe, __actions, ICONS } from './state.js';
import { SVG_ICONS } from './icons.js';
import * as render from './render.js';
import * as playback from './playback.js';
import { fetchConfig, getChunkSizes, selectModelVoice } from './api.js';
import { startChunked, seekChunked, endChunked, pumpCovers, retargetSession, currentSession, onNetworkOnline } from './chunkedPlayback.js';
import { initMediaSession, seekTarget } from './mediaSession.js';
import { isIOSLike } from './keepAlive.js';
import { library } from './library.js';
import { removeByLibrary, blocksForEntry, getBlock, totalBytes, clear as clearAudioCache } from './audioCache.js';
import { chunkSizesFrom, chooseVariant } from './variantPick.js';
import { failsafeOptions, modelVoiceLabel } from './cacheLookup.js';
import { cleanText } from './textNormalizer.js';
import * as theme from './theme.js';
import { createSettingsStore } from './settings.js';
import * as reconnect from './reconnect.js';
import { BUILD } from './version.js';

// ── Init ────────────────────────────────────────────────────────────────

const player = document.getElementById('player');
render.init();
// iOS silent-hold gate (lockscreen-plan.md REQ-4/D4): Settings toggle ∧ iOS.
// settingsStore is created further below; the closure only runs on the first
// pause(), long after boot — no TDZ at call time.
playback.init(player, {
    shouldKeepAlive: () => settingsStore.get().keepLockscreenAlive && isIOSLike(),
});
theme.init();

// ── Lockscreen / Control Center surface (lockscreen-plan.md REQ-1) ────────
// mediaSession.js owns navigator.mediaSession ONLY; every OS action routes
// back through these closures so audio decisions keep their single owner
// (playback.js). Function declarations below are hoisted, so the wiring can
// live here, next to playback.init.
initMediaSession(player, {
    onPlay: () => togglePlayPause(),
    onPause: () => {
        // REQ-4e (AirPods flip-flop): while holding, the OS surface already
        // shows ▶ — a `pause` action arriving now is an accessory stem asking
        // to wake the real track. In-app pauses never route through this
        // closure, so the inversion is scoped to OS-originated actions only.
        if (playback.isHolding()) playback.resume();
        else playback.pause();
    },
    onPrev: () => {
        const s = getState();
        if (s.playIdx > 0) goToChunkAt(s.playIdx - 1);
    },
    onNext: () => {
        const s = getState();
        const total = s.totalChunks || s.chunks.length;
        if (s.playIdx < total - 1) goToChunkAt(s.playIdx + 1);
    },
    // Estimated-seconds scrub → (chunk, offset) on the same SPEECH_RATE scale
    // the positionState reports, so the scrubber lands where it aims.
    onSeekTo: (sec) => {
        const t = seekTarget(sec);
        if (t) goToChunkAt(t.idx, t.offsetSec);
    },
    describeSession: () => {
        const sel = document.getElementById('model');
        return {
            model: sel?.selectedOptions?.[0]?.dataset?.model || sel?.value || '',
            voice: document.getElementById('voice')?.value || '',
        };
    },
    isHolding: () => playback.isHolding(),   // triple-lock: positionState freezes at the breakpoint
});
document.body.classList.add('mode-chunked'); // chunked is the only transport

// ── Reconnect boot (runs on every load) ──────────────────────────────────
// After a pass-through reconnect the app boots fresh: strip the ?revalidate
// marker from the address bar (it must never linger in history) and restore
// the draft saved before navigation — one-shot: cleared immediately, so a
// later reload cannot resurrect text the user already deleted.
reconnect.stripRevalidate(window.location, window.history);
document.getElementById('text').value = reconnect.loadDraft(localStorage);
reconnect.clearDraft(localStorage);
render.syncTitle();

// ── Persisted settings ──────────────────────────────────────────────────
// Panel toggles are remembered as one JSON blob in localStorage. Applied here
// before any interaction so the panel reflects the saved state.
const settingsStore = createSettingsStore();
const savedSettings = settingsStore.get();
for (const key of ['pasteStream', 'normalizeText', 'keepLockscreenAlive']) {
    const el = document.getElementById(key);
    if (el) {
        el.checked = savedSettings[key];
        el.addEventListener('change', () => settingsStore.set({ [key]: el.checked }));
    }
}

// ── Keyboard avoidance (mobile) ─────────────────────────────────────────
// The layout uses 100dvh; mobile browsers do not reliably shrink that when the
// on-screen keyboard opens, so the Speak bar would land under the keyboard.
// Derive the covered height from visualViewport and expose it as --kb-inset,
// which #mode-input reserves as bottom padding (see style.css).
function updateKeyboardInset() {
    const vv = window.visualViewport;
    if (!vv) return;
    const covered = window.innerHeight - vv.height - vv.offsetTop;
    document.body.style.setProperty('--kb-inset', `${Math.max(0, Math.round(covered))}px`);
}
if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateKeyboardInset);
    window.visualViewport.addEventListener('scroll', updateKeyboardInset);
    updateKeyboardInset();
}

// Set all static icons from single source (state.js ICONS const)
document.getElementById('back-btn').textContent = ICONS.back;
document.getElementById('settings-btn').textContent = ICONS.settings;
document.getElementById('settings-close').textContent = ICONS.close;
document.getElementById('clear').textContent = ICONS.clear;
document.getElementById('prev-chunk').innerHTML = SVG_ICONS.prev;
document.getElementById('next-chunk').innerHTML = SVG_ICONS.next;
document.getElementById('download-btn').textContent = ICONS.download;
document.getElementById('library-btn').querySelector('.icon-btn-icon').textContent = ICONS.library;
document.getElementById('build-tag').textContent = 'Build ' + BUILD;
document.getElementById('build-badge').textContent = BUILD;

// Subscribe: sync DOM on every state change (pixels only — no audio side effects)
subscribe((state) => { render.syncUI(state); });

// Theme toggle (cycle auto → light → dark); document title on typing.
document.getElementById('theme-btn').addEventListener('click', () => theme.cycle());
document.getElementById('text').addEventListener('input', () => render.syncTitle());

// ── Debug panel ───────────────────────────────────────────────────────────
const debugEl = document.getElementById('debug-panel');

subscribe((state) => {
    debugEl.textContent = __actions.join('\n') + '\n\n' + JSON.stringify(state, null, 2);
});

// ── Error toast (with auto-dismiss) ─────────────────────────────────────

let errTimeout = null;
function showError(msg) {
    const el = document.getElementById('err');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(errTimeout);
    errTimeout = setTimeout(() => {
        el.classList.remove('show');
        dispatch({ type: 'CLEAR_ERROR' });
    }, 5000);
}

// Render every state.error the reducer sets. Before this, the reducer was the
// only consumer of `error` and nothing displayed it: chunk failures, empty
// streams and cache breakage were all invisible. `prev.error` is captured so
// the same message is not re-toasted on unrelated dispatches.
subscribe((state, prev) => {
    if (state.error && state.error !== prev.error) showError(state.error);
});

// ── Connectivity ─────────────────────────────────────────────────────────
// Going offline is not fatal: chunks already persisted in IndexedDB still
// play. But nothing can be generated, and the failure otherwise looks like a
// slow server ("Chunk 2 failed after retries (HTTP 0)"). Announce it through
// the same toast channel used for stream/cache errors, so there is exactly
// one place a problem reaches the user.
function reportOffline() {
    if (navigator.onLine) return;   // being online needs no announcement
    dispatch({ type: 'NOTIFY', msg: 'Offline — only audio generated earlier can be played.' });
}
window.addEventListener('offline', reportOffline);
reportOffline();
// Coming back online re-arms the cache-only latch and resumes the pump
// from the first undownloaded chunk — no app restart needed.
window.addEventListener('online', onNetworkOnline);

// ── Settings panel ───────────────────────────────────────────────────────

const settingsPanel = document.getElementById('settings-panel');
const settingsOverlay = document.getElementById('settings-overlay');

function openSettings() {
    settingsPanel.classList.add('open');
    settingsOverlay.classList.add('show');
    refreshStorageLine();
}

// ── Storage transparency (Settings) ───────────────────────────────────────
// The audio cache only grows (every synthesis auto-saves to the library and
// every chunk lands in IndexedDB). The Settings panel is where its size
// becomes visible — and where the user can reclaim it. Library TEXTS are a
// separate store (localStorage) and are never touched by the audio clear.
function fmtBytes(b) {
    return b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`;
}

async function refreshStorageLine() {
    const line = document.getElementById('cache-size');
    const btn = document.getElementById('cache-clear');
    if (!line) return;
    try {
        const bytes = await totalBytes();
        line.textContent = `Cached audio: ${fmtBytes(bytes)}`;
        if (btn) btn.hidden = bytes === 0;
    } catch (e) {
        // The cache module rejects rather than lying with 0 (its guard
        // contract) — surface that honestly instead of a fake "nothing".
        line.textContent = 'Cached audio: unavailable';
        if (btn) btn.hidden = true;
    }
}

document.getElementById('cache-clear').addEventListener('click', async () => {
    if (!confirm('Delete all cached audio? Library texts stay; playback re-generates on demand.')) return;
    let freed = 0;
    try { freed = await totalBytes(); } catch { /* unavailable → report plain clear */ }
    try {
        await clearAudioCache();
        dispatch({ type: 'NOTIFY', msg: freed > 0 ? `Audio cache cleared (${fmtBytes(freed)} freed).` : 'Audio cache cleared.' });
    } catch (e) {
        dispatch({ type: 'CACHE_ERROR', msg: `Audio cache: could not clear (${e?.message || 'storage error'}).` });
    }
    refreshStorageLine();
});
function closeSettings() {
    settingsPanel.classList.remove('open');
    settingsOverlay.classList.remove('show');
}

document.getElementById('settings-btn').addEventListener('click', openSettings);
document.getElementById('settings-close').addEventListener('click', closeSettings);
settingsOverlay.addEventListener('click', closeSettings);

// ── Reload & reconnect ───────────────────────────────────────────────────
// Manual escape hatch for "generation stopped working, everything else is
// fine" — the dropped self-signed-cert exception. A plain reload cannot fix
// it (the SW intercepts and serves cache; see reconnect.js). The decision is
// made IN-PAGE first: a doomed top-level navigation cannot be caught from JS,
// it replaces the app with the browser's error page — so we only navigate
// when the network is provably up, and we tell the user plainly otherwise.
document.getElementById('reconnect-btn').addEventListener('click', async () => {
    const decision = await reconnect.decideReconnect({ onLine: navigator.onLine });

    if (decision === 'offline' || decision === 'no-internet') {
        dispatch({ type: 'NOTIFY', msg:
            'You are offline — reconnect is not possible right now. Your library and saved audio still work.' });
        return;
    }
    if (decision === 'reachable') {
        dispatch({ type: 'NOTIFY', msg:
            'The server is reachable and the connection looks fine — no reconnect needed.' });
        return;
    }

    // 'go': internet up, origin not answering — the reconnect case.
    if (getState().chainPlaying &&
        !confirm('Reconnecting restarts the app and stops the current playback. Continue?')) return;
    reconnect.saveDraft(localStorage, document.getElementById('text').value);
    location.href = reconnect.reconnectUrl();
});

// ── Speak action ─────────────────────────────────────────────────────────

// Library entry currently being synthesized/played (null for ad-hoc text).
// Used to remember the last-played chunk per entry.
let activeEntryId = null;

function buildPayload() {
    const modelSel = document.getElementById('model');
    return {
        input: document.getElementById('text').value,
        voice: document.getElementById('voice').value,
        backend: modelSel.value,
        model: modelSel.selectedOptions[0]?.dataset.model || '',
        instruct: document.getElementById('instruct').value,
    };
}

/** Best-effort: reflect the parameters being replayed in the settings panel. */
function applyVariantToSelectors(v) {
    if (!v) return;
    selectModelVoice(v.model, v.voice);
}

/**
 * Pick the parameter set to replay an entry with. Delegated to variantPick so
 * the choice is testable: live selection first, then every remembered set,
 * probing the audio cache for the resume chunk.
 */
async function pickParams(entry) {
    const ui = buildPayload();
    return chooseVariant(entry, {
        backend: ui.backend, model: ui.model, voice: ui.voice, instruct: ui.instruct,
    }, {
        getBlock,
        defaults: getChunkSizes({ target: 200, hard: 1000 }),
    });
}

async function speak(resumeAt = 0, params = null) {
    // Normalize BEFORE chunking and BEFORE saving to the library, so every
    // backend synthesizes the same cleaned text and the library stores the
    // cleaned version (never the raw, emoji-laden one). When the setting is
    // off, fall back to the raw text unchanged. Cleaning is deterministic and
    // idempotent, so the stored per-entry resume index (lastChunk) stays valid
    // across sessions.
    const raw = document.getElementById('text').value;
    // Trim AFTER cleaning: cleanText strips a leading/trailing emoji but
    // leaves the whitespace around it, so cleanText(raw.trim()) can come back
    // with boundary spaces. The stored entry text and the replay text must be
    // byte-identical or the cache spans (and audio-cache keys) drift.
    const text = settingsStore.get().normalizeText ? cleanText(raw.trim()).trim() : raw.trim();
    if (!text) { showError('Enter some text first.'); return; }

    // Explicit params (library replay) win over the live selectors. The same
    // set is what keys the audio cache, so it must be recorded verbatim.
    const base = buildPayload();
    const p = params ? { ...base, ...params } : base;
    const sizes = chunkSizesFrom(p, getChunkSizes({ target: 200, hard: 1000 }));
    const variant = {
        backend: p.backend, model: p.model, voice: p.voice,
        instruct: p.instruct, chunk: sizes,
    };

    // Auto-save every synthesis to the library (button + paste paths both
    // funnel through here). Dedupe/refresh are handled by the store, which
    // preserves the resume position and every remembered parameter set.
    try {
        library.save(text, variant);
        activeEntryId = library.idFor(text);
    } catch (e) { console.warn('library:', e); }
    if (params) applyVariantToSelectors(variant);

    startChunked({
        text,
        backend: p.backend, model: p.model, voice: p.voice, instruct: p.instruct,
        chunk: sizes,                 // chunk boundaries must match the cache key
        getResumeAt: () => resumeAt,  // start at requested chunk (client concern)
    });
}

document.getElementById('go').addEventListener('click', () => speak());

// ── Paste from clipboard ───────────────────────────────────────────────────
// One-tap clipboard import. The read NEEDS the tap's user gesture — clipboard
// reads are never passive (the OS paste-permission flow rides on that gesture),
// so the button is the whole feature: no sniffing on activation is possible
// or allowed. Hidden entirely when the API is missing; degraded environments
// must degrade, not crash (see tts-ui/test/boot-env.mjs).
const clipboardBtn = document.getElementById('clipboard-btn');
if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
    clipboardBtn.hidden = false;
    clipboardBtn.addEventListener('click', async () => {
        try {
            const text = await navigator.clipboard.readText();
            if (!text || !text.trim()) { showError('Clipboard is empty.'); return; }
            document.getElementById('text').value = text;
            render.syncTitle();
            maybeAutoSpeak();   // same path as a keyboard paste: the toggle governs both
        } catch (e) {
            showError(`Paste failed: ${e?.message || 'permission denied'}`);
        }
    });
}

// ── Clear / back to input ────────────────────────────────────────────────

function resetToInput() {
    endChunked();          // clear session + abort any in-flight chunk fetches
    playback.stopAll();

    // Revoke all blob URLs from the chunk audio store
    for (const c of getState().chunks) {
        if (c.audio?.url) URL.revokeObjectURL(c.audio.url);
    }

    dispatch({ type: 'RESET' });
    activeEntryId = null;
    document.getElementById('text').value = '';
    document.getElementById('text').focus();
    render.syncTitle();
}

document.getElementById('clear').addEventListener('click', resetToInput);
document.getElementById('back-btn').addEventListener('click', resetToInput);

// ── Library ──────────────────────────────────────────────────────────────

function openLibrary() {
    render.renderLibrary(library.list(), document.getElementById('text').value);
    dispatch({ type: 'GOTO_LIBRARY' });
}

document.getElementById('library-btn').addEventListener('click', openLibrary);
document.getElementById('library-back-btn').addEventListener('click', () => {
    dispatch({ type: 'GOTO_INPUT' });
});

// Tap a row → load text and start playback, exactly like input's Speak.
document.getElementById('library-list').addEventListener('click', async (e) => {
    const del = e.target.closest('[data-action="delete"]');
    if (del) {
        // Evict the entry's cached audio before/alongside removing the entry
        // itself. Key for audio is derived from the entry's own text, so we
        // must grab it before library.remove() forgets it.
        const entry = library.get(del.dataset.id);
        if (entry) {
            // A failed eviction leaves unreachable records on disk. Not fatal,
            // but the user should not be told the data is gone when it is not.
            removeByLibrary(entry.id).catch(e => {
                console.warn('audioCache: eviction failed', e);
                dispatch({ type: 'CACHE_ERROR',
                    msg: 'Audio cache: could not remove cached audio for this entry.' });
            });
        }
        library.remove(del.dataset.id);
        render.renderLibrary(library.list(), document.getElementById('text').value);
        return;
    }

    const row = e.target.closest('.library-row');
    if (!row) return;
    const entry = library.get(row.dataset.id);
    if (!entry) return;
    document.getElementById('text').value = entry.text;
    const params = await pickParams(entry);
    speak(entry.lastChunk || 0, params);
});

// ── Navigation controls (imperative: call playback directly) ─────────────

document.getElementById('prev-chunk').addEventListener('click', () => {
    const s = getState();
    if (s.playIdx > 0) goToChunk(s.playIdx - 1);
});

document.getElementById('next-chunk').addEventListener('click', () => {
    const s = getState();
    const total = s.totalChunks || s.chunks.length;
    if (s.playIdx < total - 1) goToChunk(s.playIdx + 1);
});

// Shared: jump playback to a chunk. Chunked mode is the only one that can
// target a NOT-yet-loaded chunk (retargets the fetch cursor to it → end).
//
// Retarget rule (the pump always fills [start → end], skipping cached chunks):
//   - target not downloaded            → retarget (it must be fetched)
//   - target downloaded, BEFORE pump   → retarget (chunks between target and the
//     old pump start are a hole the old pump will never fill; e.g. seek 12 → 3
//     would otherwise play 3 then die at the gap 4…11)
//   - target downloaded, inside pump   → don't retarget (pump already covers it,
//     so no in-flight request is wasted)
function goToChunkAt(idx, offsetSec = 0) {
    const s = getState();
    if (s.transport === 'chunked' && (!s.chunks[idx]?.audio || !pumpCovers(idx))) {
        // Not downloadable-yet (or before the pump): retarget the fetch cursor
        // and stage the scrub offset for when the audio arrives.
        playback.setPendingSeekOffset(offsetSec);
        seekChunked(idx);
    } else {
        playback.playAt(idx, offsetSec);
    }
}
function goToChunk(idx) { goToChunkAt(idx, 0); }

function togglePlayPause() {
    const s = getState();
    // REQ-6: ▶ from the lockscreen after the stream finished replays the
    // text from the first chunk — a dead ▶ is the reported defect class.
    if (s.finished) { goToChunk(0); return; }
    if (s.isPaused || player.paused) {
        playback.resume();
    } else {
        playback.pause();
    }
}

document.getElementById('play-pause').addEventListener('click', togglePlayPause);

// Speed button — stub for future integration
const SPEEDS = [1, 1.25, 1.5, 0.75];
let speedIdx = 0;
document.getElementById('speed-btn').addEventListener('click', () => {
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    player.playbackRate = SPEEDS[speedIdx];
    document.getElementById('speed-btn').textContent = `${SPEEDS[speedIdx]}×`;
});

// ── Failsafe selector (per-current-chunk voice switch) ───────────────────
// Lists every model-voice the current chunk is cached under (from the audio
// block store, not the library). Choosing one switches the GLOBAL model+voice
// to that set and re-targets the session so cached chunks for it play.
const failsafeSel = document.getElementById('failsafe');

async function refreshFailsafe() {
    const s = getState();
    if (s.mode !== 'play' || s.playIdx < 0) {
        failsafeSel.replaceChildren();
        failsafeSel.disabled = true;
        return;
    }
    const idx = s.playIdx;
    const session = currentSession();
    const span = session?.spans?.[idx];
    if (!session || !span) {
        failsafeSel.replaceChildren();
        failsafeSel.disabled = true;
        return;
    }
    let blocks;
    try {
        blocks = await blocksForEntry(session.libraryId);
    } catch (e) {
        failsafeSel.replaceChildren();
        failsafeSel.disabled = true;
        return;
    }
    if (getState().playIdx !== idx || getState().mode !== 'play') return; // stale

    const options = failsafeOptions(blocks, span.start, span.len);
    failsafeSel.replaceChildren();
    for (const o of options) {
        const opt = document.createElement('option');
        opt.value = JSON.stringify(o);
        opt.textContent = modelVoiceLabel(o);
        failsafeSel.appendChild(opt);
    }
    failsafeSel.disabled = options.length === 0;
}

failsafeSel.addEventListener('change', () => {
    let target = null;
    try { target = JSON.parse(failsafeSel.value); } catch { return; }
    if (!target || typeof target.model !== 'string') return;
    selectModelVoice(target.model, target.voice || '');
    retargetSession(target.model, target.voice || '');
});

subscribe((state, prev) => {
    if (state.playIdx !== prev.playIdx || state.mode !== prev.mode) refreshFailsafe();
});

// ── Download MP3 ────────────────────────────────────────────────────────────

document.getElementById('download-btn').addEventListener('click', async () => {
    const s = getState();
    const blobs = [];
    try {
        // Concat every downloaded chunk blob in order.
        for (const c of s.chunks) {
            if (c.audio?.url) blobs.push(await (await fetch(c.audio.url)).blob());
        }
    } catch (e) {
        showError(`Download failed: ${e.message}`);
        return;
    }
    if (!blobs.length) { showError('Nothing to download yet.'); return; }

    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(blobs, { type: 'audio/mpeg' }));
    a.download = `tts-${Date.now()}.mp3`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});

// ── Chunk row tap-to-seek ────────────────────────────────────────────────

document.getElementById('chunk-list').addEventListener('click', (e) => {
    const row = e.target.closest('.chunk-row');
    if (!row) return;
    const idx = Number(row.dataset.index);
    // Chunked mode: allow seeking to a NOT-yet-loaded chunk (retargets the
    // fetch cursor). Other modes: only chunks we already have audio for.
    goToChunk(idx);
});

// ── Progress bar tap-to-seek ────────────────────────────────────────────────

document.getElementById('seg-wrap').addEventListener('click', (e) => {
    const bar = e.target.closest('.bar');
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    const frac = (e.clientX - rect.left) / rect.width;
    const s = getState();
    const total = s.totalChunks || s.chunks.length || 0;
    if (!total) return;
    const idx = Math.max(0, Math.min(total - 1, Math.round(frac * (total - 1))));
    goToChunk(idx);
});

// Scroll active chunk into view on playIdx change
subscribe((state, prev) => {
    if (state.playIdx !== prev.playIdx && state.playIdx >= 0) {
        const row = document.querySelector(`.chunk-row[data-index="${state.playIdx}"]`);
        if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
});

// Remember the last-played chunk per library entry. Persist on every chunk
// change (survives a tab close mid-play); clear it once the stream finishes
// so a completed entry reopens from the start.
subscribe((state, prev) => {
    if (!activeEntryId) return;
    if (state.playIdx !== prev.playIdx && state.playIdx >= 0) {
        try { library.setLastChunk(activeEntryId, state.playIdx); } catch (e) { console.warn('library:', e); }
    }
    if (state.finished && !prev.finished) {
        try { library.setLastChunk(activeEntryId, 0); } catch (e) { console.warn('library:', e); }
    }
});

// ── Keyboard shortcuts ───────────────────────────────────────────────────

document.getElementById('text').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) speak();
});

document.addEventListener('keydown', e => {
    const s = getState();
    if (s.mode === 'play') {
        if (e.key === 'Escape') resetToInput();
        if (e.key === ' ') { e.preventDefault(); document.getElementById('play-pause').click(); }
    }
});

// ── Paste to stream ──────────────────────────────────────────────────────

/** The auto-speak decision, shared by BOTH text-entry paths so they can
 *  never drift: the keyboard-paste event (which fills the textarea after
 *  the event returns, hence the caller's setTimeout) and the clipboard
 *  button (which fills synchronously before calling). One rule: the
 *  "Speak on paste" toggle + non-empty text. */
function maybeAutoSpeak() {
    if (document.getElementById('pasteStream').checked && document.getElementById('text').value.trim()) {
        speak();
    }
}

document.getElementById('text').addEventListener('paste', () => {
    setTimeout(maybeAutoSpeak, 0);   // the browser inserts the text after the event
});

// ── Load config ──────────────────────────────────────────────────────────

fetchConfig();

// ── Service worker ───────────────────────────────────────────────────────

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(e => console.warn('SW:', e));
    });
}
