// playback-skip.test.mjs — hole-skipping helper.
//
// A document with an errored/missing chunk must not stop the listener when a
// later chunk is already downloaded. nextPlayableIndex is the pure decision
// point; _onChunkEnded and sendPart both consume it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextPlayableIndex } from './playback.js';

function chunk(audio) { return { audio }; }

test('returns the first index with audio at or after from', () => {
    const chunks = [chunk(null), chunk(null), chunk({ url: 'x' }), chunk(null)];
    assert.equal(nextPlayableIndex(chunks, 0), 2);
    assert.equal(nextPlayableIndex(chunks, 2), 2);
    assert.equal(nextPlayableIndex(chunks, 3), -1);
});

test('skips over a run of holes', () => {
    const chunks = [chunk(null), chunk(null), chunk(null), chunk({ url: 'y' })];
    assert.equal(nextPlayableIndex(chunks, 0), 3);
});

test('returns -1 when nothing after from has audio', () => {
    const chunks = [chunk({ url: 'a' }), chunk(null), chunk(null)];
    assert.equal(nextPlayableIndex(chunks, 1), -1);
});

test('from at or beyond the end returns -1', () => {
    const chunks = [chunk({ url: 'a' })];
    assert.equal(nextPlayableIndex(chunks, 1), -1);
    assert.equal(nextPlayableIndex([], 0), -1);
});
