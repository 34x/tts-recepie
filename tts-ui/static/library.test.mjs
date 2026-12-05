// library.test.mjs — library record shape, dedupe, eviction, resume marker.
//
// The record is {id, text, lastUsedAt, lastChunk, variants}. `id` is a 64-bit
// FNV-1a (hex) of the normalized text — content-derived, so re-saving the same
// text refreshes the entry (and preserves lastChunk) without a second copy.
// There is no `chars` field: display length and the eviction cap both count
// `text.length` (UTF-16 code units, the unit localStorage meters).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fnv1a_64, normalize, createLibrary, LIBRARY_CAP_UNITS, MAX_VARIANTS } from './library.js';

function memStore(initial = null) {
    let raw = initial;
    return {
        read: () => raw,
        write: (t) => { raw = t; return true; },
        dump: () => raw,
    };
}

// Controllable clock for deterministic recency ordering.
function clock(start = 1000) {
    let t = start;
    return () => t++;
}

const VARIANT_A = {
    backend: 'piper', model: 'piper', voice: 'amy', instruct: '',
    chunk: { target: 200, hard: 1000 },
};
const VARIANT_B = {
    backend: 'kitten', model: 'mini', voice: 'bella', instruct: 'calm',
    chunk: { target: 180, hard: 900 },
};

// ── Identity ────────────────────────────────────────────────────────────────

test('fnv1a_64 is deterministic, hex-encoded, and distinct per input', () => {
    assert.equal(fnv1a_64('hello'), fnv1a_64('hello'));
    assert.notEqual(fnv1a_64('hello'), fnv1a_64('hellp'));
    assert.match(fnv1a_64('日本語🎉'), /^[0-9a-f]{16}$/);
});

test('idFor is content-derived from the normalized text', () => {
    const lib = createLibrary(memStore());
    assert.equal(lib.idFor('Hello   world'), lib.idFor('Hello world'));
    assert.equal(lib.idFor('  a  '), lib.idFor('a'));
    assert.match(lib.idFor('text'), /^[0-9a-f]{16}$/);
});

test('normalize trims and collapses whitespace', () => {
    assert.equal(normalize('  a\n\n  b  '), 'a b');
});

test('normalization is case-sensitive: differently-cased text is distinct', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('Hello');
    lib.save('hello');
    assert.equal(lib.list().length, 2);
});

// ── Record shape ────────────────────────────────────────────────────────────

test('save stores text + lastUsedAt + lastChunk, and no chars field', () => {
    const lib = createLibrary(memStore(), { now: () => 1234 });
    lib.save('Hello world');
    const e = lib.list()[0];
    assert.equal(e.id, fnv1a_64(normalize('Hello world')));
    assert.equal(e.text, 'Hello world');
    assert.equal(e.lastUsedAt, 1234);
    assert.equal(e.lastChunk, 0);
    assert.ok(!('chars' in e));
});

// ── Save, dedupe, recency ───────────────────────────────────────────────────

test('save dedupes by normalized content', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('hello world');
    lib.save('hello world');            // exact duplicate
    lib.save('  hello   world  ');      // whitespace-only difference
    assert.equal(lib.list().length, 1);
});

test('re-saving refreshes recency without duplicating', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('first');
    lib.save('second');
    assert.equal(lib.list()[0].text, 'second');
    lib.save('first');
    assert.equal(lib.list().length, 2);
    assert.equal(lib.list()[0].text, 'first');
});

test('save ignores empty / whitespace-only text', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('   ');
    lib.save('');
    assert.equal(lib.list().length, 0);
});

test('list is most-recent-first', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('a');
    lib.save('b');
    lib.save('c');
    assert.deepEqual(lib.list().map(e => e.text), ['c', 'b', 'a']);
});

// ── Removal ─────────────────────────────────────────────────────────────────

test('remove deletes by id', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('a');
    lib.save('b');
    lib.remove(lib.list().find(e => e.text === 'a').id);
    assert.deepEqual(lib.list().map(e => e.text), ['b']);
});

test('clear drops everything', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('a');
    lib.clear();
    assert.equal(lib.list().length, 0);
});

// ── Persistence & cap ───────────────────────────────────────────────────────

test('entries survive a reload through the same store', () => {
    const store = memStore();
    createLibrary(store, { now: clock() }).save('persisted');
    assert.equal(createLibrary(store, { now: clock() }).list()[0].text, 'persisted');
});

test('eviction cap counts text.length (UTF-16 units), not a separate chars field', () => {
    let t = 1;
    const lib = createLibrary(memStore(), { now: () => t++, cap: 6 });
    lib.save('aaaa');            // 4 units
    lib.save('bbbb');            // 4 units — only the newest fits under the cap
    assert.equal(lib.list().length, 1);
    assert.equal(lib.list()[0].text, 'bbbb'); // newest kept
});

