// ── boot-env.mjs — minimal fake page environment for app-boot.test.mjs ──────
//
// The wiring root (app.js) executes at import: getElementById, listener
// attachment, module init calls. Importing it in a real browser is the only
// thing that ever verified that layer — every unit test imports modules
// individually, so no test ever exercised the consumer side of any import
// (incident: `isIOSLike` did not exist; the whole graph booted dead).
//
// This harness makes the import survivable in Node with hand-rolled fakes:
//   document  — getElementById returns an inert fake element for ANY id;
//               element.querySelector returns a fake child (app.js writes
//               into it), .closest returns null (nothing matches).
//   window    — location/history present; visualViewport and matchMedia
//               deliberately absent: app.js/theme.js MUST guard on them,
//               and the fake would otherwise mask a missing guard.
//   navigator — onLine/userAgent/platform only. mediaSession and
//               serviceWorker deliberately absent: mediaSession.js must boot
//               into its unsupported-environment fallback, and the SW branch
//               is guarded by 'serviceWorker' in navigator.
//   localStorage — in-memory map.
//   fetch     — responds to /config with the injected payload; every other
//               URL also gets it (nothing else fetches during a cold boot).
// indexedDB/Audio/URL/performance are NOT stubbed: audioCache guards
// `typeof indexedDB`, nothing constructs Audio at boot, and Node provides
// URL.createObjectURL and performance natively.
//
// Not a DOM emulation: inert defaults, zero behavior. Any API a future boot
// actually needs and this fake lacks crashes the test with a precise
// message — extend the fake then. Self-bootstrapping by design.

export function installBootEnv({ config = { backends: [], models: {} }, clipboard } = {}) {
    const originals = new Map();
    const keep = (name, value) => {
        // Some Node globals (navigator!) are getter-only — plain assignment
        // throws. Capture the full descriptor and swap via defineProperty.
        originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalThis, name, {
            value, writable: true, configurable: true,
        });
    };

    // ── inert fake element ────────────────────────────────────────────────
    function fakeElement(id, tag = 'div') {
        const el = {
            id: String(id),
            tagName: String(tag).toUpperCase(),
            type: '', value: '', checked: false, disabled: false, hidden: false,
            textContent: '', innerHTML: '', href: '', download: '',
            playbackRate: 1, paused: true, ended: false,
            currentTime: 0, duration: NaN, loop: false, onended: null,
            dataset: {},
            style: { display: '', setProperty() {} },
            children: [], options: [], selectedIndex: -1, selectedOptions: [],
            _listeners: {},
            classList: {
                _set: new Set(),
                add(...c) { c.forEach((x) => this._set.add(x)); },
                remove(...c) { c.forEach((x) => this._set.delete(x)); },
                toggle(c) { (this._set.has(c) ? this._set.delete(c) : this._set.add(c)); },
                contains(c) { return this._set.has(c); },
            },
            addEventListener(t, f) { (this._listeners[t] ||= []).push(f); },
            removeEventListener(t, f) {
                this._listeners[t] = (this._listeners[t] || []).filter((x) => x !== f);
            },
            appendChild(c) {
                this.children.push(c);
                if (this.tagName === 'SELECT') this.options.push(c);
                return c;
            },
            get firstElementChild() { return this.children[0] || null; },
            replaceChildren(...cs) {
                this.children = [...cs];
                if (this.tagName === 'SELECT') this.options = [...cs];
            },
            setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
            querySelector() { return fakeElement(`${id}-qs-child`); },
            querySelectorAll() { return []; },
            closest() { return null; },
            focus() {}, click() {}, blur() {},
            // Media-ish: a boot test that drives speak() reaches
            // _startAudioAt → pause()/play(). play() mirrors the real
            // element: resolved promise, paused cleared on success.
            pause() { this.paused = true; },
            play() { this.paused = false; return Promise.resolve(); },
            load() {},
            getBoundingClientRect() {
                return { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
            },
            scrollIntoView() {},
        };
        return el;
    }

    // ── document: fake element per id, created on demand ──────────────────
    const elements = new Map();
    const byId = (id) => {
        if (!elements.has(id)) elements.set(id, fakeElement(id));
        return elements.get(id);
    };
    keep('document', {
        title: '',
        visibilityState: 'visible',
        readyState: 'complete',
        getElementById: byId,
        querySelector: () => fakeElement('doc-qs'),
        querySelectorAll: () => [],
        createElement: (t) => fakeElement(`created:${t}`, t),
        // SVG nodes (progressBar.js builds <svg>/<rect> via createElementNS);
        // the fake element already carries setAttribute/replaceChildren/dataset.
        createElementNS: (ns, t) => fakeElement(`svg:${t}`, t),
        // progressBar's play bar builds segments into a fragment
        createDocumentFragment: () => fakeElement('fragment', '#fragment'),
        addEventListener() {}, removeEventListener() {},
        body: fakeElement('body'),
        documentElement: fakeElement('html'),
        head: fakeElement('head'),
        __elements: elements,   // exposed for the test's wiring assertions
    });

    keep('window', {
        location: { href: 'https://boot.test/', search: '', protocol: 'https:' },
        history: { replaceState() {} },
        innerHeight: 800,
        innerWidth: 400,
        addEventListener() {}, removeEventListener() {},
        // visualViewport / matchMedia deliberately absent — see header.
    });

    keep('navigator', {
        onLine: true,
        userAgent: 'boot-env (Node)',
        platform: 'test',
        maxTouchPoints: 0,
        // Minimal mediaSession so initMediaSession takes its SUPPORTED path —
        // the device-realistic one. The degraded path (no mediaSession) is
        // mediaSession.test.mjs's job, not the boot's.
        mediaSession: { setActionHandler() {}, playbackState: 'none' },
        // clipboard deliberately ABSENT by default: the paste button must
        // degrade to hidden, not crash. app-boot-clipboard.test.mjs boots a
        // second process WITH one to verify the wired path.
        ...(clipboard ? { clipboard } : {}),
        // serviceWorker deliberately absent — guarded by 'serviceWorker' in navigator.
    });

    // Fake timers, tracked: the app schedules real timeouts (toast auto-
    // dismiss, retry backoffs, …) that would otherwise fire AFTER restore()
    // has uninstalled this environment — post-restore fires touch the real
    // (absent) globals and crash the test process with a nonzero exit. The
    // fake page owns its async activity: restore() clears what is pending.
    const pendingTimers = new Set();
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
    keep('setTimeout', (fn, ms, ...a) => {
        const h = realSetTimeout(() => { pendingTimers.delete(h); fn(...a); }, ms);
        pendingTimers.add(h);
        return h;
    });
    keep('clearTimeout', (h) => { if (pendingTimers.delete(h)) realClearTimeout(h); });

    const store = new Map();
    keep('localStorage', {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(String(k), String(v)); },
        removeItem: (k) => { store.delete(k); },
        clear: () => store.clear(),
    });

    keep('fetch', async () => ({
        ok: true, status: 200,
        json: async () => config,
        text: async () => JSON.stringify(config),
        // The chunk pump asks for a blob(); give it inert bytes so a
        // speak()-driving boot test runs the full path without a server.
        blob: async () => new Blob([new Uint8Array(64)]),
    }));

    return () => {
        for (const h of pendingTimers) realClearTimeout(h);
        pendingTimers.clear();
        for (const [name, desc] of originals) {
            if (desc) Object.defineProperty(globalThis, name, desc);
            else delete globalThis[name];
        }
    };
}
