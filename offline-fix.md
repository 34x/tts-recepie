# Offline mode fix — plan

Status: **IMPLEMENTED** (see “Implementation notes” at the end for the places
where the code differs from the plan as written).

**SCHEMA POLICY (binding):**
**CLIENTS WILL BE REINSTALLED FRESH. PERIOD.**
**NO DEPRECATION. NO OLD-SCHEMA SUPPORT. NO BACKWARD COMPATIBILITY.**
**THERE MUST BE NO OLD-ENTRIES FALLBACK OF ANY KIND.**
The audio store is redesigned from scratch; the old `tts-ui-audio` v1 store is
dropped, not migrated. Any code that reads or writes the old record shape is
removed. A cached chunk is only ever replayed via the new queryable schema.

## Goals (offline; audio was generated online, then the app was restarted)

1. Model + voice selectors are populated offline from the last known `/config`
   snapshot, and the selection actually used at generation time is restored.
2. Playing a library item uses the selected voice/model for each chunk when
   that chunk's audio is cached; if it is not, the error notification says
   precisely why.
3. A per-chunk failsafe selector in the player lists every model-voice the
   current chunk was downloaded under; choosing one switches the GLOBAL
   model+voice config to that cached set.

## Requirements (exact behavior)

R1. Selectors visible offline: `#model` and `#voice` are populated even with no
    network, using the localStorage `/config` snapshot. After replay of an
    entry, the selected values equal the parameters actually used for the
    chunks being played (not a default, not a stale selection).
R2. Cache lookup is by the chunk's span (start,len) within the entry plus the
    selected model/voice. A hit plays; a miss produces an error notification
    (same toast channel as other errors).
R3. Error messages, exactly:
    - chunk not cached under ANY model-voice:
      "The chunk was not downloaded"
    - chunk cached, but under different model-voice(s):
      "The chunk is downloaded under different voices:\n<model>-<voice>\n<model>-<voice>"
      (one line per available set, taken from the queryable cache)
R4. Failsafe selector: inside the player, in the controls block above the
    transport buttons (same block, NOT inside a chunk row), a select listing
    every `model-voice` that the CURRENT chunk is cached under. Options come
    from the cache, not from any library-side list.
R5. Choosing a failsafe option performs a FULL switch of the global config to
    that cached set: model + voice are set (backend follows from the model,
    because model ids are globally unique), the settings selectors reflect it,
    and the selection is persisted. `instruct` is NOT switched — it is a
    global request-time setting, not part of a block's identity.
R6. Everything works with zero network: no request is required to populate the
    selectors, to list failsafe options, or to produce the R3 messages.

## Design

### Storage topology

- **Library entries** stay in `localStorage` (existing `library.js`). Only the
  record shape changes (below).
- **Audio blocks** live in a fresh IndexedDB store. `library_id` is the join
  key into the library entry (same value as `library.id`), so a block's text
  is derived by reading the entry's `full_text` and slicing.

### Library record (localStorage)

As implemented (`library.js`) — the plan's `full_text`/`last_chunk`/
`last_used_at` map to the existing camelCase fields, so no rename was done:

```js
{
  id:          string,  // fnv1a_64(normalize(text)) — 16 hex chars
  text:        string,  // the ONE copy of the cleaned/normalized text
  lastUsedAt:  number,  // epoch ms, "most recent first" ordering
  lastChunk:   number,  // resume position (0-based UI chunk index)
  variants:    Array,   // remembered parameter sets (kept, see Out of scope)
}
```

- `id` is content-derived so re-saving the same text refreshes the entry (and
  preserves `lastChunk`) without storing the text twice; a plain integer id
  would force a duplicate full-text index, a per-save scan, or an extra hash
  column anyway. `djb2` (32-bit) was replaced with a **single-lane 64-bit
  FNV-1a** (`fnv1a_64`), hex-encoded, making collisions a non-issue.
- `chars` is dropped: display length and the eviction cap both use
  `text.length` (UTF-16 code units, which is exactly what the cap counts).
- `variants` is **kept** (P0.3 code still reads it); their `chunk` sizes are
  what make a replay reproduce the original spans.

### Audio block store (IndexedDB, fresh)

