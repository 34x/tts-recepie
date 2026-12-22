// ── keepAlive.js — iOS silent-hold keep-alive (lockscreen-plan.md REQ-4) ──
//
// On iOS, a native audio.pause() lets WebKit release the element's CoreAudio
// hardware decoder within ~15 s. Resuming afterwards resolves the play()
// promise and the scrubber advances, but the device is silent ("freeze-lock"
// deadlock — the reported "play after stop on the lockscreen" defect).
//
// The hold: NEVER call pause() on the active element. Instead swap src to a
// generated 2-second silent WAV (loop=true, same element) so the decoder slot
// and audio session stay warm; the UI masks as paused (SET_PAUSED) and the
// MediaSession triple-lock (playbackState 'paused', metadata pinned,
// positionState frozen) is provided by mediaSession.js via isHolding().
//
// Ported from ajaxsys/pwa-audio-player (keepAlive.ts / silentWav.ts), adapted
// for this codebase (see lockscreen-plan.md §2):
//   - blob: chunk sources ARE held — our URLs live for the whole session;
//   - the inactivity hard-pause rides the AUDIO CLOCK (REQ-4d): background
//     iOS suspends setTimeout, but a playing element keeps firing timeupdate;
//   - the silent URL is page-lifetime and NEVER revoked (REQ-4b);
//   - the AirPods flip-flop lives in app.js's mediaSession wiring (REQ-4e) —
//     only OS-originated pause actions invert; this module inverts nothing.
//
// Non-goals (kept out by design): no state.js imports, no dispatch, no DOM.

let cachedSilentUrl = null;

/**
 * A 2-second, 8 kHz, 16-bit mono zero-amplitude PCM WAV as a page-lifetime
 * blob URL. Cached forever: regenerating would hand out a second URL while
 * an old one may still be an element's src (REQ-4b — never revoke).
 */
export function getSilentWavUrl() {
    if (cachedSilentUrl) return cachedSilentUrl;
    if (typeof Blob === 'undefined' || typeof URL === 'undefined'
        || typeof URL.createObjectURL !== 'function') {
        return '';
    }
    try {
        const sampleRate = 8000;
        const numSamples = sampleRate * 2;          // 2 s
        const buffer = new ArrayBuffer(44 + numSamples * 2);
        const view = new DataView(buffer);
        const str = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };

        str(0, 'RIFF');
        view.setUint32(4, 36 + numSamples * 2, true);
        str(8, 'WAVE');
        str(12, 'fmt ');
        view.setUint32(16, 16, true);                // PCM chunk size
        view.setUint16(20, 1, true);                 // PCM format
        view.setUint16(22, 1, true);                 // mono
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true);   // byte rate
        view.setUint16(32, 2, true);                 // block align
        view.setUint16(34, 16, true);                // bits per sample
        str(36, 'data');
        view.setUint32(40, numSamples * 2, true);    // rest stays zero = silence

        cachedSilentUrl = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
        return cachedSilentUrl;
    } catch (err) {
        console.error('[keepAlive] silent WAV construction failed:', err);
        return '';
    }
}

/**
 * Seek `player` to `seconds`, waiting for loadedmetadata when the duration
 * is not yet known (a blob mp3's duration arrives with its metadata; an early
 * currentTime assignment is silently ignored). Shared by the keeper and by
 * playback.js's scrub offsets — one seek-retry implementation, not two.
 */
export function seekWhenReady(player, seconds) {
    const trySet = () => {
        try {
            const dur = player.duration;
            if (!Number.isFinite(dur) || dur <= 0) return false;
            player.currentTime = Math.max(0, Math.min(seconds, dur - 0.05));
            return true;
        } catch { return false; }
    };
    if (trySet()) return;
    const onMeta = () => {
        player.removeEventListener('loadedmetadata', onMeta);
        trySet();
    };
    try { player.addEventListener('loadedmetadata', onMeta); } catch {}
}

/** True on iPhone/iPad Safari — including iPadOS 13+, which masquerades
 *  as desktop macOS (platform "MacIntel" with real touch points). Gates the
 *  silent-hold to the only platform that needs it (REQ-4/D4; injected by
 *  app.js: Settings toggle ∧ isIOSLike()). */
export function isIOSLike() {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    const iPadOS = navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1;
    return /iPad|iPhone|iPod/.test(ua) || iPadOS;
}

export class SilentHoldKeeper {
    /**
     * @param {HTMLAudioElement} player
     * @param {object} opts
     *   shouldActivate() → bool   gate: Settings toggle ∧ iOS (injected by
     *                             app.js; default = never activate)
     *   hardPauseMs               inactivity timeout before a real pause
     *                             (battery); 0 disables. Default 5 minutes.
     *   silentUrl                 test injection for the hold source;
     *                             production resolves getSilentWavUrl().
     *   now() → ms                injectable clock for the audio-clock test.
     *   onHardPause()             optional callback after a hard pause.
     */
    constructor(player, opts = {}) {
        this.player = player;
        this.shouldActivate = opts.shouldActivate ?? (() => false);
        this.hardPauseMs = Number.isFinite(opts.hardPauseMs) ? opts.hardPauseMs : 5 * 60 * 1000;
        this._silentUrlOpt = opts.silentUrl ?? null;
        this._now = opts.now ?? (() => Date.now());
        this.onHardPause = opts.onHardPause ?? null;
        // Called synchronously before every player.pause() this keeper
        // causes (hard-pause, exit-to-native): playback.js marks its
        // intentional-pause flag so the element's pause event is not
        // misclassified as an OS interruption (REQ-4d: a recovery probe
        // must never wake the battery-saver pause).
        this.onNativePause = opts.onNativePause ?? null;

        this.holding = false;
        this.savedSrc = '';
        this.savedTime = 0;
        this.holdStart = 0;
        this._timeout = null;
        this._onTick = null;
    }

