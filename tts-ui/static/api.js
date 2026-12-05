// ── api.js — network utilities (config, buffered) ───────────────────────

// Chunking sizes served by /config ("chunk" key), falling back to chunker.js
// defaults when absent (e.g. older server or config fetch failed).
export const configChunk = { target: null, hard: null };
export function getChunkSizes(defaults) {
    return {
        target: configChunk.target ?? defaults.target,
        hard: configChunk.hard ?? defaults.hard,
    };
}

/**
 * Persist the model/voice selection so it survives reloads.
 * Stored as {backend, model, voice} — the model lives in the option's
 * dataset.model (backend label alone is not specific enough).
 */
const SELECTION_KEY = 'tts-ui.selection';

function saveSelection() {
    try {
        const modelSel = document.getElementById('model');
        localStorage.setItem(SELECTION_KEY, JSON.stringify({
            backend: modelSel.value,
            model: modelSel.selectedOptions[0]?.dataset.model || '',
            voice: document.getElementById('voice').value,
        }));
    } catch { /* storage unavailable/blocked — selection just won't persist */ }
}

function loadSavedSelection() {
    try { return JSON.parse(localStorage.getItem(SELECTION_KEY) || 'null'); } catch { return null; }
}

/** Restore the saved model/backend selection. Voice options depend on it. */
function restoreModel(saved) {
    if (!saved || saved.backend == null) return;
    const modelSel = document.getElementById('model');
    const want = (saved.model || '');
    for (const o of modelSel.options) {
        if (o.value === saved.backend && (o.dataset.model || '') === want) {
            modelSel.value = o.value;
            modelSel.selectedIndex = o.index;
            break;
        }
    }
}

/**
 * Restore the saved voice. MUST run AFTER updateVoices() for the restored
 * backend — voice options are rebuilt per model, so at the time the default
 * backend's voices are listed the saved voice of another backend is absent.
 */
function restoreVoice(saved) {
    if (!saved || saved.voice == null) return;
    const voiceSel = document.getElementById('voice');
    if ([...voiceSel.options].some(o => o.value === saved.voice)) {
        voiceSel.value = saved.voice;
    }
}

const CONFIG_KEY = 'tts-ui.config';

function defaultStorage() {
    try { return globalThis.localStorage || null; } catch { return null; }
}

/**
 * Persist the last successful /config. The service worker also caches it, but
 * that cache is not durable across a deploy and is absent on the first offline
 * load; this snapshot is the last-resort source for backend/model/voice names
 * and chunk sizes. Without them the UI cannot rebuild the request body that
 * keys the audio cache, so every offline lookup misses. Returns false when
 * storage is unavailable (never throws).
 */
export function saveConfigSnapshot(cfg, storage = defaultStorage()) {
    if (!storage) return false;
    try { storage.setItem(CONFIG_KEY, JSON.stringify(cfg)); return true; }
    catch { return false; }
}

/** Last saved /config, or null. Malformed/absent data is a miss, not an error. */
export function readConfigSnapshot(storage = defaultStorage()) {
    if (!storage) return null;
    try {
        const cfg = JSON.parse(storage.getItem(CONFIG_KEY) || 'null');
        return cfg && typeof cfg === 'object' ? cfg : null;
    } catch { return null; }
}

/**
 * Fetch /config and populate the model/voice selectors.
 * Network (through the SW cache) first; on failure, fall back to the last
 * saved snapshot so an offline boot still has the settings that key the audio
 * cache. Resolves when population is done (or when nothing is available).
 */
export function fetchConfig(onPopulated) {
    return fetch('/config')
        .then(r => r.json())
        .then(cfg => { saveConfigSnapshot(cfg); applyConfig(cfg, onPopulated); })
        .catch(() => {
            const snap = readConfigSnapshot();
            if (snap) applyConfig(snap, onPopulated);
        });
}

// Last applied /config (network or snapshot). Kept so later calls (the
// failsafe model/voice switch, replay) can rebuild the voice list without a
// refetch — everything must work with zero network.
let _cfg = null;

function backendsList() {
    return (_cfg && _cfg.backends) || [];
}

function backendForLabel(label) {
    const backends = backendsList();
    return backends.find(b => b.label === label) || backends[0];
}

