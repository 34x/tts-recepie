// mediaSession.test.mjs — lockscreen timeline math + MediaSession wiring.
//
// REQ-2/REQ-3: the lockscreen timeline is character-estimated seconds
// (SPEECH_RATE chars/sec), the same convention as the in-app "~N s" row
// estimates — there is no time model anywhere else in the app. Pure helpers
// are DOM-free; the wiring is exercised against a stub mediaSession and a
// fake player element (the repo has no browser harness).
//
// Expected values are worked examples against SPEECH_RATE = 15, not
// recomputations of the implementation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timelineOf, chunkAt, seekTargetIn, metadataFor, seekTarget, initMediaSession } from './mediaSession.js';
import { SPEECH_RATE, dispatch } from './state.js';

assert.equal(SPEECH_RATE, 15, 'worked examples assume 15 chars/sec');

// chars: [30, 30, 30] → 90 chars → 6 s estimated total.
const CH = [30, 30, 30].map((n) => ({ chars: n }));

test('timelineOf: total is chars / SPEECH_RATE', () => {
    assert.deepEqual(timelineOf(CH, -1, 0, 0), { pos: 0, total: 6 });
    assert.deepEqual(timelineOf([], 0, 0, 0), { pos: 0, total: 0 });
});

test('timelineOf: position at a chunk boundary', () => {
    // 30 chars before chunk 1 → 2 s.
    assert.deepEqual(timelineOf(CH, 1, 0, 10), { pos: 2, total: 6 });
});

test('timelineOf: intra-chunk progress scales chars by t/dur', () => {
    // half of chunk 1's 10 s → 15 chars → pos (30+15)/15 = 3 s.
    assert.deepEqual(timelineOf(CH, 1, 5, 10), { pos: 3, total: 6 });
});

test('timelineOf: clamps intra progress to the chunk chars', () => {
    assert.deepEqual(timelineOf(CH, 1, 20, 10), { pos: 4, total: 6 });
});

test('timelineOf: unknown duration shows the boundary, not a guess', () => {
    assert.deepEqual(timelineOf(CH, 1, 5, NaN), { pos: 2, total: 6 });
});

test('chunkAt: maps estimated seconds back to (idx, frac)', () => {
    assert.deepEqual(chunkAt(CH, 0), { idx: 0, frac: 0 });
    // exactly 30 chars → next chunk, frac 0
    assert.deepEqual(chunkAt(CH, 2), { idx: 1, frac: 0 });
    assert.deepEqual(chunkAt(CH, 3), { idx: 1, frac: 0.5 });
    // beyond the end clamps to the last chunk
    assert.deepEqual(chunkAt(CH, 100), { idx: 2, frac: 1 });
    assert.deepEqual(chunkAt(CH, -5), { idx: 0, frac: 0 });
    assert.equal(chunkAt([], 1), null);
});

test('seekTargetIn: prefers a measured duration, falls back to the estimate', () => {
    const measured = new Map([[1, 20]]);
    // 3 s → char 45 → chunk 1 at frac 0.5. Measured: 0.5·20 = 10 s offset.
    assert.deepEqual(seekTargetIn(CH, 3, measured), { idx: 1, offsetSec: 10 });
    // No measurement → 0.5 · (30/15) = 1 s estimated offset.
    assert.deepEqual(seekTargetIn(CH, 3, new Map()), { idx: 1, offsetSec: 1 });
    assert.equal(seekTargetIn([], 3, new Map()), null);
});

test('metadataFor: chunk text → title, artist, album; null outside play mode', () => {
    const s = {
        mode: 'play', playIdx: 1, totalChunks: 2,
        chunks: [
            { text: 'Hello world.', chars: 12 },
            { text: 'Second **chunk** of text', chars: 22 },
        ],
    };
    const m = metadataFor(s, () => ({ model: 'piper', voice: 'en' }));
    assert.equal(m.title, 'Second chunk of text', 'markdown stripped via navTitle');
    assert.equal(m.artist, 'Chunk 2 / 2');
    assert.equal(m.album, 'piper · en');
    assert.ok(Array.isArray(m.artwork) && m.artwork.length >= 1);

    const auto = metadataFor(s, () => ({ model: 'piper', voice: '' }));
    assert.equal(auto.album, 'piper · auto');

    assert.equal(metadataFor({ ...s, mode: 'input' }, null), null);
    assert.equal(metadataFor({ ...s, playIdx: -1 }, null), null);
});

// ── Wiring seam: stub mediaSession + fake player element ─────────────────

