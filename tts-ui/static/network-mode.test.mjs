// network-mode.test.mjs — classifying why a fetch rejected.
//
// A chunk fetch rejection is ambiguous (offline vs dropped cert vs server
// down). networkModeFromDecision maps decideReconnect()'s verdict to a pump
// mode, so cert-loss ('go') surfaces the reconnect remedy instead of being
// mislabeled offline.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { networkModeFromDecision, skipNetwork } from './chunkedPlayback.js';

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