function rebuildVoices(label) {
    const cfg = _cfg || {};
    const sel = backendForLabel(label);
    const voiceSel = document.getElementById('voice');
    voiceSel.replaceChildren();
    const def = document.createElement('option');
    def.value = '';
    def.textContent = 'Auto-detect';
    voiceSel.appendChild(def);
    const voices = (sel && sel.voices) || cfg.voices?.[label] || cfg.voices || [];
    for (const v of voices) {
        const o = document.createElement('option');
        o.value = o.textContent = v;
        voiceSel.appendChild(o);
    }
}

function updateInstruct() {
    const sel = backendForLabel(document.getElementById('model').value);
    const show = !!(sel && sel.instructions);
    document.getElementById('instruct').style.display = show ? 'block' : 'none';
    document.getElementById('instruct-label').style.display = show ? 'block' : 'none';
}

function updateBackendInfo() {
    const sel = backendForLabel(document.getElementById('model').value);
    if (!sel) { document.getElementById('backend-info').textContent = ''; return; }
    const gpuTag = sel.gpu ? ' · GPU' : ' · CPU';
    document.getElementById('backend-info').textContent = `${sel.url}${gpuTag}`;
}

function updateModelDerived() {
    updateInstruct();
    rebuildVoices(document.getElementById('model').value);
    updateBackendInfo();
}

export function applyConfig(cfg, onPopulated) {
        _cfg = cfg;
        const backends = cfg.backends || [];
        const modelsByBackend = cfg.models || {};

        // Capture server-side chunking sizes for chunkedPlayback.
        if (cfg.chunk && Number.isFinite(cfg.chunk.target)) configChunk.target = cfg.chunk.target;
        if (cfg.chunk && Number.isFinite(cfg.chunk.hard)) configChunk.hard = cfg.chunk.hard;

        // Populate model selector
        const modelSel = document.getElementById('model');
        modelSel.replaceChildren();
        backends.forEach(b => {
            const models = modelsByBackend[b.label] || [];
            const badge = `${b.gpu ? ' [gpu]' : ' [cpu]'}${b.instructions ? ' [instructions]' : ''}`;
            if (!models.length) {
                const o = document.createElement('option');
                o.value = b.label;
                o.dataset.model = '';
                o.textContent = `default @ ${b.label}${badge}`;
                modelSel.appendChild(o);
            } else {
                models.forEach(m => {
                    const o = document.createElement('option');
                    o.value = b.label;
                    o.dataset.model = m;
                    o.textContent = `${m} @ ${b.label}${badge}`;
                    modelSel.appendChild(o);
                });
            }
        });

        // (Re)wire listeners once — applyConfig runs once per boot, but guard
        // against stacking handlers if it were ever re-applied.
        if (!modelSel.dataset.wired) {
            modelSel.dataset.wired = '1';
            modelSel.addEventListener('change', () => { updateModelDerived(); saveSelection(); });
            document.getElementById('voice').addEventListener('change', saveSelection);
        }

        // Restore order matters: set the model, rebuild its voice list, then
        // select the saved voice (which only exists in that backend's list).
        const saved = loadSavedSelection();
        restoreModel(saved);
        updateModelDerived();
        restoreVoice(saved);

        if (onPopulated) onPopulated(backends);
}

/**
 * Set the model (and its backend) + voice in the selectors, rebuilding the
 * voice list for the new backend, and persist the selection. The model id is
 * globally unique, so the backend label follows from it. `instruct` is NOT
 * touched — it is a global request-time setting, not part of a block's
 * identity. Returns false when the model isn't present in the current /config
 * (e.g. a stale offline snapshot).
 */
export function selectModelVoice(model, voice) {
    const modelSel = document.getElementById('model');
    let chosen = null;
    for (const o of modelSel.options) {
        if ((o.dataset.model || '') === (model || '')) { chosen = o; break; }
    }
    if (!chosen) return false;
    modelSel.selectedIndex = chosen.index;
    updateModelDerived();   // rebuild voices + instruct visibility + backend info
    const voiceSel = document.getElementById('voice');
    if ([...voiceSel.options].some(o => o.value === (voice || ''))) {
        voiceSel.value = voice || '';
    }
    saveSelection();
    return true;
}
