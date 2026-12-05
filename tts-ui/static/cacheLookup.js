// ── cacheLookup.js — pure query/decision helpers over audio block records ───
// No IndexedDB, no DOM. Input is the array of block records returned by
// audioCache.blocksForEntry(); every function here is a pure transform, so
// the miss-message decision and the failsafe option list are unit-testable.
//
// A block record: { library_id, start, len, model, voice, audio }.

/**
 * True when the stored block's span [start, start+len) overlaps the current
 * chunk's span [start, start+len). Overlap includes containment, so a block
 * covers the current chunk iff the two integer intervals intersect. This is
 * the fallback for a chunk-size change: a block cached under an older slicing
 * still "covers" the region the current chunk occupies.
 */
export function coversSpan(block, start, len) {
    const bStart = block.start;
    const bEnd = block.start + block.len;
    const end = start + len;
    return bStart < end && start < bEnd;
}

/** Blocks that cover (overlap) the current chunk's span. */
export function coveringBlocks(blocks, start, len) {
    return (blocks || []).filter((b) => coversSpan(b, start, len));
}

/** Distinct (model, voice) sets, ordered by model then voice. */
export function distinctModelVoices(blocks) {
    const seen = new Set();
    const out = [];
    for (const b of blocks || []) {
        const model = b.model || '';
        const voice = b.voice || '';
        const k = model + '\u0000' + voice;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ model, voice });
    }
    out.sort((a, b) => (a.model === b.model)
        ? (a.voice < b.voice ? -1 : a.voice > b.voice ? 1 : 0)
        : (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
    return out;
}

/** `model-voice` label; an empty voice renders as just the model name. */
export function modelVoiceLabel({ model, voice } = {}) {
    const m = model || '';
    const v = voice || '';
    return v ? `${m}-${v}` : m;
}

/**
 * R3 error message for a cache miss at the current span, or null when the
 * span is actually cached under the selected model/voice (caller should have
 * hit first — this is a defensive guard, not a normal path).
 */
export function missMessage(blocks, start, len) {
    const covering = coveringBlocks(blocks, start, len);
    if (!covering.length) return 'The chunk was not downloaded';
    const sets = distinctModelVoices(covering);
    return 'The chunk is downloaded under different voices:\n' +
        sets.map(modelVoiceLabel).join('\n');
}

/**
 * Failsafe options for the current chunk: every distinct (model, voice) the
 * chunk is cached under, taken from the cache (not any library-side list).
 */
export function failsafeOptions(blocks, start, len) {
    return distinctModelVoices(coveringBlocks(blocks, start, len));
}
