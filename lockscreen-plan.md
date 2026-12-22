# Lockscreen & Background Playback — Spec + Implementation Plan

Branch: `feat/lockscreen-playback`
Status: **PLAN APPROVED FOR IMPLEMENTATION** — decision points D1–D6 below carry
PROPOSED defaults; implementation may proceed on the defaults, and every deviation
must be recorded in this file before merge.

This document is the **requirements spec** the implementation will be reviewed
against when done (see "How to review when done"). It was produced by reviewing
the actual code (all `file:line` references verified 2026-12-22) and by evaluating
the SDK `ajaxsys/pwa-audio-player@1.2.1` (cloned to /tmp, source + dist + tests
read; see "Provenance").

## 1. Motivation — two user-reported, code-verified defects

Reported symptoms on iOS (lockscreen / backgrounded app):

1. **"Forward does not work outside current play."**
2. **"Play after stop on the block [lock] screen."**

Root causes found in `tts-ui/static/`:

| # | Cause | Location | Effect |
|---|---|---|---|
| C1 | No `navigator.mediaSession` integration anywhere (zero hits in `static/*.js`) | — | Lockscreen/Control Center shows a generic entry with bare ▶/⏸ only: no ⏮/⏭, no scrubber, no metadata beyond `document.title` (`render.js` `syncTitle` is the only surface today) |
| C2 | `play()` rejections swallowed | `playback.js:60` (`_startAudioAt`), `playback.js:164` (`resume`) | A chunk ending while locked, with the next chunk not yet materialized, creates an async fetch gap; iOS then rejects `play()` (NotAllowedError). The `.catch` logs to an unread console — UI keeps showing "playing", audio is dead. **Silent stall** |
| C3 | Every pause is a native `player.pause()` | `playback.js` `pause()` | Paused >~15 s while locked, iOS evicts the CoreAudio decoder slot; lockscreen ▶ then gives fake progress and no audio (the "freeze-lock" deadlock) |
| C4 | No defined behavior for lockscreen ▶ after the session reached `finished` | `state.js` `CHUNK_ENDED` | ▶ acts on an ended media element — undefined/no-op |

Additional fact shaping the design: **the app has no time model at all** (no
`timeupdate`/`loadedmetadata` listeners anywhere; the play bar is
character-proportional — `progressBar.js:36 playFraction`). The lockscreen
timeline is therefore new code, built on the app's existing estimation convention
`SPEECH_RATE = 15` chars/sec (`state.js:22`, also used for the `~N s` row estimates).

## 2. Provenance — what was reviewed, why port-not-adopt

`ajaxsys/pwa-audio-player@1.2.1` (MIT-declared, **no LICENSE file** in repo or
tarball; 1 contributor, ~5 weeks old at review). Its transferable IP is not the
playlist layer (our `playback.js` already implements its semantics: auto-advance,
hole-skip, seek-to-index are 1:1) but:

- the **iOS audio-session state machine** — silent-hold keep-alive, triple-lock
  lockscreen masking, AirPods pause→resume flip-flop, inactivity hard-pause;
- **lockscreen-as-second-UI lessons** — `setPositionState` flooding resets
  lockscreen controls (throttle it); async fetch gaps invalidate the iOS user
  gesture chain (background track-switch stalls); interruption probe-resume
  schedule `[1, 2.2, 3.8, 5.8, 8.5, 12, 16, 22, 30] s`.

Why the npm package is **not** adopted (interface mismatches, all verified):

1. Its player requires eager `Track.src`; our chunk blob URLs materialize lazily
   (`playback.js:183`) — feeding it would duplicate pump decisions that AGENTS.md
   pins to `playback.js`/`chunkedPlayback.js`.
2. Its flagship silent-hold **refuses `blob:` sources** (`keepAlive.ts` handlePause
   guard) — every TTS chunk is a `blob:` URL, so the feature we want never
   activates unpatched.
3. No cross-track global timeline — per-track position only.
4. Its CacheStorage/URL-keyed cache modules would fork the documented IndexedDB
   span-keyed storage contract (AGENTS.md "Storage contract").
5. No LICENSE file → npm adoption legally unsafe.

