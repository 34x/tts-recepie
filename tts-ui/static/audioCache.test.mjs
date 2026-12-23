// audioCache.test.mjs — audio block store (IndexedDB) invariants.
//
// The real module gates every call on `typeof indexedDB !== 'undefined'`,
// which is false in Node, so calls REJECT rather than resolving to a neutral
// null/0 (a silent null would be indistinguishable from "no cached audio" and
// would hide a broken cache). That contract is asserted here. Browser-side
// storage behaviour (compound-key save/get, prefix + index cursor queries,
// delete-by-library) is exercised via the in-memory shim below.

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Node lacks IDBKeyRange; provide a minimal stand-in matching what the real
// one exposes (bound/only) and the shape audioCache.js passes to openCursor.
if (typeof globalThis.IDBKeyRange !== 'object') {
    globalThis.IDBKeyRange = {
        bound: (lower, upper, lowerOpen, upperOpen) =>
            ({ lower, upper, lowerOpen: !!lowerOpen, upperOpen: !!upperOpen }),
        only: (v) => ({ lower: v, upper: v, lowerOpen: false, upperOpen: false }),
    };
}

// ── In-memory IDB shim (only the surface audioCache.js uses) ────────────────
function keyCmp(a, b) {
    if (Array.isArray(a) && Array.isArray(b)) {
        const n = Math.min(a.length, b.length);
        for (let i = 0; i < n; i++) {
            const c = keyCmp(a[i], b[i]);
            if (c !== 0) return c;
        }
        return a.length - b.length;
    }
    if (Array.isArray(a)) return 1;   // arrays sort after strings/numbers
    if (Array.isArray(b)) return -1;
    const ta = typeof a, tb = typeof b;
    if (ta === 'number' && tb === 'number') return a - b;
    if (ta === 'number') return -1;   // numbers sort before strings
    if (tb === 'number') return 1;
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function inRange(key, range) {
    if (!range) return true;
    const lo = keyCmp(key, range.lower);
    const hi = keyCmp(key, range.upper);
    const above = range.lowerOpen ? lo > 0 : lo >= 0;
    const below = range.upperOpen ? hi < 0 : hi <= 0;
    return above && below;
}

function makeFakeIDB() {
    const stores = new Map();     // name -> Map(jsonKey -> record)
    const keyPaths = new Map();   // name -> keyPath array

    const keyOf = (name, rec) => (keyPaths.get(name) || ['id']).map((f) => rec[f]);
    const jsonKey = (name, rec) => JSON.stringify(keyOf(name, rec));
    const micro = (fn) => Promise.resolve().then(() => Promise.resolve().then(fn));

    function request(value) {
        return { result: value, onsuccess: null, onerror: null };
    }

    const fakeDB = {
        objectStoreNames: { contains: (n) => stores.has(n) },
        createObjectStore(name, opts) {
            stores.set(name, new Map());
            keyPaths.set(name, opts.keyPath);
            return store(name);
        },
        deleteObjectStore(name) {
            stores.delete(name);
            keyPaths.delete(name);
        },
        transaction(name) {
            const tx = {
                objectStore: () => store(name),
                oncomplete: null, onerror: null, onabort: null, error: null,
            };
            // A macrotask: every request/cursor microtask chain has drained.
            setTimeout(() => tx.oncomplete?.(), 0);
            return tx;
        },
    };

    function store(name) {
        const map = stores.get(name);
        return {
            createIndex() {},
            put(rec) {
                map.set(jsonKey(name, rec), rec);
                const r = request(keyOf(name, rec));
                micro(() => r.onsuccess?.({ target: r, result: r.result }));
                return r;
            },
            get(key) {
                const val = map.get(JSON.stringify(key));
                const r = request(val);
                micro(() => r.onsuccess?.({ target: r, result: val }));
                return r;
            },
            clear() {
                map.clear();
                const r = request(undefined);
                micro(() => r.onsuccess?.({ target: r, result: undefined }));
                return r;
            },
            count() {
                const r = request(map.size);
                micro(() => r.onsuccess?.({ target: r, result: map.size }));
                return r;
            },
            index() { return index(name); },
            openCursor(range) { return cursor(name, null, range); },
        };
    }

    function index(name) {
        return { openCursor(range) { return cursor(name, 'library_id', range); } };
    }

    function cursor(name, indexField, range) {
        const map = stores.get(name);
        const filtered = [...map.values()]
            .filter((rec) => inRange(indexField ? rec[indexField] : keyOf(name, rec), range))
            .sort((a, b) => keyCmp(
                indexField ? a[indexField] : keyOf(name, a),
                indexField ? b[indexField] : keyOf(name, b)));
        let i = 0;
        const req = { onsuccess: null };
        function step() {
            const rec = i < filtered.length ? filtered[i] : null;
            if (!rec) { req.onsuccess?.({ target: { result: null }, result: null }); return; }
            const cur = {
                value: rec,
                delete() { map.delete(jsonKey(name, rec)); },
                continue() { i++; micro(step); },
            };
            req.onsuccess?.({ target: { result: cur }, result: cur });
        }
        micro(step);
        return req;
    }

    return {
        open(_name, _version) {
            const req = { result: fakeDB, onupgradeneeded: null, onsuccess: null, onerror: null };
            micro(() => { req.onupgradeneeded?.(); req.onsuccess?.(); });
            return req;
        },
    };
}

const KEY = ['library_id', 'start', 'len', 'model', 'voice'];
function block(library_id, start, len, model, voice) {
    return { library_id, start, len, model, voice, audio: new Blob(['fake']) };
}

// ── Test 1: import is safe, storage calls REJECT without indexedDB ──────────
test('module guards: import is safe, storage calls reject without indexedDB', async () => {
    const c = await import('./audioCache.js');
    await assert.rejects(() => c.getBlock('e', 0, 5, 'm', 'v'), /IndexedDB unavailable/);
    await assert.rejects(() => c.blocksForEntry('e'), /IndexedDB unavailable/);
    await assert.rejects(() => c.removeByLibrary('e'), /IndexedDB unavailable/);
    await assert.rejects(() => c.clear(), /IndexedDB unavailable/);
    await assert.rejects(() => c.count(), /IndexedDB unavailable/);
});

// ── Test 2: save/getBlock round-trip on the compound key ────────────────────
test('save/getBlock round-trip against an in-memory IDB shim', async () => {
    globalThis.indexedDB = makeFakeIDB();
    const cache = await import('./audioCache.js');
    await cache.clear();

    await cache.save(block('lib-1', 0, 10, 'piper', 'voice-a'));
    const rec = await cache.getBlock('lib-1', 0, 10, 'piper', 'voice-a');
    assert.ok(rec);
    assert.equal(rec.library_id, 'lib-1');
    assert.equal(rec.start, 0);
    assert.equal(rec.len, 10);
    assert.ok(rec.audio instanceof Blob);

    // A different voice at the same span is a different block (a miss).
    assert.equal(await cache.getBlock('lib-1', 0, 10, 'piper', 'voice-b'), null);
    // A different span is a miss.
    assert.equal(await cache.getBlock('lib-1', 10, 5, 'piper', 'voice-a'), null);
});

// ── Test 3: blocksForEntry returns all blocks for one library ───────────────
test('blocksForEntry returns every block for one library id', async () => {
    const cache = await import('./audioCache.js');
    await cache.clear();

    await cache.save(block('lib-1', 0, 10, 'piper', 'a'));
    await cache.save(block('lib-1', 10, 5, 'piper', 'a'));
    await cache.save(block('lib-2', 0, 10, 'piper', 'a'));

    const got = await cache.blocksForEntry('lib-1');
    assert.equal(got.length, 2);
    assert.deepEqual(got.map(r => r.start).sort(), [0, 10]);
});

// ── Test 4: removeByLibrary deletes exactly the tagged blocks ───────────────
test('removeByLibrary evicts only the target library\'s blocks', async () => {
    const cache = await import('./audioCache.js');
    await cache.clear();

    await cache.save(block('lib-A', 0, 10, 'piper', 'a'));
    await cache.save(block('lib-A', 10, 5, 'piper', 'a'));
    await cache.save(block('lib-B', 0, 10, 'piper', 'a'));

    const removed = await cache.removeByLibrary('lib-A');
    assert.equal(removed, 2);
    assert.equal(await cache.getBlock('lib-A', 0, 10, 'piper', 'a'), null);
    assert.equal(await cache.getBlock('lib-A', 10, 5, 'piper', 'a'), null);
    assert.ok(await cache.getBlock('lib-B', 0, 10, 'piper', 'a'));
});

// ── Test 5: clear() empties the store ───────────────────────────────────────
test('clear() empties the store', async () => {
    const cache = await import('./audioCache.js');
    await cache.clear();

    await cache.save(block('lib-1', 0, 10, 'piper', 'a'));
    assert.equal(await cache.count(), 1);
    await cache.clear();
    assert.equal(await cache.count(), 0);
    assert.equal(await cache.getBlock('lib-1', 0, 10, 'piper', 'a'), null);
});

// ── Test 6: storage transparency — totalBytes over the whole store ─────────
test('totalBytes sums every block payload; clear frees it all', async () => {
    globalThis.indexedDB = makeFakeIDB();
    const cache = await import('./audioCache.js');
    await cache.clear();

    // No blocks → 0 bytes, not a rejection (an empty store is a valid state).
    assert.equal(await cache.totalBytes(), 0);

    const b1 = block('lib-1', 0, 10, 'piper', 'a');
    const b2 = block('lib-1', 10, 5, 'piper', 'a');
    const b3 = block('lib-2', 0, 10, 'supertonic-3', '');
    b1.audio = new Blob(['x'.repeat(1000)]);
    b2.audio = new Blob(['y'.repeat(250)]);
    b3.audio = new Blob(['z'.repeat(75)]);
    await cache.save(b1);
    await cache.save(b2);
    await cache.save(b3);

    // Sums ACROSS library entries (a store-wide total, not per-entry).
    assert.equal(await cache.totalBytes(), 1325);

    await cache.clear();
    assert.equal(await cache.totalBytes(), 0, 'the settings Clear really frees');
});

test('totalBytes rejects where indexedDB is absent (module guard contract)', async () => {
    // Self-contained: earlier tests install the shim on globalThis — remove
    // it for this test, restore afterwards, so order can never matter.
    const had = globalThis.indexedDB;
    delete globalThis.indexedDB;
    try {
        const c = await import('./audioCache.js');
        await assert.rejects(() => c.totalBytes(), /IndexedDB unavailable/);
    } finally {
        globalThis.indexedDB = had;
    }
});
