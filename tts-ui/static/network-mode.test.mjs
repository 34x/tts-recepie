// network-mode.test.mjs — classifying why a fetch rejected.
//
// A chunk fetch rejection is ambiguous (offline vs dropped cert vs server
// down). networkModeFromDecision maps decideReconnect()'s verdict to a pump
// mode, so cert-loss ('go') surfaces the reconnect remedy instead of being
// mislabeled offline.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { networkModeFromDecision, skipNetwork, onNetworkOnline } from './chunkedPlayback.js';

test('offline and no-internet both mean cache-only', () => {
    assert.equal(networkModeFromDecision('offline'), 'offline');
    assert.equal(networkModeFromDecision('no-internet'), 'offline');
    assert.equal(skipNetwork('offline'), true);
});

test("'go' (internet up, origin not answering = cert/server) is NOT offline", () => {
    assert.equal(networkModeFromDecision('go'), 'unreachable');
    assert.equal(skipNetwork('unreachable'), true); // still cache-only, but the remedy differs
});

test('reachable keeps the normal retry path', () => {
    assert.equal(networkModeFromDecision('reachable'), 'ok');
    assert.equal(skipNetwork('ok'), false);
});

test('unknown mode never skips the network (fail open to fetching)', () => {
    assert.equal(skipNetwork('unknown'), false);
});

test('an unexpected decision fails open to retrying, not cache-only', () => {
    assert.equal(networkModeFromDecision(undefined), 'ok');
    assert.equal(networkModeFromDecision('something-else'), 'ok');
});

test('onNetworkOnline is a no-op with no active session', () => {
    assert.equal(onNetworkOnline(), false);
});

test('reconnect wiring: online event re-arms the latch and resumes from the first missing chunk', async () => {
    const app = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
    assert.match(app, /window\.addEventListener\('online', onNetworkOnline\)/);
    const src = readFileSync(new URL('./chunkedPlayback.js', import.meta.url), 'utf8');
    const m = /export function onNetworkOnline\(\) \{[\s\S]*?\n\}/.exec(src);
    assert.ok(m, 'onNetworkOnline present');
    assert.ok(m[0].includes("if (!_session || !skipNetwork(_networkMode)) return false;"));
    assert.ok(m[0].includes("_networkMode = 'unknown';"));
    assert.ok(m[0].includes('_networkChecked = false;'));
    // Pump-only resume: revive for sendPart, but never seekChunked — a
    // reconnect must not halt/restart the chunk currently playing.
    assert.ok(m[0].includes('reviveChunked();'));
    assert.ok(m[0].includes('resumePump(firstMissing);'));
    assert.ok(!m[0].includes('seekChunked('));
});

test('seek after pump completion revives the playback session before rearm', async () => {
    const src = readFileSync(new URL('./chunkedPlayback.js', import.meta.url), 'utf8');
    const iRevive = src.indexOf('reviveChunked();');
    const iRearm = src.indexOf('rearmChunked(target);');
    assert.ok(iRevive > 0 && iRearm > iRevive, 'reviveChunked must precede rearmChunked in seekChunked');
    const pb = readFileSync(new URL('./playback.js', import.meta.url), 'utf8');
    assert.match(pb, /export function reviveChunked\(\) \{\n    if \(chunkedFinish\) return;/);
});
