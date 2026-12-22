// playback-interruption.test.mjs — playback.js ⇄ interruption.js integration.
//
// REQ-5 behaviors under test, against the REAL playback.js + state.js with a
// fake player element and an injected (fake) interruption clock:
//
//   - an in-app pause() is INTENTIONAL: the element's resulting 'pause'
//     event never schedules a probe;
//   - an OS-caused 'pause' event (call / Siri / route change) while the
//     chain is playing → state goes paused + probe scheduled (C2: no silent
//     stall), and 'playing' ends any recovery;
//   - play() rejections: AbortError ignored; NotAllowedError (background
//     auto-advance losing the gesture chain) probes REGARDLESS of
//     visibility and ends in a VISIBLE give-up;
//   - deliberate actions (seek to a new chunk) cancel pending probes;
//   - the keeper's native hard-pause is intentional too (REQ-4d: it must
//     not trigger a probe that wakes the saved battery).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as playback from './playback.js';
import { dispatch, getState } from './state.js';

class FakePlayer {
    constructor() {
        this._l = {};
        this.src = '';
        this.loop = false;
        this.onended = null;
        this.paused = true;
        this.ended = false;
        this.currentTime = 0;
        this.duration = NaN;
        this.playCalls = 0;
        this.removeAttributeCalls = [];
        this.playImpl = () => Promise.resolve();
    }
    addEventListener(t, f) { (this._l[t] ||= []).push(f); }
    removeEventListener(t, f) { this._l[t] = (this._l[t] || []).filter((x) => x !== f); }
    emit(t, e) { for (const f of [...(this._l[t] || [])]) f(e || {}); }
    play() {
        // A real element flips paused only on a SUCCESSFUL play; a rejected
        // play leaves it paused. The optimistic flip would hide exactly the
        // desync this suite exists to pin (state "playing", element paused).
        this.playCalls++;
        const p = this.playImpl();
        Promise.resolve(p).then(() => { this.paused = false; }, () => { this.paused = true; });
        return p;
    }
    pause() { this.paused = true; }
    removeAttribute(a) { this.removeAttributeCalls.push(a); if (a === 'src') this.src = ''; }
    load() {}
}

function boot(opts = {}) {
    dispatch({ type: 'RESET' });
    const player = new FakePlayer();
    const S = {
        timers: [],               // {fn, ms, cancelled, fired}
        calls: { watchArmed: 0 },
        visible: true,
        watchCb: null,
    };
    playback.init(player, {
        shouldKeepAlive: () => opts.gateOn ?? false,   // native path unless the hold test wants it
        hardPauseMs: 0,
        interruption: {
            probeDelaysMs: [10, 20],
            schedule: (fn, ms) => { const h = { fn, ms, cancelled: false, fired: false }; S.timers.push(h); return h; },
            cancelTimer: (h) => { if (h) h.cancelled = true; },
            isVisible: () => S.visible,
            watchVisibility: (cb) => { S.watchCb = cb; S.calls.watchArmed++; return () => { S.calls.watchArmed--; }; },
        },
    });
    playback.beginChunked(0);
    dispatch({ type: 'METADATA', chunks: ['alpha beta', 'gamma delta', 'epsilon'], charCounts: null });
    dispatch({ type: 'AUDIO_PART', chunkIdx: 0, bytes: new Uint8Array(4), url: 'blob:c0', genTime: null, pin: '' });
    dispatch({ type: 'AUDIO_PART', chunkIdx: 1, bytes: new Uint8Array(4), url: 'blob:c1', genTime: null, pin: '' });
    playback.playAt(0);
    player.emit('playing');      // faithful browser emulation: the successful play() fires
                                 // 'playing', whose listener clears _startAudioAt's stale
                                 // intentional mark — without it the fake never would
    dispatch({ type: 'STATUS', text: '' });   // clear beginChunked's status — tests assert on exact texts
    S.timers.length = 0;          // playAt's own housekeeping cancels nothing; start clean
    return { player, S };
}

const runNext = (S) => {
    const t = S.timers.find((x) => !x.cancelled && !x.fired);
    if (!t) return false;
    t.fired = true;
    t.fn();
    return true;
};
const flush = () => new Promise((res) => setTimeout(res, 0));

test('in-app pause() is intentional — its element event never schedules a probe', () => {
    const { player, S } = boot();
    playback.pause();
    player.emit('pause');            // what the browser does on player.pause()
    assert.equal(getState().isPaused, true);
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 0, 'no recovery for our own pause');
    assert.equal(getState().statusText, '');
});

test('OS pause event while playing → state paused + probe + visible status, then recovery', async () => {
    const { player, S } = boot();
    player.emit('pause');            // no markIntentional preceded it — OS-caused
    assert.equal(getState().isPaused, true, 'UI shows the truth');
    assert.equal(getState().statusText, 'Interrupted — resuming…');
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 1, 'C2: never a silent stall');

    runNext(S);
    await flush();
    player.emit('playing');          // the successful probe's element event
    assert.equal(getState().isPaused, false);
    assert.equal(runNext(S), false, 'recovery ended — no zombie probes');
});