Port result: ~3 focused modules, ~750 LoC + tests, zero dependencies, documented
provenance. (The SDK *would* fit natively if a full-file "saved audiobooks" shelf
ever materializes — `app.js` download-merge path — noted here for the future.)

Transferable evaluation lessons (for the next dependency decision):

- Evaluate against **interface assumptions**, not feature lists — the SDK's
  demo matches its README; our data model (lazily materialized blob URLs)
  does not.
- Grep "generic" libraries for extraction provenance before trusting them —
  this SDK shipped NetEase strings and `/v3/stream` route patterns inside
  "universal" code.
- A missing LICENSE file is a hard stop even when `package.json` declares MIT.

## 3. Non-goals (hard constraints — reviewer verifies these diffs are EMPTY)

- `state.js` reducer: **no changes** (invariants I1–I4, actions, and the
  documented chunk model stay as-is).
- Storage contract: **no changes** to `audioCache.js`, `cacheLookup.js`,
  `variantPick.js`, `library.js`, `#failsafe` behavior.
- `settingsPin.js` fingerprint: **no changes** (pin stays backend/model/voice/
  instruct; new toggles must NOT enter it).
- `server.py`, endpoints, container files: **no changes**.
- No new runtime dependency; no import of the SDK or any external URL.
- Non-iOS platforms: behavior unchanged except the mediaSession surfacing (W1).

## 4. Requirements

Each REQ is the review unit. Acceptance for every REQ = its unit test(s) green
AND the on-device protocol step(s) in §7 passing.

### REQ-1 — Lockscreen surface (fixes C1)
While a chunked session is active (`mode === 'play'`, `playIdx >= 0`), the
lockscreen/Control Center shows and drives:

- Metadata: title = `deriveTitle` of the current chunk's text (reuse `navTitle.js`,
  already pure + tested); artist = `chunk i/N`; album = `model · voice`;
  artwork = `/icons/icon-512.png`. No third-party fallback strings (the SDK's
  `网易云音乐`/`/favicon.png` defaults are explicitly NOT ported).
- Actions: `play`→resume, `pause`→pause, `previoustrack`/`nexttrack`→
  `goToChunk(playIdx ∓ 1)` **following the retarget rule** (`app.js:345` —
  target not downloaded or before pump start → `seekChunked`, else `playAt`),
  `seekto`→REQ-3. `seekbackward`/`seekforward` stay unregistered (default).
- REQ-1a: handlers are closures injected from `app.js` (app.js is the module-graph
  root; importing back from it would cycle). Audio decisions remain owned by
  `playback.js` — the new module routes, never decides.
- REQ-1b: `setPositionState` updates on chunk boundaries and at most ~1/s —
  never per-`timeupdate` (SDK lesson: flooding resets lockscreen controls).

### REQ-2 — Estimated timeline (new, pure)
Lockscreen position/duration use a character-estimated scale consistent with the
in-app bar (`playFraction` is char-proportional) and the existing `~N s` estimates:

- `duration = totalChars / SPEECH_RATE` seconds;
- `position = charsBefore(playIdx) + chars[playIdx] · (currentTime / player.duration)`,
  all divided by `SPEECH_RATE`;
- `playbackRate` passed to `setPositionState` stays `1` (the timeline is the app's
  own scale; the speed button must not distort it).

Two pure helpers, unit-tested, DOM-free: `timelineOf(chunks, playIdx, t, dur)` and
`chunkAt(chunks, globalSec)` (inverse mapping for REQ-3).

### REQ-3 — Scrubber seek (lockscreen `seekto`)
`seekto(globalSec)` → `chunkAt` → `(idx, intra-chunk fraction)`:

- target downloaded → jump with an **offset**: `_startAudioAt(idx, offsetSec)` —
  a new optional parameter on `playback.js`'s `_startAudioAt` (applied on
  `loadedmetadata`/after play starts). This is the only signature change to
  playback.js's internal API.
- target not downloaded → existing `seekChunked` retarget; the offset is applied
  when the chunk's audio arrives (pending-offset, cleared on any retarget).
