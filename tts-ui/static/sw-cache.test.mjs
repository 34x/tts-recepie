// sw-cache.test.mjs — cache lifecycle for the offline path.
//
// /config must live in a cache that survives a shell deploy: it carries the
// backend/model/voice names used to rebuild the audio-cache key. If activate()
// deletes it, the first offline boot after a deploy has empty selectors and
// every cached chunk misses. Executes the real sw.js against stubs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(DIR, 'sw.js'), 'utf8');

function loadSW({ keys = [], cached = new Map(), fetchImpl } = {}) {
    const handlers = {};
    const deleted = [];
    const opened = [];
    const puts = [];

    const caches = {
        async keys() { return [...keys]; },
        async delete(name) { deleted.push(name); return true; },
        async open(name) {
            opened.push(name);
            return {
                async addAll() {},
                async put(req) { puts.push([name, String(req.url || req)]); },
            };
        },
        async match(req, opts = {}) {
            const url = String(req.url || req);
            if (opts.cacheName) return cached.get(opts.cacheName + '|' + url);
            for (const [k, v] of cached) if (k.endsWith('|' + url)) return v;
            return undefined;
        },
    };

    const fetch = fetchImpl || (async () => { throw new Error('offline'); });
    const self = {
        addEventListener(type, fn) { handlers[type] = fn; },
        skipWaiting() {},
        clients: { claim() {} },
    };
    // eslint-disable-next-line no-new-func
    new Function('self', 'caches', 'fetch', 'location', 'Response', 'URL', 'console',
        SRC)(self, caches, fetch, { origin: 'https://x' },
        { error: () => ({ __networkError: true }) }, URL, console);

    return { handlers, deleted, opened, puts };
}

function event(request) {
    return {
        request: { url: request, method: 'GET' },
        _p: undefined,
        respondWith(p) { this._p = p; },
        waitUntil(p) { this._p = p; },
    };
}

const SHELL_CACHE = (SRC.match(/const CACHE = '([^']+)'/) || [])[1];

test('activate keeps the runtime cache and deletes stale shell caches', async () => {
    assert.ok(SHELL_CACHE, 'CACHE constant must be present');
    const sw = loadSW({ keys: ['tts-ui-v12', SHELL_CACHE, 'tts-ui-runtime'] });
    const e = event('https://x/');
    sw.handlers.activate(e);
    await e._p;
    assert.deepEqual(sw.deleted, ['tts-ui-v12']);
});

test('/config is written to the runtime cache, not the versioned shell cache', async () => {
    const sw = loadSW({
        fetchImpl: async () => ({ ok: true, clone: () => ({ ok: true }), status: 200 }),
    });
    const e = event('https://x/config');
    sw.handlers.fetch(e);
    const resp = await e._p;
    assert.equal(resp.status, 200);
    await e._p; // waitUntil promise may be what respondWith holds; both settle
    assert.ok(sw.puts.some(([name, url]) => name === 'tts-ui-runtime' && url === 'https://x/config'),
        `expected a runtime-cache put, got ${JSON.stringify(sw.puts)}`);
    assert.ok(!sw.puts.some(([name]) => name === SHELL_CACHE));
});

test('/config is served from the runtime cache when the network fails', async () => {
    const configResp = { ok: true, status: 200, body: 'last-known' };
    const cached = new Map([['tts-ui-runtime|https://x/config', configResp]]);
    const sw = loadSW({ cached });
    const e = event('https://x/config');
    sw.handlers.fetch(e);
    assert.equal(await e._p, configResp);
});

test('/config falls back to a shell-cache copy left by an older version', async () => {
    const legacy = { ok: true, status: 200, body: 'legacy-config' };
    const cached = new Map([['tts-ui-v13|https://x/config', legacy]]);
    const sw = loadSW({ cached });
    const e = event('https://x/config');
    sw.handlers.fetch(e);
    assert.equal(await e._p, legacy);
});
