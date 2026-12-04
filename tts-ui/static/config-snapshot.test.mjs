// config-snapshot.test.mjs — last-known /config in localStorage.
//
// Offline boots must rebuild backend/model/voice (the audio-cache key) and the
// chunk sizes. The SW cache is not durable across a deploy, so the app keeps a
// snapshot; malformed data must be a miss, never a throw.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { saveConfigSnapshot, readConfigSnapshot } from './api.js';

function store() {
    const m = new Map();
    return {
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => { m.set(k, String(v)); },
        _map: m,
    };
}

test('config snapshot round-trips', () => {
    const s = store();
    const cfg = {
        backends: [{ label: 'piper', url: 'http://x' }],
        models: { piper: ['piper'] },
        voices: { piper: ['en_US-amy'] },
        chunk: { target: 200, hard: 1000 },
    };
    assert.equal(saveConfigSnapshot(cfg, s), true);
    assert.deepEqual(readConfigSnapshot(s), cfg);
});

test('missing, malformed or non-object snapshots are a miss', () => {
    const s = store();
    assert.equal(readConfigSnapshot(s), null);          // absent
    s.setItem('tts-ui.config', '{oops');
    assert.equal(readConfigSnapshot(s), null);          // malformed JSON
    s.setItem('tts-ui.config', '"str"');
    assert.equal(readConfigSnapshot(s), null);          // wrong type
});

test('unavailable or throwing storage never throws', () => {
    assert.equal(saveConfigSnapshot({}, null), false);
    assert.equal(readConfigSnapshot(null), null);
    const throwing = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
    assert.equal(saveConfigSnapshot({}, throwing), false);
    assert.equal(readConfigSnapshot(throwing), null);
});