- seek while holding (REQ-4) → exit hold, then the above.

### REQ-4 — iOS silent-hold keep-alive (fixes C3)
On iOS (platform detection ported from the SDK, incl. the iPad
`MacIntel && maxTouchPoints > 1` case), gated by a Settings toggle
(`keepLockscreenAlive`, default **ON**, see D4):

- `pause()` while a chunk is playing does **not** call `player.pause()`. It saves
  `{playIdx, src, currentTime}`, sets `onended = null`, swaps `src` to a generated
  2-second silent WAV blob (page-lifetime cached, `loop = true`) and keeps the
  element playing — preserving the CoreAudio decoder slot.
- Triple-lock while holding: `mediaSession.playbackState = 'paused'`, metadata
  pinned, `setPositionState` frozen at the saved position (W1 provides
  `holdPosition()`).
- `resume()` restores `src`, seeks to the saved time, plays. Inactivity timeout
  (default 5 min) → real `player.pause()` (battery); after that, resume takes the
  normal path.
- AirPods flip-flop: a `pause` mediaSession action **while holding** = resume.
- REQ-4a: every element listener in `playback.js init()` (`playback.js:38,41`) is
  guarded by `isHolding()` — the hold's own `playing` event must not flip
  `SET_PAUSED`.
- REQ-4b: the silent blob URL is **never revoked**; `_stopAudio`
  (`playback.js:66`) must exempt it.
- REQ-4c: hold state is exited before any chunk-URL revocation path runs:
  `stopAll()`, `beginChunked()` (`playback.js:247`), `resetToInput()`
  (`app.js:266`), plus `seekChunked()`, `retargetSession()` and session
  `finished` (the last three added by the §12 pre-mortem, FS-4). Tested as an
  invariant: **the held chunk URL is never revoked**.
- REQ-4d: the inactivity timeout is measured on the **audio clock**, not
  `setTimeout` — background iOS suspends timers, but the silent loop keeps
  firing `timeupdate`; the hard-pause check rides those events (`setTimeout`
  stays as a foreground-only fallback). Added by the §12 pre-mortem (FS-5).
- REQ-4e: the AirPods flip-flop applies only to mediaSession `pause` actions
  while holding **and** no in-app pause intent is flagged — the lockscreen's
  own button sends `play` during hold (playbackState is masked 'paused'), so
  scoping keeps genuine accessory pauses (car stereo, watch) working. Added
  by the §12 pre-mortem (FS-3).
- UI masking: hold dispatches `SET_PAUSED true` → `render.js:78` shows the play
  icon; no new state field.

### REQ-5 — No swallowed play rejections; interruption recovery (fixes C2)
- `_startAudioAt` (`playback.js:60`) and `resume` (`playback.js:164`) classify
  rejections: `AbortError` → ignore; `NotAllowedError`/unexpected pause while
  the user did not pause → probe-resume schedule
  `[1, 2.2, 3.8, 5.8, 8.5, 12, 16, 22, 30] s` (SDK's distilled schedule), then
  give up with a **visible status** (never a silent stall); other errors → the
  existing failure path.
- An intentional-pause flag distinguishes user/programmatic pauses from
  OS-initiated ones (call/Siri/route change) in the `pause` element listener.
- Honest limit recorded: if generation lags playback, a background gap can still
  stall — REQ-5 makes it recover visibly instead of silently; it does not make
  generation faster.

### REQ-6 — Lockscreen ▶ after `finished` (fixes C4) — see D3
PROPOSED: `play` action while `finished` → restart from chunk 0 (replay semantics,
mirroring library replay). A dead ▶ on the lockscreen is the same defect class
the user reported; no-op is rejected unless D3 decides otherwise.

## 5. Work packages

Sequencing: W1 → W2 → W3. Each lands as its own commit(s) with tests green.

### W1 — `static/mediaSession.js` (~300 LoC + `mediaSession.test.mjs`)
- New module owning `navigator.mediaSession` only; wired from `app.js` with
  injected closures (REQ-1a). Attaches its own element listeners for
  `timeupdate`/`loadedmetadata` (position + current-chunk duration) — this is why
  no other file needs time listeners.
- Timeline helpers pure + unit-tested (REQ-2); routing tested against a stub
  `mediaSession` (node --test, repo style).
- Keeps `seekto` registered; SDK's `enforceTrackNavigation` default (nulling
  seek handlers) is deliberately NOT ported — scrubbing long text is the primary
  interaction.
