// cacheLookup.test.mjs — pure miss-message and failsafe decision logic.
//
// These functions take the raw block array from audioCache.blocksForEntry()
// and decide, with no IndexedDB/DOM, (a) what R3 error to show and (b) which
// model-voice options to list in the failsafe selector.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    coversSpan, coveringBlocks, distinctModelVoices, modelVoiceLabel,
    missMessage, failsafeOptions,
} from './cacheLookup.js';

function block(start, len, model, voice) {
    return { library_id: 'e', start, len, model, voice, audio: 'blob' };
}

test('coversSpan: overlap, containment, and disjoint spans', () => {
    assert.equal(coversSpan(block(0, 10), 0, 10), true);   // identical
    assert.equal(coversSpan(block(0, 10), 2, 4), true);    // contains
    assert.equal(coversSpan(block(2, 4), 0, 10), true);    // contained
    assert.equal(coversSpan(block(0, 5), 3, 5), true);     // overlap right
    assert.equal(coversSpan(block(3, 5), 0, 5), true);     // overlap left
    assert.equal(coversSpan(block(0, 5), 5, 5), false);    // adjacent, no overlap
    assert.equal(coversSpan(block(10, 5), 0, 10), false);  // disjoint
});

test('missMessage: no covering block -> not downloaded', () => {
    assert.equal(
        missMessage([block(0, 10, 'piper', 'a'), block(10, 5, 'piper', 'a')], 20, 5),
        'The chunk was not downloaded');
});

test('missMessage: covering block under another voice lists each set once', () => {
    const blocks = [
        block(0, 10, 'piper', 'a'),
        block(0, 10, 'piper', 'a'),      // duplicate
        block(0, 10, 'supertonic-3', ''), // empty voice
    ];
    assert.equal(missMessage(blocks, 0, 10),
        'The chunk is downloaded under different voices:\npiper-a\nsupertonic-3');
});

test('missMessage: empty voice renders as the model name', () => {
    assert.equal(missMessage([block(0, 10, 'piper', '')], 0, 10),
        'The chunk is downloaded under different voices:\npiper');
});

test('modelVoiceLabel renders empty voice as the bare model', () => {
    assert.equal(modelVoiceLabel({ model: 'piper', voice: 'a' }), 'piper-a');
    assert.equal(modelVoiceLabel({ model: 'piper', voice: '' }), 'piper');
    assert.equal(modelVoiceLabel({ model: 'piper' }), 'piper');
});

test('failsafeOptions: distinct model-voice sets covering the span, sorted', () => {
    const blocks = [
        block(0, 10, 'zonos3-mini', 'z'),
        block(0, 10, 'piper', 'a'),
        block(0, 10, 'piper', 'a'),
        block(5, 20, 'kitten-tts-2-mini', 'k'), // overlaps the current span
        block(30, 10, 'piper', 'a'),             // disjoint — excluded
    ];
    assert.deepEqual(failsafeOptions(blocks, 0, 10), [
        { model: 'kitten-tts-2-mini', voice: 'k' },
        { model: 'piper', voice: 'a' },
        { model: 'zonos3-mini', voice: 'z' },
    ]);
});
