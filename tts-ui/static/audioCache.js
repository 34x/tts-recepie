// ── audioCache.js — per-chunk audio block store (IndexedDB) ────────────────
// Stores finished TTS chunk blobs so playback replays from disk instead of
// re-fetching. A block is one chunk's audio for one parameter set. Its whole
// identity is the compound key:
//
//   (library_id, start, len, model, voice)
//
//   library_id  the library entry id (see library.js — 64-bit FNV-1a of the
//               normalized full text). The join key into the entry's `text`,
//               which is the ONE copy of the text; a chunk's text is derived
//               by slicing it, never stored here.
//   start, len  the chunk's span into library.text (UTF-16 code units).
//   model       'piper' | 'supertonic-3' | ... (globally unique ids).
//   voice       '' = Auto-detect. '' is used for "no value", never null/undefined,
//               because IndexedDB rejects null/undefined keys.
//   audio       BLOB — the synthesized audio.
//
// There is no migration from the old `tts-audio` (v1) store: it is dropped, not
// migrated (see offline-fix.md — clients are reinstalled fresh). Any code that
// read or wrote the old record shape is gone.
//
// Non-browser safe for *import*: the module loads in a test/Node environment
// without throwing, because every entry point is guarded on `indexedDB`.
// Calls made where IndexedDB is absent REJECT rather than resolving to a
// neutral value — a silent null/0 would be indistinguishable from "no cached
// audio" and would hide a broken cache from the UI.

const DB_NAME = 'tts-ui-audio';
const DB_VERSION = 2;
const STORE = 'audio_block';
const LIBRARY_INDEX = 'byLibrary';
const KEY_PATH = ['library_id', 'start', 'len', 'model', 'voice'];

let _dbp = null;   // memoized open-promise (single connection per page)

function hasIDB() {
    return typeof indexedDB !== 'undefined';
}

/**
 * Storage is unavailable. This is a hard failure, not "no cached audio":
 * silently resolving to null/0 would make every lookup look like a miss and
 * every delete look like success. Callers surface it; they may still degrade
 * to their non-cache path.
 */
function _unavailable() {
    return Promise.reject(new Error(
        'IndexedDB unavailable (private browsing, disabled site storage, or non-persistent context)'));
}

/** Open (and, on first call, create) the database. Cache a single promise. */
function _open() {
    if (!hasIDB()) return Promise.reject(new Error('audioCache: indexedDB unavailable'));
    if (_dbp) return _dbp;
    _dbp = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            // The old v1 store is dropped, not migrated.
            if (db.objectStoreNames.contains('tts-audio')) {
                db.deleteObjectStore('tts-audio');
            }
            if (!db.objectStoreNames.contains(STORE)) {
                const os = db.createObjectStore(STORE, { keyPath: KEY_PATH });
                os.createIndex(LIBRARY_INDEX, 'library_id', { unique: false });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    // If open fails for any reason, clear the memo so a retry has a chance.
    _dbp.catch(() => { _dbp = null; });
    return _dbp;
}

function _tx(db, mode, fn) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const os = tx.objectStore(STORE);
        // In real IDB, the transaction has no `result` — values live on the
        // individual requests. Capture from the request's onsuccess handler
        // before tx.oncomplete fires.
        let result;
        const req = fn(os);
        if (req && typeof req === 'object') {
            req.onsuccess = () => { result = req.result; };
        }
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('audioCache: transaction aborted'));
    });
}

/**
 * Run a cursor over `req` (an IDBRequest from openCursor), collecting each
 * cursor's `.value` into an array until the cursor is exhausted. Resolves
 * with the array when the transaction commits, rejects on tx error/abort.
 */
function _collect(req, tx) {
    return new Promise((resolve, reject) => {
        const out = [];
        req.onsuccess = (e) => {
            const cur = e.target.result;
            if (cur) { out.push(cur.value); cur.continue(); }
        };
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('audioCache: transaction aborted'));
    });
}

// ── Public API ──────────────────────────────────────────────────────────────

/** Insert or overwrite a block. Resolves after commit. */
export function save(block) {
    return _open().then(db => _tx(db, 'readwrite', os => os.put(block)));
}

/** Fetch one block by its exact compound key, or null when genuinely absent. */
export function getBlock(library_id, start, len, model, voice) {
    if (!hasIDB()) return _unavailable();
    return _open()
        .then(db => _tx(db, 'readonly', os => os.get([library_id, start, len, model, voice])))
        .then(r => r ?? null);
}

/**
 * Every block for one library entry, ordered by the primary key (start, len,
 * model, voice). This is the ONE read path used for multi-block questions
 * (failsafe options, R3 miss messages) — callers filter it in JS with
 * cacheLookup.js. A prefix-range query on `(library_id, start, len)` is
 * deliberately not offered: it would answer only the exact-span case, while
 * the questions the UI actually asks are overlap-based (a chunk-size change
 * makes the current span differ from the stored one). One query, one meaning.
 *
 * IndexedDB has no interval query, so this is a cheap per-entry scan
 * (≤ hundreds of blocks).
 */
export function blocksForEntry(library_id) {
    if (!hasIDB()) return _unavailable();
    return _open().then(db => {
        const tx = db.transaction(STORE, 'readonly');
        const idx = tx.objectStore(STORE).index(LIBRARY_INDEX);
        return _collect(idx.openCursor(IDBKeyRange.only(library_id)), tx);
    });
}

/** Delete every block tagged with this library entry id; resolves the count. */
export function removeByLibrary(library_id) {
    if (!hasIDB()) return _unavailable();
    return _open().then(db => new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const idx = tx.objectStore(STORE).index(LIBRARY_INDEX);
        const req = idx.openCursor(IDBKeyRange.only(library_id));
        let n = 0;
        req.onsuccess = (e) => {
            const cur = e.target.result;
            if (cur) { n++; cur.delete(); cur.continue(); }
        };
        tx.oncomplete = () => resolve(n);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('audioCache: transaction aborted'));
    }));
}

/**
 * Total bytes of stored audio across the WHOLE store (every entry, every
 * parameter set) — the Settings transparency line. A streaming cursor sum,
 * never materializing the records: 0 for a genuinely empty store, a rejection
 * where storage is unavailable (the module's guard contract — a silent 0
 * would read as "nothing cached" and hide a broken cache from the user).
 */
export function totalBytes() {
    if (!hasIDB()) return _unavailable();
    return _open().then(db => new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).openCursor();
        let sum = 0;
        req.onsuccess = (e) => {
            const cur = e.target.result;
            if (cur) {
                const size = cur.value?.audio?.size;
                if (Number.isFinite(size)) sum += size;
                cur.continue();
            }
        };
        tx.oncomplete = () => resolve(sum);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('audioCache: transaction aborted'));
    }));
}

/** Empty the whole audio cache. No in-app caller: the user-facing removal
 *  path is removeByLibrary (library delete). Kept as the maintenance escape
 *  hatch for a settings action / console use. */
export function clear() {
    if (!hasIDB()) return _unavailable();
    return _open().then(db => _tx(db, 'readwrite', os => os.clear()));
}

/** Number of blocks currently stored. Diagnostic only — no in-app caller. */
export function count() {
    if (!hasIDB()) return _unavailable();
    return _open().then(db => _tx(db, 'readonly', os => os.count()));
}