    isHolding() { return this.holding; }

    _silentUrl() {
        return this._silentUrlOpt || getSilentWavUrl();
    }

    /** True when `url` is the hold source — the one URL that must never be
     *  revoked (REQ-4b); playback.js's _stopAudio consults this. */
    isSilentSrc(url) {
        return Boolean(url) && url === this._silentUrl();
    }

    /**
     * Enter the hold. Returns true when the caller MUST NOT call
     * audio.pause() — the element now loops silence with the decoder kept.
     */
    tryEnterHold() {
        if (!this.shouldActivate() || this.holding) return false;

        const silent = this._silentUrl();
        const src = this.player.src;
        // Nothing real to hold: no source, the hold loop itself, a cleared
        // element, or nothing actually playing.
        if (!silent || !src || this.isSilentSrc(src) || this.player.paused) return false;

        this.savedSrc = src;
        this.savedTime = this.player.currentTime || 0;
        this.holding = true;
        this.holdStart = this._now();

        // The hold loop: same element, silent src, looping. onended is
        // nulled (with the real handler SAVED) so the loop can never
        // chain-advance the session — and resume/hard-pause restore it,
        // else the chunk's end event fires into nothing and auto-advance
        // dies after a pause cycle (device regression on W2).
        this.savedOnended = this.player.onended;
        try { this.player.onended = null; } catch {}
        try { this.player.loop = true; } catch {}
        this.player.src = silent;

        const p = this.player.play();
        if (p && typeof p.catch === 'function') {
            p.catch(() => {
                // Could not start the silent loop (background gesture rules,
                // codec hiccup): fall back to a real pause — a dead hold that
                // looks paused-but-plays-nothing is worse.
                this._hardPause();
            });
        }

        this._startWatch();
        return true;
    }

    /**
     * Resume from the hold: restore the chunk source, play, and seek back to
     * the breakpoint. Returns true when the caller's normal resume path
     * should be skipped.
     */
    resumeFromHold() {
        if (!this.holding) return false;
        const { savedSrc, savedTime } = this;
        this._stopWatch();
        this.holding = false;
        this.savedSrc = '';
        this.savedTime = 0;
        try { this.player.loop = false; } catch {}
        try { this.player.onended = this.savedOnended; } catch {}
        this.savedOnended = null;
        this.player.src = savedSrc;
        const p = this.player.play();
        if (p && typeof p.catch === 'function') {
            // A rejection here is classified/surfaced by W3 (interruption.js);
            // for now the element sits paused on the right source+position.
            p.catch((e) => console.warn('[keepAlive] resume rejected:', e?.message));
        }
        seekWhenReady(this.player, savedTime);
        return true;
    }

    /**
     * Leave the hold WITHOUT restoring the source — the caller is about to
     * replace or clear the element's src (stopAll / halt / new session /
     * seek). toNativePause surrenders the decoder; otherwise the caller's own
     * pause/swap sequence applies.
     */
    exitHold({ toNativePause = false } = {}) {
        if (!this.holding) return false;
        this._stopWatch();
        this.holding = false;
        this.savedSrc = '';
        this.savedTime = 0;
        try { this.player.loop = false; } catch {}
        if (toNativePause) {
            try { this.onNativePause?.(); } catch {}
            try { this.player.pause(); } catch {}
        }
        return true;
    }

    // ── Inactivity hard-pause (REQ-4d) ────────────────────────────────────
    // Background iOS suspends setTimeout, but a PLAYING element keeps firing
    // timeupdate — the elapsed check rides those events. The setTimeout is a
    // foreground-only fallback (a visible tab also gets timer ticks).

    _startWatch() {
        this._stopWatch();
        if (this.hardPauseMs <= 0) return;
        this._onTick = () => {
            if (!this.holding) return;
            if (this._now() - this.holdStart >= this.hardPauseMs) this._hardPause();
        };
        try { this.player.addEventListener('timeupdate', this._onTick); } catch {}
        this._timeout = setTimeout(() => { if (this.holding) this._hardPause(); }, this.hardPauseMs);
        if (typeof this._timeout?.unref === 'function') this._timeout.unref();
    }

    _stopWatch() {
        if (this._onTick) {
            try { this.player.removeEventListener('timeupdate', this._onTick); } catch {}
            this._onTick = null;
        }
        if (this._timeout) {
            clearTimeout(this._timeout);
            this._timeout = null;
        }
    }

    /** Surrender the decoder after the inactivity window, but leave the
     *  element on the REAL source at the breakpoint, so the app's plain
     *  resume() path continues correctly with no hold knowledge. */
    _hardPause() {
        this._stopWatch();
        this.holding = false;
        const { savedSrc, savedTime } = this;
        this.savedSrc = '';
        this.savedTime = 0;
        try { this.player.loop = false; } catch {}
        try { this.player.onended = this.savedOnended; } catch {}
        this.savedOnended = null;
        try { this.onNativePause?.(); } catch {}
        try { this.player.pause(); } catch {}
        this.player.src = savedSrc;
        seekWhenReady(this.player, savedTime);
        console.info('[keepAlive] inactivity timeout — hard pause to save battery');
        try { this.onHardPause?.(); } catch {}
    }
}
