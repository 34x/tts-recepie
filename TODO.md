# TODO

## Offline / cache

- ~~**Cached library items become unplayable after switching voice/model.**~~
  Done: audio blocks are keyed by `(library_id, start, len, model, voice)` and
  the player's `#failsafe` selector lists every model-voice the current chunk
  is cached under, switching the global model+voice to it. R3 messages name
  the voices that do have the chunk.
- ~~**No fast availability lookup for a text chunk.**~~
  Done: the `byLibrary` index plus the compound key answer "is this span
  cached for this model/voice?" with one `getBlock()`; multi-block questions
  (failsafe, miss messages) use one `blocksForEntry()` scan filtered in JS.
- **Chunk-size changes silently orphan cached audio.** A block's key contains
  `start, len`, so changing `TTS_CHUNK_CHARS`/`TTS_CHUNK_HARD` re-slices the
  text and every exact lookup misses. The overlap query still *reports* the
  situation, but the audio is not reachable. Options: store the chunking
  config with the entry, or re-key blocks by a chunk ordinal instead of a span.

- **Orphaned blocks are never reclaimed.** `library.save()` evicts entries over
  `LIBRARY_CAP_UNITS` without telling anyone, so their `audio_block` rows leak
  in IndexedDB forever (only a user-initiated library delete calls
  `removeByLibrary`). Needs an eviction hook that returns dropped ids, or a
  periodic sweep of `library_id`s that no longer exist in the library.

- **No "clear cached audio" action.** `audioCache.clear()` / `count()` exist
  and are tested but have no UI. A Settings action (with the current size)
  would give users a way out of a corrupt or oversized cache without clearing
  site data.

## UI / playback

- **Seeking far back can strand holes.** The pump only fills `[start → end]`;
  seeking from chunk 12 back to 3 leaves 4…11 unfilled until played through.
  `pumpCovers()` prevents the silent-death case, but the holes still show as
  pending forever in the download bar.
- **`state.js` stores both `text` (trimmed) and `chars` (untrimmed length).**
  `METADATA` trims the display text but sizes `chars` from the raw chunk, so a
  chunk with boundary whitespace shows a slightly wrong `~Ns` estimate. The
  cache key is unaffected (it uses the span).