```sql
CREATE TABLE audio_block (
    library_id  TEXT    NOT NULL,   -- library.id
    start       INTEGER NOT NULL,   -- offset into library.full_text
    len         INTEGER NOT NULL,   -- length of the chunk

    model       TEXT    NOT NULL,   -- 'piper' | 'supertonic-3' | ...
    voice       TEXT    NOT NULL,   -- '' = Auto-detect

    audio       BLOB    NOT NULL,

    PRIMARY KEY (library_id, start, len, model, voice)
);

CREATE INDEX ix_block_library ON audio_block (library_id);
```

IndexedDB mapping:

```
db    'tts-ui-audio' (new; old store dropped)
store 'audio_block'
  keyPath  ['library_id','start','len','model','voice']
  index    'byLibrary'  'library_id'
```

- A chunk's display text is `library.full_text.slice(start, start + len)` —
  derived, never stored in the block, and correct regardless of how the current
  chunker re-slices the document (the offsets point into the same immutable
  `full_text`).
- `model` + `voice` are the whole playback identity. `backend` is dropped
  (model ids are globally unique: `piper`, `supertonic-3`, `zonos3-mini`,
  `kitten-tts-2-mini`); `instruct` is dropped (global request-time setting);
  `saved_at` is dropped (no age-based eviction); chunk sizes are dropped
  (offsets replace them). `''` (empty string) is used for "no value", never
  `NULL`, because IndexedDB rejects null/undefined keys.

### Queries

- **Status of all chunks for an entry**: `blocksForEntry(library_id)` → all
  blocks with `(start, len, model, voice, audio)`; text derived per block.
- **Exact chunk hit**: primary key `(library_id, start, len, model, voice)` via
  `getBlock()`.
- **All voices for the current chunk** (failsafe + R3): `blocksForEntry()` plus
  an in-JS interval filter (`cacheLookup.coveringBlocks`). The plan's
  prefix-range query was **not** implemented — it answers only the exact-span
  case, while the questions asked are overlap-based; one read path, one meaning.
- **After a size change** (current span ≠ stored span): same `blocksForEntry()`
  + integer interval filter in JS — a stored block covers the current span if
  `[start, start+len)` intersects it. IndexedDB has no interval query; this is
  a cheap per-entry scan (≤ hundreds of blocks).

### Selector visibility (R1)

- `fetchConfig` already falls back to the snapshot; ensure the snapshot is
  written on the first successful online load and that `applyConfig` runs even
  when only the snapshot exists (no network).
- When replaying an entry, the chosen `model`/`voice` are applied to the
  selectors and persisted, so the visible selection and the cache key agree.
  No silent fallback to the default backend.

### Cache-miss errors (R2, R3)

- On a miss for the selected model-voice, query the entry's blocks for the
  current span:
  - no covering block → "The chunk was not downloaded";
  - ≥1 covering block → "The chunk is downloaded under different voices:" +
    one `model-voice` line per distinct `(model, voice)` found.
- Delivered through the existing `NOTIFY`/error toast, exactly like other
  errors. Chunk rows still show their error glyph.

### Failsafe selector (R4, R5)

- A `<select>` in the player controls block, above the transport buttons,
  populated for the current chunk from the entry's blocks covering that span;
  each option is `model-voice` (empty voice renders as just the model name).
- It updates as `playIdx` changes.
- On change: set global model+voice to that record's values (backend follows
  from the model), update the settings selectors, persist the selection, and
  re-target the session so cached chunks for that set play and the rest are
  reported via R3.

## In scope

- Redesign the audio cache store (fresh): offset-based blocks keyed by
  `(library_id, start, len, model, voice)`, with the `byLibrary` index.
- Replace the library id with a 64-bit FNV-1a hash; drop `char_count`
  (derive `full_text.length`).
- Write path stores the chunk span + model + voice with every block; remove all
  old record-shape code.
- Offline population of model/voice selectors from the snapshot, and applying
  the replayed parameters to the selectors.
- R3 error notifications using the block store.
- The per-current-chunk failsafe selector in the player controls block, with
  full global model+voice switch on change.
- Node tests for the schema/queries, the error-message decision, and the
  failsafe option list/switch.

## Out of scope

- Any migration, deprecation, or fallback for old cached data (see binding
  policy). Old records are discarded.
- Moving the library from localStorage into IndexedDB (library stays in
  localStorage; only audio blocks move to the new store).