- NetEase-clone strings NOT ported (see REQ-1).

### W2 — `static/keepAlive.js` (~350 LoC + `keepAlive.test.mjs`)
- Port of the SDK's `SilentHoldKeeper` + `silentWav` with the changes: blob
  sources allowed (guard dropped — our URLs live for the session,
  `playback.js:66` comment states the invariant), platform gate, toggle, 5-min
  hard pause, flip-flop, exit-before-revoke (REQ-4c).
- Tests port the SDK's mock-audio approach (`mockEnv.js`): enter-hold swaps src
  without `pause()`, resume restores + seeks, timeout → hard pause, flip-flop,
  guards.
- Settings plumbing: `settings.js DEFAULTS` key `keepLockscreenAlive: true`;
  `app.js:41` wiring list += the key; checkbox in `index.html` settings panel.
  NOT in the pin (§3).

### W3 — `static/interruption.js` (~120 LoC + `interruption.test.mjs`)
- Intentional-pause flag + probe-resume schedule with an injectable scheduler
  (unit-testable without real timers).
- Integration: `playback.js` pause listener + the two `play()` catch sites
  (`:60`, `:164`) route through it (REQ-5).

## 6. Decision points

| # | Question | PROPOSED default | Status |
|---|---|---|---|
| D1 | "Play after stop" mechanism on the reporter's device: C3 (pause >15 s eviction), C4 (finished), or both | Assume both; C3 and C4 both fixed | open — confirm on device |
| D2 | Timeline scale | Char-estimated (REQ-2); measured-seconds rejected (jumpy, more state) | proposed |
| D3 | Lockscreen ▶ when `finished` | Restart from chunk 0 (REQ-6) | proposed |
| D4 | Keep-alive default | Toggle ON for iOS; 5-min hard pause; OFF behaves as today | proposed |
| D5 | W3 in v1 | Yes — it is the fix for C2 | proposed |
| D6 | Unexpected-`pause` auto-resume scope (W3) | Probe-resume only while the page is visible; background unexpected pauses surface a status and resume on next foreground. Auto-advance `play()` rejections (C2) retry in background regardless — no pause event involved | proposed — added by §12 pre-mortem (FS-2) |

Rules: implementation proceeds on PROPOSED defaults. Any deviation or on-device
finding updates this table (and the affected REQ) **in the same commit** as the
code change, so the spec never drifts from the implementation.

## 7. Acceptance

### Unit / repo
- New: `mediaSession.test.mjs`, `keepAlive.test.mjs`, `interruption.test.mjs`
  (node --test; pure helpers DOM-free, following `navTitle.js` style).
- Existing suite stays green, including:
  - `precache.test.mjs` — requires `STATIC_ASSETS` += the 3 new modules
    (it scans every non-sw `.js` for `from './x'`; `.test.mjs` files are exempt);
  - `sw-cache.test.mjs` — reads the `CACHE` name dynamically; the
    `v18 → v19` bump is safe.

### On-device protocol (iPhone Safari + installed PWA; adapted from the SDK's)
1. Play, lock screen → lockscreen card shows title/artwork; ⏮ ⏭ present
   (REQ-1).
2. Pause on lockscreen, wait ≥30 s (deep sleep), press ▶ → audio resumes
   instantly at the saved position, artwork pinned (REQ-4; the reported
   "play after stop" bug).
3. Locked, let a chunk end → next chunk continues unattended; any stall is
   visible in status, never silent (REQ-5; the reported "forward" bug).
4. ⏭ mid-chunk on lockscreen → next chunk plays (REQ-1).
5. Drag the scrubber → lands in the right chunk at the right offset (REQ-3).
6. Pause >5 min → hard pause fires; ▶ afterwards resumes via the normal path
   (REQ-4).
