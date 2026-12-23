// ── app-boot.test.mjs — the wiring root finally has a test ──────────────────
//
// Incident (lockscreen branch): app.js imported `isIOSLike` from
// keepAlive.js, which did not export it. The browser's ESM LINK phase
// refused the whole module graph → the page booted completely dead (no
// button reacted). Every unit suite stayed green, because tests import
// modules INDIVIDUALLY — no test ever imported app.js, the one module whose
// imports are the app's composition.
//
// This test imports the real entry after installing a minimal fake page
// (../boot-env.mjs). Two failure classes go red here, before any browser:
//   - link failures   — a missing/renamed export anywhere in the graph
//                       (the incident's class);
//   - boot failures   — a top-level runtime throw: TDZ, wiring order, an
//                       API the guards no longer guard.
// What it deliberately does NOT prove: that the UI behaves (no events are
// driven, no async flows run). It proves the app can stand up at all —
// previously verified only by a human opening the page.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { installBootEnv } from './boot-env.mjs';
import { BUILD } from '../static/version.js';

let restore = null;
before(() => { restore = installBootEnv(); });
after(() => { restore?.(); });

test('app.js boots: the whole graph links, executes, and wires the controls', async () => {
    // THE assertion: the real entry, with the real graph, under the fake page.
    // A missing export anywhere → SyntaxError here; a top-level throw → here.
    await import('../static/app.js');

    const doc = globalThis.document;
    const wired = (id, ev) => (doc.__elements.get(id)?._listeners?.[ev] || []).length;

    // Wiring sanity: the seams the incident class hides in — the buttons and
    // the toggles must have received their listeners during boot.
    assert.ok(wired('go', 'click') > 0, 'Speak button is wired');
    assert.ok(wired('play-pause', 'click') > 0, 'transport toggle is wired');
    assert.ok(wired('keepLockscreenAlive', 'change') > 0,
        'the iOS keep-alive settings toggle is wired (W2 seam)');
    assert.ok(wired('player', 'pause') > 0 && wired('player', 'playing') > 0,
        'playback.js listens to the element (pause/playing reconciliation)');
    // Degradation path: the fake navigator has NO clipboard API — the paste
    // button must stay unwired (and hidden via the markup), never crash boot.
    assert.equal(wired('clipboard-btn', 'click'), 0,
        'no clipboard API → paste button not wired');
    // Storage transparency (Settings): the clear-audio action is wired.
    // (refreshStorageLine only runs when Settings opens; with no indexedDB
    // in this environment the size line degrades to "unavailable" there.)
    assert.ok(wired('cache-clear', 'click') > 0, 'clear-audio button is wired');
    assert.ok((doc.__elements.get('player')?._listeners?.timeupdate || []).length > 0,
        'mediaSession.js attached its position listener');

    // The build tag is written during boot — build identity is live.
    assert.equal(doc.__elements.get('build-tag').textContent, 'Build ' + BUILD);
});

test('every literal id app.js queries exists in the shipped index.html', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const appSrc = fs.readFileSync(new URL('../static/app.js', import.meta.url), 'utf8');
    const html = fs.readFileSync(new URL('../static/index.html', import.meta.url), 'utf8');
    const ids = [...appSrc.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
    assert.ok(ids.length > 20, `the sweep found the wiring ids (${ids.length})`);
    const missing = [...new Set(ids)].filter((id) => !html.includes(`id="${id}"`));
    assert.deepEqual(missing, [],
        `app.js wires listeners/handlers to ids absent from index.html — a dead button in production`);
});
