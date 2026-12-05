// variant-pick.test.mjs — replay the parameter set whose cached chunks exist.
//
// An entry can be generated with several parameter sets; the audio cache stores
// a block per (span, model, voice). This is the offline decision: live
// selection first, then remembered sets, probing the block store at the resume
// chunk's span.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkSizesFrom, pickCandidates, chooseVariant } from './variantPick.js';
import { chunkTextSpans } from './chunker.js';

const TEXT = 'One sentence here. Two sentence here. Three sentence here. Four sentence here.';
const DEFAULTS = { target: 20, hard: 100 };
const ENTRY_ID = 'deadbeef01234567';

function params(voice, chunk) {
    return { backend: 'piper', model: 'm', voice, instruct: '', ...(chunk ? { chunk } : {}) };
}

function blockKey(entry, p) {
    const sizes = chunkSizesFrom(p, DEFAULTS);
    const spans = chunkTextSpans(entry.text, sizes.target, sizes.hard);
    const idx = Math.min(Math.max(0, entry.lastChunk || 0), spans.length - 1);
    const span = spans[idx];
    return [entry.id, span.start, span.len, p.model || '', p.voice || ''].join('|');
}

function cacheWith(keys) {
    const set = new Set(keys);
    const calls = [];
    return {
        calls,
        getBlock: async (libraryId, start, len, model, voice) => {
            const k = [libraryId, start, len, model || '', voice || ''].join('|');
            calls.push(k);
            return set.has(k) ? { audio: 'blob' } : null;
        },
    };
}

test('chunkSizesFrom uses stored sizes, else the fallback', () => {
    assert.deepEqual(chunkSizesFrom({ chunk: { target: 180, hard: 900 } }, DEFAULTS), { target: 180, hard: 900 });
    assert.deepEqual(chunkSizesFrom({}, DEFAULTS), DEFAULTS);
    assert.deepEqual(chunkSizesFrom({ chunk: { target: 'x', hard: 1 } }, DEFAULTS), DEFAULTS);
});

test('the live UI selection wins when its chunks are cached', async () => {
    const entry = { id: ENTRY_ID, text: TEXT, lastChunk: 1, variants: [] };
    const ui = params('ui-voice');
    const cache = cacheWith([blockKey(entry, ui)]);
    const picked = await chooseVariant(entry, ui, { getBlock: cache.getBlock, defaults: DEFAULTS });
    assert.equal(picked.voice, 'ui-voice');
    assert.deepEqual(picked.chunk, DEFAULTS);
});

test('a remembered set is used when the live selection is not cached', async () => {
    const entry = { id: ENTRY_ID, text: TEXT, lastChunk: 1, variants: [params('a'), params('b', { target: 25, hard: 100 })] };
    const cache = cacheWith([blockKey(entry, params('b', { target: 25, hard: 100 }))]);
    const picked = await chooseVariant(entry, params('ui'), { getBlock: cache.getBlock, defaults: DEFAULTS });
    assert.equal(picked.voice, 'b');
    assert.deepEqual(picked.chunk, { target: 25, hard: 100 });
});

test('two different generated sets are both replayable', async () => {
    const entry = { id: ENTRY_ID, text: TEXT, lastChunk: 0, variants: [params('a'), params('b')] };
    for (const want of ['a', 'b']) {
        const cache = cacheWith([blockKey(entry, params(want))]);
        const picked = await chooseVariant(entry, params('ui'), { getBlock: cache.getBlock, defaults: DEFAULTS });
        assert.equal(picked.voice, want);
    }
});

test('nothing cached falls back to the newest remembered set', async () => {
    const entry = { id: ENTRY_ID, text: TEXT, lastChunk: 0, variants: [params('new'), params('old')] };
    const picked = await chooseVariant(entry, params('ui'), { getBlock: cacheWith([]).getBlock, defaults: DEFAULTS });
    assert.equal(picked.voice, 'new');
});

test('no variants and no cache -> null (caller keeps the UI params)', async () => {
    const entry = { id: ENTRY_ID, text: TEXT, lastChunk: 0, variants: [] };
    const picked = await chooseVariant(entry, params('ui'), { getBlock: cacheWith([]).getBlock, defaults: DEFAULTS });
    assert.equal(picked, null);
});

test('cache errors are skipped, not fatal', async () => {
    const entry = { id: ENTRY_ID, text: TEXT, lastChunk: 0, variants: [params('a'), params('b')] };
    const good = blockKey(entry, params('b'));
    const getBlock = async (libraryId, start, len, model, voice) => {
        const k = [libraryId, start, len, model || '', voice || ''].join('|');
        if (k !== good) throw new Error('IndexedDB unavailable');
        return { audio: 'blob' };
    };
    const picked = await chooseVariant(entry, params('ui'), { getBlock, defaults: DEFAULTS });
    assert.equal(picked.voice, 'b');
});

test('a duplicate between UI and variants is probed once', () => {
    const entry = { id: ENTRY_ID, text: TEXT, variants: [params('a'), params('b')] };
    const list = pickCandidates(params('a'), entry.variants, DEFAULTS);
    assert.deepEqual(list.map(v => v.voice), ['a', 'b']);
});
