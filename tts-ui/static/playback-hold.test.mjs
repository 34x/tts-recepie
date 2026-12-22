// playback-hold.test.mjs — playback.js ⇄ keepAlive.js integration.
//
// The REQ-4c invariant under test: a hold is ALWAYS exited before any path
// replaces/clears/revokes the element source, and the two protected URLs —
// the held chunk's blob (still replayable from state.chunks) and the silent
// loop's blob (page-lifetime) — are never revoked while the hold is live.
//
// Drives the REAL playback.js against a fake player element and the REAL
// state reducer, with the keep-alive gate forced on (shouldKeepAlive: () => true).

import { test, before, after } from 'node:test';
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
        this.currentTime = 0;
        this.duration = NaN;
        this.pauseCalls = 0;
        this.removeAttributeCalls = [];
    }
    addEventListener(t, f) { (this._l[t] ||= []).push(f); }
    removeEventListener(t, f) { this._l[t] = (this._l[t] || []).filter((x) => x !== f); }
    emit(t) { for (const f of [...(this._l[t] || [])]) f({}); }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.pauseCalls++; this.paused = true; }
    removeAttribute(a) { this.removeAttributeCalls.push(a); if (a === 'src') this.src = ''; }
    load() {}
}

// Track revokeObjectURL calls without actually revoking anything. Patched
// via before/after hooks — a top-level restore would run before any test,
// leaving `revoked` forever empty and every invariant assertion vacuous.
const revoked = [];
const origRevoke = URL.revokeObjectURL;
before(() => { URL.revokeObjectURL = (u) => revoked.push(u); });
after(() => { URL.revokeObjectURL = origRevoke; });

function boot(gateOn = true) {
    dispatch({ type: 'RESET' });
    const player = new FakePlayer();
    playback.init(player, {
        shouldKeepAlive: () => gateOn,
        hardPauseMs: 0,   // no background timer noise in tests
    });
    // A live chunked session with chunks 0 and 1 downloaded.
    playback.beginChunked(0);
    dispatch({ type: 'METADATA', chunks: ['alpha beta', 'gamma delta', 'epsilon'], charCounts: null });
    dispatch({ type: 'AUDIO_PART', chunkIdx: 0, bytes: new Uint8Array(4), url: 'blob:c0', genTime: null, pin: '' });
    dispatch({ type: 'AUDIO_PART', chunkIdx: 1, bytes: new Uint8Array(4), url: 'blob:c1', genTime: null, pin: '' });
    playback.playAt(0);            // sets fake.src = 'blob:c0', starts "playing"
    player.currentTime = 7;        // mid-chunk breakpoint
    player.duration = 30;
    revoked.length = 0;
    return player;
}

test('pause() with the gate on enters the hold — element never natively paused', () => {
    const player = boot();
    playback.pause();
    assert.equal(playback.isHolding(), true);
    assert.equal(player.src.startsWith('blob:'), true);
    assert.notEqual(player.src, 'blob:c0', 'src swapped to the silent loop');
    assert.equal(player.paused, false, 'the whole point: no native pause, decoder stays');
    assert.equal(getState().isPaused, true, 'UI masks as paused');
    assert.deepEqual(revoked, []);
});

test('resume() restores the chunk source and the breakpoint', () => {
    const player = boot();
    playback.pause();
    playback.resume();
    assert.equal(playback.isHolding(), false);
    assert.equal(player.src, 'blob:c0');
    assert.equal(player.currentTime, 7);
    assert.equal(getState().isPaused, false);
});

test('REQ-4c: seek during hold (downloaded target) exits the hold, held URL survives', () => {
    const player = boot();
    playback.pause();
    playback.playAt(1);
    assert.equal(playback.isHolding(), false);
    assert.equal(player.src, 'blob:c1');
    assert.ok(!revoked.includes('blob:c0'), 'the held chunk stays replayable from state.chunks');
});

test('REQ-4c: seek during hold (undownloaded target) halts the loop, nothing revoked', () => {
    const player = boot();
    playback.pause();
    playback.rearmChunked(2);      // chunk 2 has no audio → _haltAudio path
    assert.equal(playback.isHolding(), false);
    assert.ok(player.removeAttributeCalls.includes('src'));
    assert.ok(!revoked.includes('blob:c0'));
    assert.ok(!revoked.some((u) => u.startsWith('blob:') && u !== 'blob:c0' && u !== 'blob:c1'),
        'the silent URL is never revoked (REQ-4b)');
});

test('REQ-4b: stopAll during hold revokes nothing (silent URL is page-lifetime)', () => {
    const player = boot();
    playback.pause();
    playback.stopAll();
    assert.equal(playback.isHolding(), false);
    assert.equal(player.removeAttributeCalls.includes('src'), true);
    assert.deepEqual(revoked, [], 'player.src was the silent loop — exempted from revoke');
});

test('REQ-4c: beginChunked (new session) exits the hold before the revoke loop', () => {
    const player = boot();
    playback.pause();
    playback.beginChunked(0);      // session restart: teardown revokes chunk URLs
    assert.equal(playback.isHolding(), false, 'no hold may reference a revoked URL');
    assert.ok(revoked.includes('blob:c0') && revoked.includes('blob:c1'),
        'session teardown revokes the chunk URLs — after the exit, by design');
});

test('gate off (toggle OFF / non-iOS): pause() is the plain native pause', () => {
    const player = boot(false);
    playback.pause();
    assert.equal(playback.isHolding(), false);
    assert.equal(player.src, 'blob:c0', 'src untouched');
    assert.equal(player.paused, true);
    assert.equal(getState().isPaused, true);
});


test('auto-advance survives a pause/▶ cycle (device regression: chunk end did not switch)', () => {
    const player = boot();
    playback.pause();                   // enter the hold
    playback.resume();                  // back on chunk 0 at the breakpoint
    assert.equal(typeof player.onended, 'function',
        "the chunk's end handler must survive the hold cycle");
    player.onended();                   // chunk 0 reaches its end
    assert.equal(player.src, 'blob:c1', 'advance to the next chunk');
    assert.equal(getState().playIdx, 1);
});
