# TODO

## Offline improvements

- **Cached library items become unplayable after switching voice/model.** Cached audio is keyed by the exact request body (voice/model/instruct included), and there is no way to discover which voice/model combinations are already downloaded — so after a switch the user cannot replay stored library items and cannot find a cached fallback.

- **No fast availability lookup for a text chunk.** The cache has no index from chunk text to stored audio; answering "is this chunk downloaded?" requires a full DB scan, so per-chunk download status can't be shown reliably during playback.

- **Library stores full text, not chunks.** Chunking is recomputed per session from server-side chunk config; if that config changes (rare, server-side), already downloaded library items can no longer be matched to their cached audio and replay becomes impossible. Possible solutions: store the chunks themselves, or store the chunk configuration alongside the entry.