7. Settings toggle OFF → behavior degrades exactly to today's (REQ-4/D4).
8. Session `finished`, lockscreen ▶ → restarts from chunk 0 (REQ-6/D3).

## 8. Repo-convention checklist (enforced by tests or AGENTS.md)

- [x] `sw.js`: `CACHE` `'tts-ui-v18'` → `'tts-ui-v19'`; `STATIC_ASSETS` += 
      `'/mediaSession.js'`, `'/keepAlive.js'`, `'/interruption.js'`
      (`sw.js:14` today). — W1: v19 bumped **once for the branch**; W2
      appended `keepAlive.js`, W3 appended `interruption.js`, without further
      bumps (any sw.js content change re-runs install → addAll refreshes the
      same cache).
- [x] `playback.js` build marker `v8-chunked` → `v9-seek-offset` (W1) →
      `v10-hold` (W2) → `v11-recovery` (W3) (`playback.js:15`).
- [x] `AGENTS.md`: `mediaSession.js` row added to the UI-modules table;
      stale SW note fixed (`v16` → `v19`). — keepAlive/interruption rows land
      with W2/W3.
- [x] `settings.js DEFAULTS` (`keepLockscreenAlive: true`, D4) + app.js wiring
      + `index.html` checkbox (W2).
- [x] No other file touched (see §3 non-goals) — verified via the §9 greps
      in the W1 commit.

## 9. How to review when done

