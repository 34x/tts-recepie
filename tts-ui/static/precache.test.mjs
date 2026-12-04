// precache.test.mjs — offline module-graph completeness.
//
// A service worker that precaches the shell but not every module imported by
// it serves a page whose static import graph cannot resolve offline: the whole
// app fails to boot (HTML renders, no JavaScript runs). This happened twice
// (6298ed6 added textNormalizer/audioCache; bf7f6d6 added reconnect.js and
// forgot it), so the invariant is tested rather than trusted.
//
// Asserts:
//   1. every local module imported by runtime code is in STATIC_ASSETS;
//   2. every STATIC_ASSETS entry exists on disk (cache.addAll is atomic — one
//      404 aborts the install, silently removing offline capability);
//   3. every local href/src in index.html is in STATIC_ASSETS.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SW = fs.readFileSync(path.join(DIR, 'sw.js'), 'utf8');

function precacheList() {
    const m = SW.match(/const STATIC_ASSETS = \[([\s\S]*?)\];/);
    assert.ok(m, 'STATIC_ASSETS not found in sw.js');
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

function runtimeModules() {
    return fs.readdirSync(DIR)
        .filter((f) => f.endsWith('.js') && f !== 'sw.js')
        .map((f) => ({ file: f, src: fs.readFileSync(path.join(DIR, f), 'utf8') }));
}

test('every local module import is precached', () => {
    const precached = new Set(precacheList());
    const missing = [];
    for (const { file, src } of runtimeModules()) {
        for (const [, spec] of src.matchAll(/from\s+'\.\/([^']+)'/g)) {
            if (!precached.has('/' + spec)) missing.push(`${file} imports ./${spec}`);
        }
    }
    assert.deepEqual(missing, [],
        'modules missing from STATIC_ASSETS (offline boot will fail)');
});

test('every precached path exists on disk', () => {
    const missing = precacheList()
        .filter((p) => p !== '/')
        .filter((p) => !fs.existsSync(path.join(DIR, p.replace(/^\//, ''))));
    assert.deepEqual(missing, [],
        'STATIC_ASSETS entries that do not exist (cache.addAll would reject install)');
});

test('every local index.html asset is precached', () => {
    const precached = new Set(precacheList());
    const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
    const missing = [...html.matchAll(/(?:href|src)="\/([^"]+)"/g)]
        .map((m) => '/' + m[1])
        .filter((p) => !precached.has(p));
    assert.deepEqual(missing, [], 'index.html assets missing from STATIC_ASSETS');
});
