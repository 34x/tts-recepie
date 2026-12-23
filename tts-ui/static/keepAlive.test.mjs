// keepAlive.test.mjs — iOS silent-hold keeper (lockscreen-plan.md REQ-4).
//
// The keeper's contract: pause WITHOUT calling audio.pause() — swap the
// element to a looping silent source so iOS cannot evict the CoreAudio
// decoder; resume restores the real source at the breakpoint; an inactivity
// hard-pause fires from the AUDIO CLOCK (REQ-4d: background iOS suspends
// setTimeout, but a playing element keeps emitting timeupdate); the silent
// URL is page-lifetime and never revoked (REQ-4b).
//
// The AirPods flip-flop (REQ-4e) is NOT tested here — it lives in app.js's
// mediaSession wiring by design (only OS-originated pause actions invert).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SilentHoldKeeper, getSilentWavUrl, seekWhenReady, isIOSLike } from './keepAlive.js';

class FakePlayer {
    constructor() {
        this._l = {};
        this.src = '';
        this.loop = false;
        this.onended = null;
        this.paused = false;
        this.currentTime = 0;
        this.duration = NaN;
        this.playCalls = 0;
        this.pauseCalls = 0;
        this.removeAttributeCalls = [];
    }
    addEventListener(t, f) { (this._l[t] ||= []).push(f); }
    removeEventListener(t, f) { this._l[t] = (this._l[t] || []).filter((x) => x !== f); }
    emit(t) { for (const f of [...(this._l[t] || [])]) f({}); }
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); }
    pause() { this.pauseCalls++; this.paused = true; }
    removeAttribute(a) { this.removeAttributeCalls.push(a); if (a === 'src') this.src = ''; }
    load() {}
}

function keeperFor(player, opts = {}) {
    return new SilentHoldKeeper(player, {
        shouldActivate: () => true,
        silentUrl: 'blob:silent',
        hardPauseMs: 5 * 60 * 1000,
        ...opts,
    });
}

function playingPlayer() {
    const p = new FakePlayer();
    p.src = 'blob:chunk0';
    p.currentTime = 7;
    p.duration = 30;
    p.paused = false;
    return p;
}

test('gate closed or nothing playing → no hold', () => {
    const p = playingPlayer();
    assert.equal(keeperFor(p, { shouldActivate: () => false }).tryEnterHold(), false);
    assert.equal(keeperFor(p).isHolding(), false);

    const stopped = playingPlayer();
    stopped.paused = true;
    assert.equal(keeperFor(stopped).tryEnterHold(), false, 'a paused element has nothing to keep alive');

    const empty = playingPlayer();
    empty.src = '';
    assert.equal(keeperFor(empty).tryEnterHold(), false);
});

test('enter hold: swaps to the silent loop WITHOUT native pause (REQ-4)', () => {
    const p = playingPlayer();
    const k = keeperFor(p);
    assert.equal(k.tryEnterHold(), true);
    assert.equal(k.isHolding(), true);
    assert.equal(p.src, 'blob:silent');
    assert.equal(p.loop, true);
    assert.equal(p.onended, null, 'the loop can never chain-advance');
    assert.equal(p.pauseCalls, 0, 'the whole point: audio.pause() is never called');
    assert.equal(p.playCalls, 1);
    assert.equal(k.isSilentSrc(p.src), true);
    assert.equal(k.isSilentSrc('blob:chunk0'), false);
});

test('resume from hold: restores src and seeks to the breakpoint', () => {
    const p = playingPlayer();
    const k = keeperFor(p);
    k.tryEnterHold();
    assert.equal(k.resumeFromHold(), true);
    assert.equal(k.isHolding(), false);
    assert.equal(p.src, 'blob:chunk0');
    assert.equal(p.loop, false);
    assert.equal(p.currentTime, 7, 'breakpoint restored (duration already known)');
    assert.equal(p.playCalls, 2);
});

test('hard pause rides the audio clock: timeupdate, not setTimeout (REQ-4d)', () => {
    const p = playingPlayer();
    let fakeNow = 1000;
    let hardPauses = 0;
    let nativePauseMarks = 0;
    const k = keeperFor(p, {
        hardPauseMs: 5000,
        now: () => fakeNow,
        onHardPause: () => hardPauses++,
        onNativePause: () => nativePauseMarks++,
    });
    k.tryEnterHold();
    assert.equal(nativePauseMarks, 0, 'entering the hold never natively pauses');

    fakeNow = 3000;           // 2 s into the hold — nothing yet
    p.emit('timeupdate');
    assert.equal(k.isHolding(), true);

    fakeNow = 6001;            // past the 5-minute-equivalent window
    p.emit('timeupdate');
    assert.equal(k.isHolding(), false);
    assert.equal(p.pauseCalls, 1, 'decoder surrendered to save battery');
    assert.equal(p.src, 'blob:chunk0', 'real source restored for the later plain resume()');
    assert.equal(p.currentTime, 7, 'breakpoint kept');
    assert.equal(hardPauses, 1);
    assert.equal(nativePauseMarks, 1, 'the hard pause marks intentional — its pause event must not trigger W3 recovery');

    // The watch is detached: further ticks are no-ops.
    p.emit('timeupdate');
    assert.equal(hardPauses, 1);
});

