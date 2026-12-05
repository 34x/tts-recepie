// ── library.js — saved-text store (text only, no audio) ───────────────────
//
// Persists synthesized texts, most-recent-first, deduped by normalized
// content. The backing store is INJECTED behind a minimal interface so it can
// be swapped later (IndexedDB, server API) without touching callers:
//
//   read()        -> string | null   serialized payload, or null when empty
//   write(text)   -> boolean         true on success, false on failure
//
// The default backing store is localStorage (lazy — importing this module in
// a non-browser context such as tests does not throw).

import { computePin } from './settingsPin.js';

const LIBRARY_KEY = 'tts-ui.library';

// How many distinct parameter sets per entry are remembered. Each variant is
// the exact backend/model/voice/instruct + chunk sizes used to generate a set
// of cached chunks. The audio cache is keyed by the request, so replaying a
// given set offline requires replaying with THAT set, not only the newest one.
export const MAX_VARIANTS = 8;

// Cap on stored text, measured in UTF-16 code units (JS string length).
// localStorage accounts usage as UTF-16, so this is ~2× the byte budget.
// Single tunable knob — change here, nowhere else.
export const LIBRARY_CAP_UNITS = 2 * 1024 * 1024;

// 64-bit FNV-1a (single lane, same family as audioCache's hash). Used only as
// a dedupe key (not a security boundary), so 64 bits makes collisions a
// non-issue. Deterministic across environments: no crypto.subtle, which is
// undefined on plain http:// origins.
export function fnv1a_64(str) {
    let h = 0xcbf29ce484222325n;
    for (const ch of str) {
        h = BigInt.asUintN(64, (h ^ BigInt(ch.codePointAt(0))) * 0x100000001b3n);
    }
    return h.toString(16).padStart(16, '0');
}

// Normalize for dedupe: trim + collapse internal whitespace. Case-sensitive.
export function normalize(text) {
    return text.trim().replace(/\s+/g, ' ');
}

/** localStorage-backed store. Lazy so tests can import the module. */
export function makeLocalStore(key = LIBRARY_KEY) {
    return {
        read() {
            try { return localStorage.getItem(key); } catch { return null; }
        },
        write(text) {
            try { localStorage.setItem(key, text); return true; }
            catch { return false; } // quota exceeded or storage blocked
        },
    };
}

/**
 * Create a library bound to a backing store.
 *
 * Storage interface — the only contract a backing store must satisfy:
 *   read()        -> string | null   serialized payload, or null when empty
 *   write(text)   -> boolean         true on success, false on failure
 *
 * @param {{read: () => (string|null), write: (t: string) => boolean}} store
 * @param {{now?: () => number, cap?: number}} [opts]  cap in UTF-16 code units
 */
export function createLibrary(store = makeLocalStore(), opts = {}) {
    const now = opts.now || (() => Date.now());
    const cap = opts.cap ?? LIBRARY_CAP_UNITS;

    function load() {
        const raw = store.read();
        if (!raw) return [];
        try {
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return [];
            // Legacy entries predate variants — normalize so callers never
            // have to guard the field.
            return arr.map((e) => ({
                ...e,
                variants: Array.isArray(e.variants) ? e.variants : [],
            }));
        } catch { return []; }
    }

    /** Keep only the fields that affect the request; drop anything else. */
    function sanitizeVariant(v) {
        if (!v || typeof v !== 'object') return null;
        const str = (x) => (typeof x === 'string' ? x : '');
        const num = (x, d) => (Number.isFinite(x) ? Math.trunc(x) : d);
        return {
            backend: str(v.backend),
            model: str(v.model),
            voice: str(v.voice),
            instruct: str(v.instruct),
            chunk: {
                target: num(v.chunk?.target, 200),
                hard: num(v.chunk?.hard, 1000),
            },
        };
    }

    /** Identity of a parameter set: pin covers the four request fields, the
     *  chunk sizes are separate because they change the chunk texts/indices. */
    function variantKey(v) {
        return computePin(v) + '|' + v.chunk.target + '|' + v.chunk.hard;
    }

    /** Newest-first, deduped, capped. `prev` order is preserved for the rest. */
    function mergeVariant(prev, variant) {
        const v = sanitizeVariant(variant);
        if (!v) return prev;
        const key = variantKey(v);
        const rest = prev.map(sanitizeVariant).filter(Boolean);
        return [v, ...rest.filter((x) => variantKey(x) !== key)].slice(0, MAX_VARIANTS);
    }

    function persist(entries) {
        if (!store.write(JSON.stringify(entries))) {
            throw new Error('library: storage write failed (quota or blocked)');
        }
        return entries;
    }

    // Keep newest entries until the cap is reached. The newest is always kept
    // even if it alone exceeds the cap, so a save is never silently lost.
    // The cap is measured in UTF-16 code units — `text.length`, the same unit
    // the cap and the display length count.
    function evict(entries) {
        const newestFirst = entries.slice().sort((a, b) => b.lastUsedAt - a.lastUsedAt);
        const keep = new Set();
        let total = 0;
        for (const e of newestFirst) {
            if (keep.size === 0 || total + e.text.length <= cap) {
                keep.add(e.id);
                total += e.text.length;
            }
        }
        return entries.filter(e => keep.has(e.id));
    }

    return {
        /** Entries sorted most-recent-first. */
        list() {
            return load().slice().sort((a, b) => b.lastUsedAt - a.lastUsedAt);
        },

        /** Stable id for a text — the dedupe key, without saving. */
        idFor(text) {
            return fnv1a_64(normalize(text));
        },

        /** Single entry by id, or null. */
        get(id) {
            return load().find(e => e.id === id) ?? null;
        },

        /** Add or refresh a text. Dedupes by normalized content; returns list.
         *  Re-saving preserves the entry's `lastChunk` and all remembered
         *  parameter variants. A `variant` passed here is moved to the front
         *  (most recently used) and replaces an equal one. */
        save(text, variant = null) {
            const norm = normalize(text);
            if (!norm) return this.list();
            const id = fnv1a_64(norm);
            const existing = load();
            const prior = existing.find(e => e.id === id);
            const entries = existing.filter(e => e.id !== id);
            const variants = mergeVariant(prior?.variants || [], variant);
            entries.push({
                id,
                text,
                lastUsedAt: now(),
                lastChunk: prior ? prior.lastChunk : 0,
                variants,
            });
            return persist(evict(entries));
        },

        /** Remember the last-played chunk for an entry. Does not reorder. */
        setLastChunk(id, idx) {
            const entries = load();
            const entry = entries.find(e => e.id === id);
            if (!entry) return this.list();
            entry.lastChunk = Math.max(0, Math.trunc(idx) || 0);
            return persist(entries);
        },

        /** Remove one entry by id; returns the updated list. */
        remove(id) {
            return persist(load().filter(e => e.id !== id));
        },

        /** Drop all entries. */
        clear() {
            return persist([]);
        },
    };
}

// Default instance — localStorage-backed.
export const library = createLibrary();