test('oldest entries are evicted once the cap is exceeded', () => {
    const store = memStore();
    const lib = createLibrary(store, { now: clock(), cap: 24 });
    lib.save('a'.repeat(10)); // 10 units
    lib.save('b'.repeat(10)); // 20 total
    lib.save('c'.repeat(10)); // 30 → over cap, oldest ('a') evicted
    assert.deepEqual(lib.list().map(e => e.text[0]), ['c', 'b']);
});

test('newest entry is kept even when it alone exceeds the cap', () => {
    const lib = createLibrary(memStore(), { now: clock(), cap: 5 });
    lib.save('x'.repeat(100));
    assert.equal(lib.list().length, 1, 'a save must never be silently lost');
});

test('default cap is a positive named constant', () => {
    assert.ok(LIBRARY_CAP_UNITS > 0);
});

// ── Resume marker ───────────────────────────────────────────────────────────

test('re-saving preserves lastChunk', () => {
    const lib = createLibrary(memStore(), { now: () => 1 });
    lib.save('Hello world');
    lib.setLastChunk(lib.idFor('Hello world'), 3);
    lib.save('Hello world');
    assert.equal(lib.list().length, 1);
    assert.equal(lib.list()[0].lastChunk, 3);
});

test('setLastChunk records the index without reordering', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('a');
    lib.save('b');
    lib.setLastChunk(lib.idFor('b'), 3);
    assert.equal(lib.get(lib.idFor('b')).lastChunk, 3);
    assert.deepEqual(lib.list().map(e => e.text), ['b', 'a']);
});

test('setLastChunk ignores unknown ids and clamps negatives', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('hello');
    lib.setLastChunk('nope', 4); // unknown — no-op, no throw
    assert.equal(lib.list().length, 1);
    lib.setLastChunk(lib.idFor('hello'), -3);
    assert.equal(lib.get(lib.idFor('hello')).lastChunk, 0);
});

test('lastChunk survives a reload through the same store', () => {
    const store = memStore();
    const lib = createLibrary(store, { now: clock() });
    lib.save('persisted');
    lib.setLastChunk(lib.idFor('persisted'), 9);
    const reopened = createLibrary(store, { now: clock() });
    assert.equal(reopened.get(reopened.idFor('persisted')).lastChunk, 9);
});

// ── Parameter variants ──────────────────────────────────────────────────────

test('save records the generating parameter set', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('multi', VARIANT_A);
    const e = lib.get(lib.idFor('multi'));
    assert.equal(e.variants.length, 1);
    assert.equal(e.variants[0].voice, 'amy');
    assert.equal(e.variants[0].chunk.target, 200);
});

test('a second parameter set is added, newest first, both kept', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('multi', VARIANT_A);
    lib.save('multi', VARIANT_B);       // re-speaking the same text
    const e = lib.get(lib.idFor('multi'));
    assert.deepEqual(e.variants.map(v => v.voice), ['bella', 'amy']);
});

test('re-saving the same set moves it to the front without duplicating', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    const a = { ...VARIANT_A, backend: 'piper', model: '' };
    const b = { ...VARIANT_A, model: '', voice: 'bob' };
    lib.save('multi', a);
    lib.save('multi', b);
    lib.save('multi', a);
    assert.deepEqual(lib.get(lib.idFor('multi')).variants.map(v => v.voice), ['amy', 'bob']);
});

test('a plain save (no variant) preserves all remembered sets', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    lib.save('multi', VARIANT_A);
    lib.save('multi');                  // e.g. re-save without params
    assert.equal(lib.get(lib.idFor('multi')).variants.length, 1);
});

test('variants are capped, newest kept', () => {
    const lib = createLibrary(memStore(), { now: clock() });
    for (let i = 0; i < 12; i++) {
        lib.save('multi', { ...VARIANT_A, model: 'm', voice: 'v' + i });
    }
    const e = lib.get(lib.idFor('multi'));
    assert.equal(e.variants.length, MAX_VARIANTS);
    assert.equal(e.variants[0].voice, 'v11');
});

test('an entry with no variants field reads as an empty list', () => {
    const store = memStore(JSON.stringify(
        [{ id: 'x', text: 'old', lastUsedAt: 1, lastChunk: 2 }]));
    const lib = createLibrary(store, { now: clock() });
    assert.deepEqual(lib.get('x').variants, []);
});

// ── Failure handling ────────────────────────────────────────────────────────

test('write failure throws rather than corrupting state', () => {
    const lib = createLibrary({ read: () => null, write: () => false }, { now: clock() });
    assert.throws(() => lib.save('boom'), /storage write failed/);
});

test('corrupt stored JSON degrades to an empty list', () => {
    const lib = createLibrary(memStore('{not json'), { now: clock() });
    assert.deepEqual(lib.list(), []);
});

test('unavailable storage (null read) yields an empty list', () => {
    const lib = createLibrary(memStore(null), { now: clock() });
    assert.deepEqual(lib.list(), []);
});
