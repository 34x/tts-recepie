// library.test.mjs — library record shape: content-derived id + cap accounting.
//
// The id switched from a 32-bit djb2 to a 64-bit FNV-1a (hex), and `chars` was
// dropped in favour of `text.length` (the same unit the cap counts). These are
// the invariants that keep dedupe/refresh and the eviction cap correct.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fnv1a_64, normalize, createLibrary } from './library.js';

function memStore() {
    let raw = null;
    return {
        read: () => raw,
        write: (t) => { raw = t; return true; },
    };
}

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

test('re-saving refreshes the entry and preserves lastChunk', () => {
    const lib = createLibrary(memStore(), { now: () => 1 });
    lib.save('Hello world');
    lib.setLastChunk(lib.idFor('Hello world'), 3);
    lib.save('Hello world');
    assert.equal(lib.list().length, 1);
    assert.equal(lib.list()[0].lastChunk, 3);
});

test('eviction cap counts text.length (UTF-16 units), not a separate chars field', () => {
    let t = 1;
    const lib = createLibrary(memStore(), { now: () => t++, cap: 6 });
    lib.save('aaaa');            // 4 units
    lib.save('bbbb');            // 4 units — only the newest fits under the cap
    assert.equal(lib.list().length, 1);
    assert.equal(lib.list()[0].text, 'bbbb'); // newest kept
});
