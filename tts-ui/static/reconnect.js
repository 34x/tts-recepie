// ── reconnect.js — manual Reload & reconnect (bypasses the service worker) ──
//
// Problem this solves: every few days the browser drops its "proceed anyway"
// exception for the self-signed HTTPS certificate. The app keeps working from
// caches (shell, library, saved audio), but generation dies with an opaque
// fetch failure — and the only operation that can re-trigger the certificate
// prompt is a TOP-LEVEL NAVIGATION HANDLED BY THE BROWSER'S NETWORK STACK.
// Navigations intercepted by the service worker (including location.reload())
// never reach it, so they can never re-confirm trust.
//
// Mechanism: navigate to /?revalidate=<ts>. sw.js passes that navigation
// through, so:
//   - cert untrusted → native interstitial → user accepts → exception restored
//   - cert fine      → plain fresh load of the app
//
// Safety contract: a failed top-level navigation REPLACES the running app
// with the browser's error page and cannot be caught from JS (the current
// document dies the moment the navigation starts). Therefore the navigation
// is only initiated after decideReconnect() proves, in-page and harmlessly,
// that the network is up. Pure helpers here; wiring in app.js.

export const RECONNECT_PARAM = 'revalidate';
export const DRAFT_KEY = 'tts-ui.draft';

// Public reachability probes. any (opaque) response counts as "internet up":
// a TLS/cert failure throws, it never resolves. A captive-portal splash ALSO
// resolves (no-cors response is unreadable), so a portal can masquerade as
// internet — rare on the home-LAN deployments this app targets.
export const DEFAULT_PUBLIC_URLS = Object.freeze([
    'https://captive.apple.com/hotspot-detect.html', // iOS-first: this app runs on phones
    'https://www.gstatic.com/generate_204',
]);

/** URL the SW passes through to the network; ts busts any browser cache. */
export function reconnectUrl(now = Date.now()) {
    return `/?${RECONNECT_PARAM}=${now}`;
}

// ── Draft persistence ────────────────────────────────────────────────────
// The dying navigation takes the whole app instance with it, and the
// textarea is the only home of the draft (state.js deliberately does not
// track it). Saved right before navigating, restored after the fresh load,
// then cleared so a later reload cannot resurrect text the user deleted.

export function saveDraft(storage, text) {
    try { storage.setItem(DRAFT_KEY, text); return true; } catch { return false; }
}

export function loadDraft(storage) {
    try { return storage.getItem(DRAFT_KEY) ?? ''; } catch { return ''; }
}

/** Best-effort removal; a throwing storage must never break boot. */
export function clearDraft(storage) {
    try { storage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
}

// ── Pre-flight decision ──────────────────────────────────────────────────
// Order and reasoning (first match wins):
//   'offline'     — navigator.onLine is false (no interface up). Navigating
//                   would land on the browser error page and kill the app.
//   'reachable'   — the origin ANSWERS (any status counts: a response means
//                   the TLS handshake succeeded, so the cert exception is
//                   valid). A reconnect cannot help; whatever failed was
//                   transient or backend-side.
//   'no-internet' — origin unreachable AND every public probe failed. Catches
//                   the navigator.onLine lie (Wi-Fi associated, no egress),
//                   which would otherwise be misread as a cert problem.
//   'go'          — internet is up, origin is not answering: exactly the
//                   dropped-cert-exception situation the reconnect is for.
//                   Navigate. (A merely stopped server also reaches 'go' and
//                   ends on the error page's honest "can't connect" — the
//                   platform relaunch gets the cached app back, nothing lost.)
//
// fetchLike is injectable for tests; callers pass onLine (navigator.onLine).

export async function decideReconnect({
    onLine = true,
    fetchLike = fetch,
    originUrl = '/config',
    publicUrls = DEFAULT_PUBLIC_URLS,
    timeoutMs = 5000,
} = {}) {
    if (!onLine) return 'offline';

    const signal = (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
        ? AbortSignal.timeout(timeoutMs) : undefined;

    // Resolving = OK (TLS accepted; even 4xx/5xx and opaque responses prove
    // the connection itself works). Rejecting = dead. Failure kinds are
    // indistinguishable by design — that is why the decision is a gate, not
    // a diagnosis.
    const probe = async (url, init) => {
        try { await fetchLike(url, { cache: 'no-store', signal, ...init }); return true; }
        catch { return false; }
    };

    // HEAD is load-bearing: sw.js does not intercept non-GET requests
    // (they pass straight to the network), so a HEAD probe reaches the real
    // origin even when /config is already in the SW's cache-first cache —
    // a GET probe would resolve from cache and read as falsely 'reachable'.
    if (await probe(originUrl, { method: 'HEAD' })) return 'reachable';
    for (const url of publicUrls) {
        if (await probe(url, { mode: 'no-cors' })) return 'go';
    }
    return 'no-internet';
}

// ── Boot hook ────────────────────────────────────────────────────────────

/**
 * Runs on every fresh load. If the URL carries the reconnect marker we got
 * here through the pass-through navigation: clean the address bar (the marker
 * must never linger in history — a later Back would silently re-navigate).
 * Returns true when the marker was present.
 */
export function stripRevalidate(loc, hist) {
    const url = new URL(loc.href);
    if (!url.searchParams.has(RECONNECT_PARAM)) return false;
    hist.replaceState(null, '', url.pathname);
    return true;
}