test('exitHold(toNativePause) surrenders without restoring (callers own the src)', () => {
    const p = playingPlayer();
    const k = keeperFor(p);
    k.tryEnterHold();
    p.src = 'blob:silent';
    assert.equal(k.exitHold({ toNativePause: true }), true);
    assert.equal(k.isHolding(), false);
    assert.equal(p.pauseCalls, 1);
    assert.equal(p.src, 'blob:silent', 'no restore — stopAll/_haltAudio replace the src anyway');
    assert.equal(k.exitHold({ toNativePause: true }), false, 'exiting twice is a no-op');
});

test('enter-hold play() rejection falls back to a native pause', () => {
    const p = playingPlayer();
    p.play = () => Promise.reject(new Error('NotAllowedError'));
    const k = keeperFor(p);
    assert.equal(k.tryEnterHold(), true);
    return new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
        assert.equal(k.isHolding(), false, 'a dead hold is worse than a real pause');
        assert.ok(p.pauseCalls >= 1);
    });
});

test('seekWhenReady: immediate when duration is known, deferred otherwise, clamped', () => {
    const p = new FakePlayer();
    p.duration = 30;
    seekWhenReady(p, 7);
    assert.equal(p.currentTime, 7);

    const late = new FakePlayer();
    late.duration = NaN;
    seekWhenReady(late, 20);
    assert.equal(late.currentTime, 0, 'nothing before metadata');
    late.duration = 12;
    late.emit('loadedmetadata');
    assert.equal(late.currentTime, 11.95, 'clamped to duration - 0.05');

    late._l['loadedmetadata'] = [];   // the deferred listener removed itself
    late.emit('loadedmetadata');
    assert.equal(late._l['loadedmetadata'].length, 0);
});

test('getSilentWavUrl: page-lifetime blob URL, cached', () => {
    if (typeof URL.createObjectURL !== 'function') return; // non-browser, no Blob URLs
    const u = getSilentWavUrl();
    assert.ok(u.startsWith('blob:'), `a blob URL, got ${u}`);
    assert.equal(getSilentWavUrl(), u, 'cached — never regenerated, never revoked');
});

test('isIOSLike(): iPhone, the iPadOS desktop masquerade, desktops', () => {
    // Node's navigator is a getter-only global — swap via descriptor.
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const setNav = (props) => Object.defineProperty(globalThis, 'navigator',
        { value: props, writable: true, configurable: true });
    try {
        setNav({
            userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
            platform: 'iPhone', maxTouchPoints: 5,
        });
        assert.equal(isIOSLike(), true);

        setNav({
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
            platform: 'MacIntel', maxTouchPoints: 5,
        });
        assert.equal(isIOSLike(), true,
            'iPadOS 13+ masquerades as desktop MacIntel — touch points are the tell');

        setNav({
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit=605.1.15',
            platform: 'MacIntel', maxTouchPoints: 0,
        });
        assert.equal(isIOSLike(), false, 'a real desktop Mac has no touch points');

        setNav({
            userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
            platform: 'Linux x86_64', maxTouchPoints: 0,
        });
        assert.equal(isIOSLike(), false);
    } finally {
        // Node 21+ HAS a navigator global (descriptor restores it); Node 20
        // does not (desc is undefined — defineProperty(undefined) throws).
        // Restore only what existed; the boot-env keep()/restore pattern.
        if (desc) Object.defineProperty(globalThis, 'navigator', desc);
        else delete globalThis.navigator;
    }
});

test('a hold cycle preserves the chunk end handler — auto-advance must survive it', () => {
    const p = playingPlayer();
    const k = keeperFor(p, {});
    const chunkEnd = () => {};
    p.onended = chunkEnd;
    k.tryEnterHold();
    assert.equal(p.onended, null, 'during the hold the silent loop cannot chain-advance');
    k.resumeFromHold();
    assert.equal(p.onended, chunkEnd,
        'device regression: after pause/▶ the chunk ended and NOTHING advanced — the handler was gone');
});

test('hard pause restores the chunk end handler too (the later plain ▶ must still advance)', () => {
    const p = playingPlayer();
    let fakeNow = 1000;
    const k = keeperFor(p, { hardPauseMs: 5000, now: () => fakeNow });
    const chunkEnd = () => {};
    p.onended = chunkEnd;
    k.tryEnterHold();
    fakeNow = 6001;
    p.emit('timeupdate');               // idle past the window → hard pause
    assert.equal(p.onended, chunkEnd,
        'hard pause restores src and breakpoint for the plain resume — the end handler is part of that');
});
