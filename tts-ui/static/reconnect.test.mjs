// Unit tests for reconnect.js — pure logic only (decision matrix, pass-through
// URL, one-shot draft, marker stripping). The navigation itself and the real
// fetch wiring live in app.js and are covered by manual smoke tests: a failed
// top-level navigation replaces the whole document, so nothing meaningful can
// be automated in Node for that part.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    RECONNECT_PARAM, DRAFT_KEY, reconnectUrl,
    saveDraft, loadDraft, clearDraft,
    decideReconnect, stripRevalidate,
} from './reconnect.js';

// Minimal in-memory Storage stand-in (same pattern as settings.test.mjs).
function memStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
        _raw: map,
    };
}

// Fake fetch: resolves (any status counts — response = TLS fine) or rejects.
const fetchOk = () => Promise.resolve({ ok: true });
const fetchDead = () => Promise.reject(new Error('dead'));

test('reconnectUrl: carries the marker param the SW keys on', () => {
    assert.equal(reconnectUrl(123), '/?revalidate=123');
    assert.match(reconnectUrl(), new RegExp(`^/\\?${RECONNECT_PARAM}=\\d+$`));
});

test('draft: save/load round-trip', () => {
    const s = memStorage();
    saveDraft(s, 'hello world');
    assert.equal(loadDraft(s), 'hello world');
    assert.equal(s._raw.get(DRAFT_KEY), 'hello world');
});

test('draft: missing or broken storage degrades to empty (never throws)', () => {
    assert.equal(loadDraft(memStorage()), '');
    // Storage exists but every call throws (private mode / disabled store).
    const hostile = {
        getItem: () => { throw new Error('blocked'); },
        setItem: () => { throw new Error('blocked'); },
        removeItem: () => { throw new Error('blocked'); },
    };
    assert.equal(loadDraft(hostile), '');
    assert.equal(saveDraft(hostile, 'x'), false);
    assert.doesNotThrow(() => clearDraft(hostile));
});

test('draft: clearDraft removes the saved draft (one-shot semantics)', () => {
    const s = memStorage();
    saveDraft(s, 'text');
    clearDraft(s);
    assert.equal(loadDraft(s), '');
});

test('decide: offline (no interface) short-circuits — no probe is fired', async () => {
    let calls = 0;
    const decision = await decideReconnect({ onLine: false, fetchLike: () => { calls++; return fetchOk(); } });
    assert.equal(decision, 'offline');
    assert.equal(calls, 0);
});

test('decide: origin probe is sent as HEAD (sw.js passes non-GET to the network — GET would hit its cache)', async () => {
    const methods = [];
    const fetchLike = (url, init) => { methods.push(init.method); return fetchOk(); };
    await decideReconnect({ onLine: true, fetchLike });
    assert.equal(methods[0], 'HEAD');
});

test('decide: origin answers → reachable (cert must be fine; no reconnect possible)', async () => {
    let publicCalls = 0;
    const fetchLike = (url) => {
        if (url === '/config') return fetchOk();
        publicCalls++;
        return fetchOk();
    };
    assert.equal(await decideReconnect({ onLine: true, fetchLike }), 'reachable');
    assert.equal(publicCalls, 0, 'public probes are pointless once the origin answers');
});

test('decide: origin dead but internet up → go (the dropped-exception case)', async () => {
    const fetchLike = (url) => (url === '/config' ? fetchDead() : fetchOk());
    assert.equal(await decideReconnect({ onLine: true, fetchLike }), 'go');
});

test('decide: origin dead and every public probe dead → no-internet (onLine lied)', async () => {
    assert.equal(await decideReconnect({ onLine: true, fetchLike: fetchDead }), 'no-internet');
});

test('decide: go when only a LATER public probe answers (sequential, not all-or-nothing)', async () => {
    const publicUrls = ['https://captive.apple.com/hotspot-detect.html', 'https://www.gstatic.com/generate_204'];
    const fetchLike = (url) => (url === publicUrls[1] ? fetchOk() : fetchDead());
    assert.equal(await decideReconnect({ onLine: true, fetchLike, publicUrls }), 'go');
});

test('stripRevalidate: strips marker, cleans history, returns true', () => {
    const calls = [];
    const loc = { href: 'https://tts.local/?revalidate=42' };
    const hist = { replaceState: (...a) => calls.push(a) };
    assert.equal(stripRevalidate(loc, hist), true);
    assert.deepEqual(calls, [[null, '', '/']]);
});

test('stripRevalidate: plain load → untouched, returns false', () => {
    let called = false;
    const hist = { replaceState: () => { called = true; } };
    assert.equal(stripRevalidate({ href: 'https://tts.local/' }, hist), false);
    assert.equal(called, false);
});
