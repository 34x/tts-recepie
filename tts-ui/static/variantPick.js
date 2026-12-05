// ── variantPick.js — choose which remembered parameter set to replay ───────
//
// An entry can have been generated with several parameter sets (voice/model/
// instruct/backend, possibly different chunk sizes). The audio cache stores a
// block per (span, model, voice), so offline replay must use a set whose
// chunks exist — not blindly the live selectors. Pure except for the injected
// `getBlock`, so the choice is unit-testable without IndexedDB or a DOM.

import { chunkTextSpans } from './chunker.js';

/** Sizes stored with a variant, or the caller's current /config-derived ones. */
export function chunkSizesFrom(v, defaults) {
    if (v && Number.isFinite(v.chunk?.target) && Number.isFinite(v.chunk?.hard)) {
        return { target: Math.trunc(v.chunk.target), hard: Math.trunc(v.chunk.hard) };
    }
    return defaults;
}

/** Deduped probe order: live UI selection first, then remembered sets. */
export function pickCandidates(uiParams, variants, defaults) {
    const out = [];
    const seen = new Set();
    for (const c of [uiParams, ...(variants || [])]) {
        if (!c) continue;
        const chunk = chunkSizesFrom(c, defaults);
        const k = [c.backend, c.model, c.voice, c.instruct, chunk.target, chunk.hard].join('|');
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({
            backend: c.backend || '', model: c.model || '',
            voice: c.voice || '', instruct: c.instruct || '', chunk,
        });
    }
    return out;
}

/**
 * Return the parameter set whose cached resume chunk exists, or the newest
 * remembered set when nothing is cached (online it regenerates; offline it
 * fails with the right key). null when the entry has no variant at all.
 *
 * `getBlock` is injected with the shape
 *   (libraryId, start, len, model, voice) => Promise<block|null>
 * so the probe needs no IndexedDB in tests.
 */
export async function chooseVariant(entry, uiParams, { getBlock, defaults }) {
    for (const c of pickCandidates(uiParams, entry.variants, defaults)) {
        let spans;
        try { spans = chunkTextSpans(entry.text, c.chunk.target, c.chunk.hard); } catch { continue; }
        if (!spans.length) continue;
        const idx = Math.min(Math.max(0, entry.lastChunk || 0), spans.length - 1);
        const span = spans[idx];
        let rec = null;
        try {
            rec = await getBlock(entry.id, span.start, span.len, c.model || '', c.voice || '');
        } catch { /* cache unavailable — try the next candidate */ }
        if (rec?.audio) return c;
    }
    const newest = (entry.variants || [])[0];
    if (!newest) return null;
    return {
        backend: newest.backend || '', model: newest.model || '',
        voice: newest.voice || '', instruct: newest.instruct || '',
        chunk: chunkSizesFrom(newest, defaults),
    };
}
