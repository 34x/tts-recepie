// interruption.js — OS-interruption & play-rejection recovery (lockscreen-plan
// .md REQ-5, decision D6).
//
// Two failure classes, one recovery shape:
//
// 1. An UNEXPECTED pause event on the element (call / Siri / route change).
//    In-app pauses are pre-marked via markIntentional() by the caller; a pause
//    event that consumes no mark is OS-caused.
//    - page VISIBLE  → probe play() on PROBE_DELAYS_MS, then give up VISIBLY
//      (never a silent stall — root cause C2).
//    - page HIDDEN   → never probe (the call screen must not end in an
//      unheard blast): surface a status, resume ONCE on the next foreground.
//
// 2. A rejected play() promise (the old code swallowed these —
//    playback.js:60/:164). AbortError means the src was replaced mid-play and
//    is ignored; anything else (NotAllowedError = gesture chain lost on
//    background auto-advance, …) retries on the same schedule REGARDLESS of
//    visibility — D6: no pause event was involved, the element was the
//    active audio a moment ago.
//
// This module ROUTES (schedules, classifies, watches); it never decides
// playback state itself — onRecovered/onGiveUp/onStatus are the caller's
// dispatchers, tryResume is the caller's play().

export const PROBE_DELAYS_MS = [1000, 2200, 3800, 5800, 8500, 12000, 16000, 22000, 30000];

const PROBING_MSG = 'Interrupted — resuming…';
const BACKGROUND_MSG = 'Interrupted — will resume when you return';

export class InterruptionRecovery {
    constructor(opts = {}) {
        this._delays = (opts.probeDelaysMs && opts.probeDelaysMs.length)
            ? [...opts.probeDelaysMs]
            : [...PROBE_DELAYS_MS];
        this._schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
        this._cancelTimer = opts.cancelTimer ?? ((h) => clearTimeout(h));
        this._isVisible = opts.isVisible
            ?? (() => typeof document === 'undefined' || document.visibilityState === 'visible');
        this._watch = opts.watchVisibility ?? ((cb) => {
            if (typeof document === 'undefined') return () => {};
            const h = () => cb(document.visibilityState === 'visible');
            document.addEventListener('visibilitychange', h);
            return () => document.removeEventListener('visibilitychange', h);
        });
        this._tryResume = opts.tryResume ?? (() => {});
        this._onRecovered = opts.onRecovered ?? (() => {});
        this._onGiveUp = opts.onGiveUp ?? (() => {});
        this._onStatus = opts.onStatus ?? (() => {});

        this._timers = [];
        this._unwatch = null;
        this._active = false;
        this._intentional = false;
    }

    // ---- intentional-pause flag ------------------------------------------
    // The caller marks synchronously before every pause() it causes; the
    // element's pause listener consumes the mark to classify the event.
    markIntentional() { this._intentional = true; }
    consumeIntentional() {
        const v = this._intentional;
        this._intentional = false;
        return v;
    }

    isRecovering() { return this._active; }

    // ---- failure class 1: unexpected pause event --------------------------
    onUnexpectedPause() {
        if (this._active) return;                 // already handling this one
        this._active = true;
        if (this._isVisible()) {
            this._startProbes('interrupted');
        } else {
            // D6: a hidden pause (call screen) must not end in an unheard
            // blast — surface it, resume once when the user comes back.
            this._onStatus(BACKGROUND_MSG);
            const unwatch = this._watch((visible) => {
                if (!visible || !this._active) return;
                unwatch();
                if (this._unwatch === unwatch) this._unwatch = null;
                const p = this._tryResume();
                Promise.resolve(p).then(
                    () => { if (this._active) this._recovered(); },
                    () => this._giveUp('interrupted'),
                );
            });
            this._unwatch = unwatch;
        }
    }

    // ---- failure class 2: rejected play() ---------------------------------
    // Returns 'abort' (ignore entirely) or 'recovering' (probes scheduled).
    onPlayRejection(err) {
        if ((err && err.name) === 'AbortError') return 'abort';
        // Deliberately NO visibility check: a rejected auto-advance happened
        // with no pause event — the element was the active audio; retry.
        if (!this._active) {
            this._active = true;
            this._startProbes('rejected');
        }
        return 'recovering';
    }

    // ---- lifecycle --------------------------------------------------------
    /** Audio is flowing again — whatever recovery was pending is moot. */
    notePlaying() { this.cancelRecovery(); }

    /** Deliberate user/programmatic action supersedes any pending recovery. */
    cancelRecovery() {
        for (const t of this._timers) this._cancelTimer(t);
        this._timers = [];
        if (this._unwatch) { this._unwatch(); this._unwatch = null; }
        this._active = false;
    }

    // ---- internals ---------------------------------------------------------
    _startProbes(context) {
        this._onStatus(PROBING_MSG);
        let i = 0;
        const attempt = () => {
            if (!this._active) return;            // cancelled mid-schedule
            const p = this._tryResume();
            Promise.resolve(p).then(
                () => { if (this._active) this._recovered(); },
                () => {
                    if (!this._active) return;
                    if (i + 1 >= this._delays.length) { this._giveUp(context); return; }
                    i += 1;
                    this._timers.push(this._schedule(attempt, this._delays[i]));
                },
            );
        };
        this._timers.push(this._schedule(attempt, this._delays[0]));
    }

    _recovered() {
        this.cancelRecovery();
        this._onRecovered();
    }

    _giveUp(context) {
        this.cancelRecovery();
        this._onGiveUp(context);
    }
}