class FakeMeta { constructor(m) { Object.assign(this, m); } }

class FakePlayer {
    constructor() { this._l = {}; this.currentTime = 0; this.duration = NaN; }
    addEventListener(t, f) { (this._l[t] ||= []).push(f); }
    removeEventListener(t, f) { this._l[t] = (this._l[t] || []).filter((x) => x !== f); }
    emit(t) { for (const f of [...(this._l[t] || [])]) f({}); }
}

function stubMs() {
    const s = {
        actions: {}, metadata: null, playbackState: 'none', posCalls: 0,
        setActionHandler(action, fn) { if (fn) s.actions[action] = fn; else delete s.actions[action]; },
        setPositionState() { s.posCalls++; },
    };
    return s;
}

function startSession() {
    dispatch({ type: 'START_STREAM', transport: 'chunked', statusText: '', resumeAt: 0, pin: '' });
    dispatch({ type: 'METADATA', chunks: ['Hello world.', 'Second chunk here.'], charCounts: null });
    dispatch({ type: 'AUDIO_PART', chunkIdx: 0, bytes: new Uint8Array(4), url: 'blob:a', genTime: null, pin: '' });
}

test('initMediaSession: registers the full action surface, routes to handlers', () => {
    dispatch({ type: 'RESET' });
    const ms = stubMs();
    const calls = [];
    const stop = initMediaSession(new FakePlayer(), {
        onPlay: () => calls.push('play'),
        onPause: () => calls.push('pause'),
        onPrev: () => calls.push('prev'),
        onNext: () => calls.push('next'),
        onSeekTo: (sec) => calls.push(['seek', sec]),
    }, ms, { MediaMetadata: FakeMeta, throttleMs: 0 });
    try {
        assert.deepEqual(Object.keys(ms.actions).sort(),
            ['nexttrack', 'pause', 'play', 'previoustrack', 'seekto'],
            'seekbackward/seekforward stay unregistered (REQ-1: ⏮⏭ chunk navigation, not 15 s skips)');
        ms.actions.play();
        ms.actions.pause();
        ms.actions.previoustrack();
        ms.actions.nexttrack();
        ms.actions.seekto({ seekTime: 4.5 });
        assert.deepEqual(calls, ['play', 'pause', 'prev', 'next', ['seek', 4.5]]);
    } finally { stop(); }
});

test('initMediaSession: metadata + playbackState follow the session state', () => {
    dispatch({ type: 'RESET' });
    const ms = stubMs();
    const stop = initMediaSession(new FakePlayer(), {
        describeSession: () => ({ model: 'piper', voice: 'en' }),
    }, ms, { MediaMetadata: FakeMeta, throttleMs: 0 });
    try {
        startSession();
        assert.equal(ms.metadata.title, 'Hello world.');
        assert.equal(ms.metadata.artist, 'Chunk 1 / 2');
        assert.equal(ms.metadata.album, 'piper · en');
        assert.equal(ms.playbackState, 'playing');
        dispatch({ type: 'SET_PAUSED', paused: true });
        assert.equal(ms.playbackState, 'paused');
    } finally { stop(); }
});

test('initMediaSession: timeupdate drives position; holding freezes it; teardown detaches', () => {
    dispatch({ type: 'RESET' });
    const ms = stubMs();
    const player = new FakePlayer();
    let holding = false;
    const stop = initMediaSession(player, {
        describeSession: () => ({ model: 'piper', voice: 'en' }),
        isHolding: () => holding,
    }, ms, { MediaMetadata: FakeMeta, throttleMs: 0 });
    try {
        startSession();
        const base = ms.posCalls;
        player.currentTime = 5; player.duration = 10;
        player.emit('timeupdate');
        assert.equal(ms.posCalls, base + 1, 'timeupdate emits position (throttleMs 0)');

        holding = true;
        player.emit('timeupdate');
        assert.equal(ms.posCalls, base + 1, 'holding freezes position (triple-lock prep for W2)');
        holding = false;

        // loadedmetadata records the measured duration; the wired seekTarget uses it
        player.emit('loadedmetadata');
        // 0.4 s → char 6 of chunk 0 (12 chars) → frac 0.5 · measured 10 s
        assert.deepEqual(seekTarget(0.4), { idx: 0, offsetSec: 5 });
    } finally { stop(); }

    const after = ms.posCalls;
    player.emit('timeupdate');
    dispatch({ type: 'SET_PAUSED', paused: false });
    assert.equal(ms.posCalls, after, 'teardown: no state or element listener reacts');
});