- Diagnosing the earlier bug reports #1/#2 (questions 6 and 7 were skipped).
- Library variant persistence changes (the new block store supersedes the
  need for replay-specific variants; existing P0.3 variant code is left as-is).
- Offline badge/persistent indicator beyond the existing NOTIFY behavior.
- Server-side changes (this is entirely client-side storage/UI).
- Chunking algorithm changes, backend selection UI redesign, P1.3-P1.6 items
  (IndexedDB hardening, blob validation, storage persistence, audio-element
  error handling) unless needed to make the above correct.

## Implementation order

1. Audio block store (fresh schema) + write path storing `(start, len, model,
   voice, audio)`; remove old record shape and old-store code. Switch library
   id to 64-bit FNV-1a and drop `char_count`.
2. Selector visibility offline + apply replayed parameters to the selectors.
3. R3 error notifications using the block store.
4. Failsafe selector UI + full global model+voice switch.
5. Tests + verification steps for offline replay.

## Verification (offline, after online generation)

- Model/voice selectors populated with no network; values match generation.
- Play an entry whose selected-voice chunk is cached → plays.
- Selected-voice chunk missing but cached under another voice → the exact R3
  message with the `model-voice` list.
- Failsafe selector lists the current chunk's cached sets; switching it changes
  the global config and plays the cached audio.
- Chunk text is displayed from `full_text.slice(start, start+len)` with no text
  stored in the block store.

## Implementation notes (deltas from the plan above)

Committed as `552b50c` (one atomic commit — the write and read paths had to
change together), followed by `355f6ff` and `a781e33` (see *Post-implementation
fixes*).

- **Field naming**: the library record keeps its existing camelCase fields
  (`text`, `lastChunk`, `lastUsedAt`) instead of the plan's snake_case
  (`full_text`, `last_chunk`, `last_used_at`). Renaming would have touched
  every caller for no behavioural gain; only `chars` was removed.
- **`variants` kept**: the plan listed variant persistence as out of scope and
  the implementation kept it. It is in fact load-bearing: a variant carries
  the original `chunk.{target,hard}`, which is what lets a replay reproduce the
  spans the blocks were written under.
- **No prefix-range query**: `blocksForSpan()` was written, then removed. All
  multi-block questions go through `blocksForEntry()` + `coveringBlocks()`,
  because the interesting questions are overlap-based (chunk-size change), not
  exact-span. Keeping both invited two divergent code paths.
- **One pair of library tests**: the hand-written harness in
  `tts-ui/library.test.mjs` duplicated `tts-ui/static/library.test.mjs`; the
  cases were merged into the latter (node:test) and the root file deleted.
- **`npm test` now actually fails**: it used `find -exec`, which discards each
  file's exit status, so a broken test file passed silently. It is now a shell
  loop that propagates failures.
- **SW cache**: `tts-ui-v16` (the plan predates the v15/v16 bumps).
  `cacheLookup.js` was added to `STATIC_ASSETS`.

### Post-implementation fixes (`355f6ff`)

1. **Span drift from boundary whitespace.** `speak()` did
   `cleanText(raw.trim())`, but `cleanText` strips a leading/trailing emoji and
   leaves the whitespace around it — so the stored entry text (`" Hello"`) and
   the replay text (`"Hello"`) differed by one space. Every span shifted, exact
   lookups missed, and the wrong R3 message appeared. Fixed by trimming *after*
   cleaning. Generation and replay text are now byte-identical.
2. **Seek-back after the stream finished was a no-op.** `completeChunked()`
   clears `chunkedFinish`, and `rearmChunked()` bailed out early on that, so
   tapping an already-downloaded chunk after the session completed did nothing
   until the second tap took the `playAt()` path. `rearmChunked()` now always
   plays downloaded audio.
3. `a781e33` repaired the duplicated library test and the `npm test` exit code.

### Verification performed
- `cd tts-ui && npm test` — all suites pass, exit 0.
- Unit-level check that generation and replay derive identical text and spans
  for emoji-at-boundary input.
- Not yet done in a browser: the four-point offline manual checklist above.

### Known gaps (tracked in TODO.md)
- Orphaned `audio_block` rows when the library evicts an entry over its cap
  (no hook, so IndexedDB grows).
- A chunk-size change makes previously cached audio unreachable by exact key
  (reported precisely, but not replayable).
- No "clear cached audio" UI despite `audioCache.clear()`/`count()` existing.
