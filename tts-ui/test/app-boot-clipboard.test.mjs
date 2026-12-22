// ── app-boot-clipboard.test.mjs — the paste-from-clipboard wiring, booted ──
//
// The companion to app-boot.test.mjs: that file boots WITHOUT a clipboard API
// (the degradation path — button stays hidden and unwired). This file boots a
// fresh process WITH one, so the wired path is exercised end-to-end at the
// same realism level: the real app.js, the real graph, the fake page.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { installBootEnv } from './boot-env.mjs';

let restore = null;
let clipValue = 'Hello from the clipboard.';

before(() => {
    restore = installBootEnv({
        clipboard: { readText: async () => clipValue },
    });
});
after(() => { restore?.(); });

test('clipboard API present → button revealed, one tap fills the textarea', async () => {
    await import('../static/app.js');
    const doc = globalThis.document;
    const btn = doc.__elements.get('clipboard-btn');
    assert.equal(btn.hidden, false, 'the button reveals when the API exists');
    const tap = (btn._listeners.click || [])[0];
    assert.equal(typeof tap, 'function', 'click wired');

    tap();
    await new Promise((r) => setTimeout(r, 0));   // the async readText settles
    assert.equal(doc.__elements.get('text').value, 'Hello from the clipboard.');
    assert.ok(doc.title.includes('Hello'), 'title synced from the pasted text');

    // Empty-clipboard branch: a tap on blank content is a toast, not a wipe.
    clipValue = '   ';
    tap();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(doc.__elements.get('text').value, 'Hello from the clipboard.',
        'blank clipboard leaves the text untouched');
    assert.equal(doc.__elements.get('err').textContent, 'Clipboard is empty.');
});