test('OS pause when every probe fails → visible give-up, honest paused UI', async () => {
    const { player, S } = boot();
    player.playImpl = () => Promise.reject(new Error('NotAllowedError'));
    player.emit('pause');
    runNext(S); await flush();
    runNext(S); await flush();
    assert.equal(player.playCalls >= 1, true);
    assert.equal(getState().isPaused, true, 'give-up restores the honest paused state');
    assert.equal(getState().statusText, 'Paused — tap ▶ to resume');
});

test('AbortError from a chunk start is ignored entirely', async () => {
    const { player, S } = boot();
    player.playImpl = () => Promise.reject({ name: 'AbortError' });
    playback.playAt(1);              // src replaced mid-play
    await flush();
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 0, 'a replaced src is not a failure');
    assert.equal(getState().statusText, '');
});

test('NotAllowedError from a chunk start probes even while HIDDEN (D6: no pause involved), gives up visibly', async () => {
    const { player, S } = boot({ hidden: true });
    S.visible = false;
    player.playImpl = () => Promise.reject({ name: 'NotAllowedError' });
    playback.playAt(1);              // background auto-advance lost the gesture chain
    await flush();
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 1, 'D6: retried regardless of visibility');
    runNext(S); await flush();
    runNext(S); await flush();
    assert.equal(getState().statusText, 'Playback stalled — tap ▶ to continue');
    assert.equal(getState().isPaused, true, 'UI must not show playing while the element is stalled');
});

test('seek to a new chunk cancels pending probes (no zombie play calls)', async () => {
    const { player, S } = boot();
    player.emit('pause');             // OS pause → probe armed
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 1);
    const callsBefore = player.playCalls;
    playback.playAt(1);               // the user seeks — recovery superseded
    assert.ok(S.timers.every((t) => t.cancelled), 'probe cancelled by the seek');
    runNext(S);
    await flush();
    assert.equal(player.playCalls, callsBefore + 1, 'the only play() is the seek itself');
});

test('keeper native pauses are intentional — their events never probe (REQ-4d)', () => {
    const { player, S } = boot({ gateOn: true });
    playback.pause();                 // enter the hold (no native pause)
    playback.beginChunked(0);        // session restart: keeper exits via a NATIVE pause,
                                     // and beginChunked itself does NOT mark — the mark
                                     // under test comes from the keeper's onNativePause hook
    assert.equal(player.paused, true, 'the keeper natively paused the silent loop');
    player.emit('pause');            // the element's own event for that native pause
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 0,
        'the battery-saver pause must not be woken by a recovery probe');
});

test('hidden OS pause (D6): no probe, resume once on foreground', async () => {
    const { player, S } = boot({ hidden: true });
    S.visible = false;
    player.emit('pause');
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 0, 'never probe behind a call screen');
    assert.equal(getState().statusText, 'Interrupted — will resume when you return');
    assert.equal(S.calls.watchArmed, 1);

    S.visible = true;
    S.watchCb(true);
    await flush();
    player.emit('playing');
    assert.equal(getState().isPaused, false, 'resumed once, on the user\'s return');
    assert.equal(S.calls.watchArmed, 0);
});

test('a chunk reaching its end fires pause-before-ended — that is NOT an interruption', async () => {
    const { player, S } = boot();
    player.ended = true;        // the element reached its end; browsers fire 'pause' before 'ended'
    player.emit('pause');
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 0,
        'the natural end is the session heartbeat — no probe, no race with the auto-advance');
    assert.notEqual(getState().statusText, 'Interrupted — resuming…');
    player.ended = false;
});

test('the dead-▶ desync: after a rejected background auto-advance, resume() must recover', async () => {
    const { player, S } = boot();
    // The locked-phone stall (C2): chunk 0 ends, the advance's play() rejects.
    player.playImpl = () => Promise.reject({ name: 'NotAllowedError' });
    player.ended = true; player.emit('pause'); player.ended = false;
    player.onended();                       // natural end → _onChunkEnded → _startAudioAt(1)
    await flush();
    assert.equal(player.src, 'blob:c1', 'the element was retargeted to the next chunk');
    // A real element stays paused after a rejected play(); the fake's play()
    // optimistically clears paused — emulate the element fact:
    player.paused = true;
    // Tap 1 — on the LOCKSCREEN: the page is still background, no gesture
    // reaches it, so this play rejects too. But resume() has already flipped
    // the state to "playing" (isPaused=false) before the rejection is known.
    playback.resume();
    await flush();
    assert.equal(getState().isPaused, false, 'the optimistic resume flipped the state flag');
    const callsAfterLockscreenTap = player.playCalls;
    // Tap 2 — the phone is unlocked, the user taps ▶ IN the app: a real
    // gesture, the play would succeed. State says "playing" while the
    // element sits paused — the old guard `!s.isPaused → return` made this a
    // DEAD button. It must recover.
    player.playImpl = () => Promise.resolve();
    playback.resume();
    await flush();
    assert.ok(player.playCalls > callsAfterLockscreenTap, 'in-app ▶ actually plays the retargeted chunk');
    player.emit('playing');
    assert.equal(getState().isPaused, false);
    assert.equal(runNext(S), false, 'the manual resume ended the probe ladder');
});