Two axes (matches the repo's code-review practice):

1. **Standards** — AGENTS.md rules: single-owner audio decisions stay in
   `playback.js`; every local import precached; SW cache bumped with the change;
   storage contract untouched; comments explain *why*.
2. **Spec** — this file: REQ-1…REQ-6 verified one by one against the diff and
   §7; non-goals (§3) verified by **empty diffs** in: `state.js`,
   `settingsPin.js`, `audioCache.js`, `cacheLookup.js`, `variantPick.js`,
   `library.js`, `server.py`, `unified/`, `pod/`.

Reviewer fast-path greps:
- `git diff main -- state.js settingsPin.js audioCache.js cacheLookup.js variantPick.js library.js tts-ui/server.py` → must be empty.
- `grep -rn "mediaSession" tts-ui/static/*.js` → only `mediaSession.js` + `app.js` wiring.
- `grep -n "revokeObjectURL" tts-ui/static/playback.js` → silent-URL exemption present.
- `node --no-warnings` over `tts-ui/**/*.test.mjs` (repo `npm test`) → green.

## 10. Progress log

| Stage | State |
|---|---|
| Plan written, branch created | done (this commit) |
| W1 mediaSession.js | done — code + 11 unit tests (REQ-1/2/3/6); §7 steps 1/4/5 on device pending |
| W2 keepAlive.js | done — code + 15 unit tests (REQ-4a–e); **T-1 open: §7 steps 2/3/6 on device gate the merge to main** |
| W3 interruption.js | done — module + 16 tests (REQ-5, D6); **branch code complete — only §7 device protocol, §9 review and the merge gates remain** |
| On-device protocol §7 | pending |
| D1–D6 confirmed | pending (D1 needs the device) |
| Release-notes + pre-mortem drafts (§11–§12) | done (this commit) |

## 11. Release notes — DRAFT (spec-first)

Written before implementation **on purpose**: the release surface is part of the
reviewable contract. Every bullet cites its REQ; a bullet ships only if its REQ
ships, and the merge review deletes or amends bullets that did not make it.
Final copy for `CHANGELOG`/release notes is cut from here after §7 passes.

### feat/lockscreen-playback — Lockscreen & background playback

**Added**

- **System media controls (all platforms).** While a session plays, the
  lockscreen / Control Center / hardware-media-key surface shows the text's
  title, `chunk i/N`, model · voice and the app icon. ⏮/⏭ jump to the
  previous/next chunk; ▶/⏸ drive the session. This surface previously did not
  exist at all — only the browser tab title reached it. *(REQ-1)*
- **Scrubber (all platforms).** Drag to any point of the text; lands in the
  right chunk at the right offset, on the same character-estimated scale as
  the in-app `~N s` figures. *(REQ-2, REQ-3)*
- **Pause that survives iOS power saving.** Pausing (lockscreen, AirPods,
  Control Center) no longer surrenders the audio decoder — resume is instant
  and at the exact position, even after the phone has been locked for minutes.
  After 5 idle minutes the app falls back to a real pause to save battery.
  Settings → "Keep lockscreen audio alive" (default on, iOS only; OFF restores
  the previous behavior). *(REQ-4)*
- **Interruption auto-recovery (all platforms).** A call, navigation prompt or
  Siri no longer leaves playback silently stuck: foreground interruptions
  resume automatically; after a call, playback resumes when you return to the
  app — nothing keeps pretending to play while dead. *(REQ-5, D6)*

**Fixed**

- **Silent background stalls** — one of the two reported defects ("forward
  does not work outside current play"). Advancing to the next chunk while the
  screen was locked could fail invisibly: the UI kept showing "playing" with
  no audio and no error. Play failures are now classified, surfaced and
  retried. *(REQ-5)*
- **"Play after stop on the lock screen"** — the other reported defect.
  Resuming after a pause of more than ~15 s while locked produced moving
  progress and silence (iOS evicted the audio decoder). Fixed by the
  keep-alive above. *(REQ-4)*
- **Lockscreen ▶ after the text finished** now restarts from the first chunk
  instead of doing nothing. *(REQ-6)*
- Swallowed `play()` rejections in resume (same silent-failure class as the
  stall) are surfaced and classified. *(REQ-5)*

**Internal**

- New zero-dependency modules `mediaSession.js` / `keepAlive.js` /
  `interruption.js` (~750 LoC). Lessons ported from the reviewed
  `pwa-audio-player` SDK rather than adopting it (§2). SW shell cache
  `v18 → v19`; offline clients self-update on next launch. `playback.js`
  remains the single owner of audio decisions; the state reducer, audio-cache
  store and request fingerprint are untouched (verified at review time via
  the §9 empty-diff greps).

No user action needed on upgrade — the PWA updates itself.

## 12. Pre-mortem — DRAFT (prospective; re-run at merge)

**Premise (Klein-style pre-mortem).** It is a few weeks after this branch
shipped. Looking back, the release was a mistake — parts got reverted, or
users hit regressions worse than the bugs it fixed. Working backwards from
that imagined failure, these are the stories we consider plausible **today**,
each with mechanism, early warning, and a pre-committed response. Three
stories exposed spec gaps while writing this section and already changed the
document (REQ-4c/4d/4e, D6) — that is the exercise doing its job.

### Failure stories (ranked by expected damage)

**FS-1 — "Shipped unverified; the reported bug came back."**
D1 was still open at merge (no device run) and the reporter's actual
mechanism was C4 while we only hard-tested C3 — or vice versa. The user sees
a "fixed" label and a still-broken phone. *Early warning:* progress log shows
"on-device protocol: pending" at merge time. *Response:* T-1 — W2 does not
merge without §7 steps 2/3/6; W1/W3 may merge ahead (platform-neutral,
reversible).

**FS-2 — "Audio came back by itself — through the speakers."**
W3 classifies any un-flagged `pause` as an interruption. Unplugging
headphones is an OS auto-pause, not user intent; probe-resume then restarts
playback aloud in a quiet room. *Early warning:* any "resumed on its own"
report. *Response:* D6 — probe-resume only while the page is visible;
background unexpected pauses surface a status and resume on next foreground.

**FS-3 — "Can't pause from the car / watch."**
The AirPods flip-flop inverts every mediaSession `pause` arriving during
hold — including genuine accessory pauses. *Early warning:* "pause turns
into play" reports. *Response:* REQ-4e — flip-flop only when no in-app pause
intent is flagged (the lockscreen's own button sends `play` during hold,
since playbackState is masked paused).

**FS-4 — "Resume restored a revoked URL: silence with moving progress."**
A reset path we failed to enumerate (seek or retarget while holding) revokes
the held chunk's blob URL; exit-hold restores a dead src. The reported bug
returns in a new costume — intermittent and device-only, so foreground
tests never see it. *Early warning:* none in foreground — that is the trap.
*Response:* REQ-4c extended to all six reset paths, tested as an invariant
(the held URL is never revoked).

**FS-5 — "'Paused' TTS drained my battery overnight."**
The 5-minute hard-pause is a `setTimeout` — background iOS suspends timers,
so the silent loop runs for hours with the screen off. *Early warning:* §7
step 6 fails, or the battery observation looks bad. *Response:* REQ-4d —
measure the timeout on the **audio clock**: the silent loop keeps firing
`timeupdate` in the background; ride those events (the drift-free technique
the SDK's `SleepTimerController` exists for). `setTimeout` remains a
foreground-only fallback.

**FS-6 — "An iOS update broke the trick."**
Silent-hold depends on undocumented WebKit/CoreAudio behavior; an iOS
release changes eviction or muting — resume goes silent again, or the 2 s
loop becomes faintly audible. *Early warning:* a report cluster ("resume is
silent" / "I hear a click") right after an iOS update. *Response:* D4 is one
commit to flip OFF; standing watch — re-run §7 after every major iOS
release (T-4).

**FS-7 — "The scrubber lies on voice X."**
`SPEECH_RATE = 15` is one voice's rate. On a slow voice the estimated
timeline is systematically off; scrubbing lands far from where the user
aimed. Not a correctness bug (the within-chunk offset uses the measured
`player.duration`), but a trust bug. *Early warning:* §7 step 5 lands grossly
off on a non-default voice. *Response:* accept for v1 — the in-app `~N s`
estimates share the convention; upgrade path recorded (T-6: fold measured
durations into the timeline later).

**FS-8 — "Spec drift through 'small' additions."**
Under implementation pressure a tiny field lands in `state.js` or the pin;
the §9 greps get skipped; the plan's guarantees evaporate silently.
*Early warning:* ANY diff in the §3 files. *Response:* T-5 — §9 grep output
is pasted verbatim into the merge review; empty diffs or no merge.

### Tripwires — pre-committed responses

| # | Observed condition | Response (pre-committed) |
|---|---|---|
| T-1 | §7 steps 2/3/6 not passed on device | W2 blocked — or ships dark: D4 default OFF |
| T-2 | any "pause became resume" report | flip D4 default OFF next release |
| T-3 | battery complaint during hold | hard-pause 5 min → 60 s (one constant), else D4 OFF |
| T-4 | every major iOS release | re-run §7 (standing watch) |
| T-5 | merge review | §9 greps pasted verbatim; empty §3 diffs or no merge |
| T-6 | scrubber complaints on a specific voice | schedule the measured-durations timeline (FS-7 upgrade) |

### Verification gates at merge (replaces the former postmortem checklist)

- [ ] §7 steps 2, 3 and 6 passed on the reporter's iPhone (closes **D1**) —
      hard gate for W2.
- [ ] Battery draw observed during a 5-minute hold (FS-5 / REQ-4d).
- [x] No-revocation invariant unit test green (FS-4 / REQ-4c).
- [ ] W3 stall recovery observed or measured, before/after (REQ-5 honest-limit
      note).
- [ ] D2–D6 deviations recorded per §6, in the same commits as the code.
- [ ] Pre-mortem re-run with implementation knowledge; new stories appended
      here, spec gaps folded back into the REQs as these three were.

### Realized stories (appended per Part B as device testing finds them)

**FS-9 — the hold eats the session's future** *(realized on device, W2)*.
`tryEnterHold` nulls `onended` so the silent loop cannot chain-advance the
session — correct while held. But `resumeFromHold`/`_hardPause` never
restored it: after ONE pause→▶ cycle the chunk's `ended` event fired into a
null handler — no advance, no error, "stuck with a single chunk". Found by
the reporter's case split (untouched background advance worked;
pause→play→end did not). The fix saves the handler on entry and restores it
on both resume paths (red→green: `keepAlive.test.mjs` ×2,
`playback-hold.test.mjs` ×1). Lesson for the module-review checklist: a
state machine that swaps an element wholesale must treat EVERY piece of
element state it touches (src, loop, onended) as saved-and-restored, not
just the ones the happy path reads back.
