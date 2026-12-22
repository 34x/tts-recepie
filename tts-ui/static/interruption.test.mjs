// interruption.test.mjs — OS-interruption & play-rejection recovery (REQ-5, D6).
//
// Contract under test:
//   - an intentional-pause flag separates app-caused pauses from OS ones
//     (call / Siri / route change) — only the latter trigger recovery;
//   - a VISIBLE unexpected pause probes play() on the schedule
//     [1, 2.2, 3.8, 5.8, 8.5, 12, 16, 22, 30] s, then gives up VISIBLY;
//   - a HIDDEN unexpected pause never probes in the background (D6 — a call
//     screen pause must not blast audio when the call ends unseen): it
//     surfaces a status and resumes once on the next foreground;
//   - a play() rejection retries on the same schedule REGARDLESS of
//     visibility (D6: no pause event involved — the element was the active
//     audio a moment ago); AbortError is ignored entirely.
//
// The clock, visibility and watchers are injected — no real timers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InterruptionRecovery, PROBE_DELAYS_MS } from './interruption.js';

assert.deepEqual(PROBE_DELAYS_MS, [1000, 2200, 3800, 5800, 8500, 12000, 16000, 22000, 30000],
    'the schedule is part of the spec (REQ-5)');

function rig(over = {}) {
    const S = {
        timers: [],              // {fn, ms, cancelled, fired}
        calls: { resumed: 0, recovered: 0, giveUps: [], statuses: [], watchArmed: 0 },
        visible: true,
        resume: () => Promise.resolve(),
        watchCb: null,
    };
    const r = new InterruptionRecovery({
        probeDelaysMs: [10, 20, 30],      // 3 probes for tests
        schedule: (fn, ms) => { const h = { fn, ms, cancelled: false, fired: false }; S.timers.push(h); return h; },
        cancelTimer: (h) => { if (h) h.cancelled = true; },
        isVisible: () => S.visible,
        watchVisibility: (cb) => { S.watchCb = cb; S.calls.watchArmed++; return () => { S.calls.watchArmed--; }; },
        tryResume: () => { S.calls.resumed++; return S.resume(); },
        onRecovered: () => { S.calls.recovered++; },
        onGiveUp: (ctx) => { S.calls.giveUps.push(ctx); },
        onStatus: (t) => { S.calls.statuses.push(t); },
        ...over,
    });
    return { r, S };
}

/** Run the oldest pending (not cancelled, not fired) timer once. */
function runNext(S) {
    const t = S.timers.find((x) => !x.cancelled && !x.fired);
    if (!t) return false;
    t.fired = true;
    t.fn();
    return true;
}
const flush = () => new Promise((res) => setTimeout(res, 0));   // settle probe promises

test('intentional-pause flag: set once, consumed once', () => {
    const { r } = rig();
    assert.equal(r.consumeIntentional(), false);
    r.markIntentional();
    assert.equal(r.consumeIntentional(), true);
    assert.equal(r.consumeIntentional(), false);
});

test('visible unexpected pause → probe loop → recovered on first success', async () => {
    const { r, S } = rig();
    r.onUnexpectedPause();
    assert.equal(S.calls.statuses[0], 'Interrupted — resuming…');
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 1, 'first probe scheduled');

    runNext(S);
    await flush();
    assert.equal(S.calls.resumed, 1);
    assert.equal(S.calls.recovered, 1, 'play() resolved — done');
    assert.deepEqual(S.calls.giveUps, []);
    assert.equal(r.isRecovering(), false);
    assert.equal(runNext(S), false, 'no further probes after recovery');
});

test('visible unexpected pause, all probes fail → visible give-up, no zombie timers', async () => {
    const { r, S } = rig();
    S.resume = () => Promise.reject(new Error('NotAllowedError'));
    r.onUnexpectedPause();
    for (let i = 0; i < 3; i++) { runNext(S); await flush(); }
    assert.equal(S.calls.resumed, 3, 'exactly one attempt per scheduled delay');
    assert.deepEqual(S.calls.giveUps, ['interrupted']);
    assert.equal(S.calls.recovered, 0);
    assert.equal(r.isRecovering(), false);
});

test('hidden unexpected pause (D6): no background probes, resume once on foreground', async () => {
    const { r, S } = rig();
    S.visible = false;
    r.onUnexpectedPause();
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 0, 'never probe in the background');
    assert.equal(S.calls.statuses[0], 'Interrupted — will resume when you return');
    assert.equal(S.calls.watchArmed, 1, 'foreground watcher armed');

    S.visible = true;
    S.watchCb(true);
    await flush();
    assert.equal(S.calls.resumed, 1);
    assert.equal(S.calls.recovered, 1);
    assert.equal(S.calls.watchArmed, 0, 'watcher detached after use');
    assert.deepEqual(S.calls.giveUps, []);
});

test('hidden foreground attempt fails → give-up, still no probe loop', async () => {
    const { r, S } = rig();
    S.visible = false;
    S.resume = () => Promise.reject(new Error('NotAllowedError'));
    r.onUnexpectedPause();
    S.visible = true;
    S.watchCb(true);
    await flush();
    assert.equal(S.calls.resumed, 1, 'a single foreground attempt');
    assert.deepEqual(S.calls.giveUps, ['interrupted']);
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 0);
});

test('onPlayRejection: AbortError ignored; anything else probes even while hidden (D6)', async () => {
    const { r: rAbort, S: SAbort } = rig();
    assert.equal(rAbort.onPlayRejection({ name: 'AbortError' }), 'abort');
    assert.equal(SAbort.timers.length, 0, 'a replaced src is not a failure — nothing scheduled');

    const { r, S } = rig();
    S.visible = false;                       // hidden AND no pause event → still retries
    assert.equal(r.onPlayRejection({ name: 'NotAllowedError' }), 'recovering');
    assert.equal(S.timers.filter((t) => !t.cancelled).length, 1);
    assert.equal(S.calls.statuses[0], 'Interrupted — resuming…');

    runNext(S);
    await flush();
    assert.equal(S.calls.resumed, 1);
    assert.equal(S.calls.recovered, 1);
});

test('notePlaying cancels everything (audio is flowing — recovery is moot)', async () => {
    const { r, S } = rig();
    r.onUnexpectedPause();
    r.notePlaying();
    assert.equal(r.isRecovering(), false);
    assert.ok(S.timers.every((t) => t.cancelled));
    runNext(S);                       // a cancelled timer must be a no-op
    await flush();
    assert.equal(S.calls.resumed, 0);
});

test('cancelRecovery detaches the foreground watcher too', () => {
    const { r, S } = rig();
    S.visible = false;
    r.onUnexpectedPause();
    assert.equal(S.calls.watchArmed, 1);
    r.cancelRecovery();
    assert.equal(S.calls.watchArmed, 0);
    S.watchCb(true);                 // late visibility flip after a cancel
    assert.equal(S.calls.resumed, 0, 'a cancelled recovery never plays');
});
