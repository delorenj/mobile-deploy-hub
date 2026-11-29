---
title: '/status carries signals, computed once per render'
type: 'feature'
baseline_revision: '815df3ad6161b3cb169f39338daaa7ef73cb05ea'
created: '2026-11-28'
status: 'done'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Story 11.6's pure `signals()` exists, but nothing serves it: `/status` and the stream frames carry no starving, pending, away or retire lists, so Holocene would need its own fold to know who is starving (AD-57, AD-41, FR-20, FR-28).

**Approach:** `statusDocument` in `tools/hub-api/routes.mjs` calls `signals(...)` inside the render, at the same instant `checkedAt` that derives `stale`, from the composed `hosts`, the readings cache (served as `GET /resources` serves it), the live Registry records, `ctx.pending.list()`, `remote.stale` and `ctx.policy`, and adds an additive `signals` key. Because every stream frame (`ready`, `status`, `reset`) renders through `statusDocument`, they carry it too.

## Boundaries & Constraints

**Always:**
- Top-level key order: `format, contract, hosts, registry, stale, signals, checked_at`. `contract` stays 1.
- `signals` is computed on every render, never cached (no module/ctx state holds it); same `at` as `stale` and `checked_at`.
- Readings come from `readingsFor(ctx, liveRecords, { at: checkedAt, refresh: false })` (the same function `GET /resources` uses, with its `source: 'host'` overlay for a marked host). `liveRecords` = `registry.resources` with `retirement(record) === null` (stored records).
- `createReadings().read(records, { at, refresh } = {})` gains two optional options: `at` (ms) replaces the cache's own `now()` for that read (live track readings are stamped at it, served ages computed at it); `refresh: false` serves the cache without starting a background probe. Defaults keep today's behaviour for every existing caller (`GET /resources` unchanged).
- Pending: `ctx.pending?.list() ?? []` (a bare `handle()` with no fold serves `[]`).
- A time-only change (a waiter crossing `starving_at`, a reading's `flag_at`/`suggest_at` passing) changes no byte of the document: signals hold only absolute times from `since`, so the change feed's steady compare sends no frame (AD-41, NFR-3).
- Host reachability is never a signal: no entry names a host as such; `stale.<host>` stays its one source.
- The Host Agent's `/status` (a `HostView`) carries no `signals` (AD-50).
- Contract doc: a dated additive note (Story 11.7) and the `Status` field list gains every `signals.*` entry field; `contract.test.mjs`'s `/status` sample fills all four lists so the live answer equals the doc list exactly.
- Node 24 ESM, `node:` builtins only; tests hermetic (`hermetic()`), fakes injected.

**Never:**
- Never start a probe, write an event, or touch the lock dir from the status render (status stays read-only, Story 1.3).
- Never add a timer, cache or threshold literal; never read a threshold outside `signals.mjs`.
- Never change `signals.mjs`'s rules, `pending.mjs`'s fold, the CLI (`hub-device status` is Story 11.8), the Host Agent's routes, `tools/ci/commands/*.mjs`, `lock.mjs`, `sprint-status.yaml`; never cut a release (Story 11.10).

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Quiet hub | no waiters, no readings, no fold | `signals: {starving: [], pending: [], away: [], retire: []}` | none |
| Agent waiter | `adb` Lease ticket `claimant_kind: agent`, since T0 | one `starving` entry, `starving_at` T0+15 min | none |
| Time only | same disk, render at T0+20 min | `signals` deep-equal to the T0 render; feed sends no frame | none |
| Pending fold | `ctx.pending.list()` one entry | copied into `signals.pending` | none |
| Absent runtime phone | cache reading `absent`, `since` S, `source: probe` | `away` (`flag_at` S+30 min) and `retire` (`suggest_at` S+14 d), `view_at` = reading `checked_at` | none |
| Live track reading | track-live `offline` phone | `view_at` equals the render's `at`; two steady renders at one `at` equal | none |
| Marked host | `peers` mark on `mac`, `ios-lane` reading `absent` | no mac `away`/`retire`; mac waiters still `starving`; `stale.mac.unreachable` set | none |
| No fold / no cache | bare `handle()` ctx | `pending: []`; away/retire `[]` | none |
| No refresh | own phone reading stale | render starts no probe (`readings.settled()` resolves with no probe call) | none |
| Host Agent | `GET /status` on the agent | body has no `signals` key | none |

</intent-contract>

## Code Map

- `tools/hub-api/routes.mjs:136-145` -- `readingsFor(ctx, records)`: add `{at, refresh}` options, pass them to `ctx.readings?.read(records, {at, refresh})`, use `at` for the host overlay's `serveReading(..., {now: at})`. `listResources:150-159` keeps calling it with no options.
- `tools/hub-api/routes.mjs:220-259` -- `statusDocument`: header comment (add signals); compute `signals` after `remote`/offline loop; insert key before `checked_at`. `status.test.mjs:191-198` forbids `setInterval|setTimeout|new Map\(\)|let cached` in the slice from `statusDocument` to `// POST /registry/resources: registers` -- keep it so.
- `tools/hub-api/routes.mjs:22` -- `retirement` already imported; add `import { signals as computeSignals } from '../registry/signals.mjs'`.
- `tools/registry/signals.mjs:147-206` -- `signals(views, readings, registry, pending, stale, policy)` (read only; readings may be a Map; registry may be an array).
- `tools/hub-api/readings.mjs:139-166` -- `read(records = [])`: add `{at = now(), refresh = true} = {}`; `if (refresh && needed && inflight === null)`. Update header comment.
- `tools/hub-api/server.mjs:239,253,268` -- `ctx.pending` already set; the feed renders `statusDocument({...ctx, now: () => at, ...})` (read only; comment at :237-238 says "Story 11.7 serves it": update to say it is served).
- `tools/hub-api/changes.mjs:122-145` -- steady compare (read only): why live readings must be stamped at `at`.
- `tools/host-agent/routes.mjs:50-60` -- agent `/status` returns `statusView` (read only; assert no `signals`).
- `tools/hub-api/status.test.mjs:71`, `tools/hub-api/contract.test.mjs:463` -- top-level key lists: add `signals`.
- `tools/hub-api/contract.test.mjs:188-201,243` -- `prepareStatus`: add `claimant_kind: 'agent'` to a waiter ticket, register a runtime phone (POST `/registry/resources` through `handle`), set `ctx.readings` (fake `read` serving `absent`/`probe` with `since`) and `ctx.pending` (fake `list` with one entry incl. `holds`); add an `after` that deletes both so later GET routes in the shared scratch are unaffected.
- `docs/hub-api-contract.md:5-13` (notes) and `:168-250` (`### Status` list) -- add the Story 11.7 note and `signals.*` fields; `signals.pending[].holds.*` open (hold shape is the 11.3 note's).
- `tools/hub-api/changes.test.mjs:618-672` -- `boot`/`withService` harness for a feed test.

## Tasks & Acceptance

**Execution:**
- `tools/hub-api/readings.mjs` -- `read(records, {at, refresh})` options as above; header comment.
- `tools/hub-api/routes.mjs` -- `readingsFor` options; `statusDocument` computes and serves `signals`; header comment.
- `tools/hub-api/server.mjs` -- comment update only.
- `docs/hub-api-contract.md` -- dated additive note (Story 11.7, AD-57/AD-41/AD-50): `signals` key, its four lists, each entry shape and threshold time, computed per render at `checked_at`'s instant, no frame for time-only, Host Agent carries none, `contract` stays 1. `Status` list entries:
  `signals.starving[].host|resource|pool|lock|lease_id|request|since|starving_at`, `signals.starving[].claimant.kind|holder|repo|run`;
  `signals.pending[].host|event_id|at|lock|resource|repo|run|job|holds_more|blocked_by`, `signals.pending[].holds.*`;
  `signals.away[].host|resource|state|since|flag_at|view_at`; `signals.retire[].host|resource|absent_since|suggest_at|view_at`.
- `tools/hub-api/status.test.mjs`, `tools/hub-api/contract.test.mjs` -- key lists and the rich `/status` sample.
- `tools/hub-api/status-signals.test.mjs` (new) -- one test per matrix row (handle()-level with fake `readings`/`pending`/`peers`; real `createReadings` for the `at`/`refresh` options; Host Agent via `tools/host-agent/routes.mjs` handle); a service test through `startHubApi` with a fake watcher: an agent waiter's status frame carries its `starving` entry, then the clock past `starving_at` plus a notify sends no frame.

**Acceptance Criteria:**
- Given `GET /status` on the Hub API, when it answers, then its keys are `format, contract, hosts, registry, stale, signals, checked_at`, `signals` deep-equals `signals(hosts, readingsFor(...), liveRecords, pending.list(), stale, policy)` for that render, and `contract` is 1.
- Given a stream subscriber, when it receives `ready`, `status` or `reset`, then the frame's `status.signals` is present and consistent with that frame's `stale` and `checked_at`.
- Given only time moving past a `starving_at`, when the change feed re-reads, then no `status` frame is sent.
- Given the Host Agent's `GET /status`, when it answers, then the body has no `signals` key.
- Given `node --test tools/hub-api/contract.test.mjs`, when it runs, then the `Status` list equals the live answer exactly with all four lists non-empty.

## Spec Change Log

## Review Triage Log

### 2026-11-28 — Review pass
- verdicts: 20 findings — high 0, medium 1, low 10, false 9, maybe-false 0
- findings:
  - `[low]` `[patch]` Blind: the contract `prepareStatus` comment said later routes of the shared scratch are unaffected, but the registered `status-away` phone stays in the Registry — patched: the comment now says the Resource stays (rev bumped, one more served row, same field list) and only the fake cache and fold are removed.
  - `[low]` `[reject]` Blind: `afterStatus` deletes `ctx.readings`/`ctx.pending` rather than restoring prior values — the contract scratch ctx never has either, so nothing is lost; a save/restore adds code for a state no caller holds.
  - `[false]` `[reject]` Blind: no `/status`-level coverage of the hub-job/unknown-kind/deploy/person/retired/seeded-absent rules — those are `signals.mjs`'s rules, each pinned in `tools/registry/signals.test.mjs` (Story 11.6); the route passes its inputs through unchanged and the matrix rows here pin that wiring.
  - `[false]` `[reject]` Blind: the no-probe control reads a record with no `id` — refuted: the control passes `{id: 's24', name: 's24', kind: 'phone', host: 'linux'}`, whose stored reading is 10 min old (stale at a 60 s limit), so it probes for staleness as claimed.
  - `[false]` `[reject]` Blind: no degradation path when `computeSignals` throws — the policy is always strictly parsed (`loadPolicy`) and the pending list is an in-memory copy; a throw would be a bug that fails loudly, which is correct behaviour.
  - `[low]` `[patch]` Blind: the doc wrote threshold keys as bare `signals.<key>`, which reads like served fields — patched: "the policy's `signals.<key>`" in the note and the three `*_at` bullets, plus a sentence that thresholds are never served.
  - `[low]` `[patch]` Blind: the doc did not state list order (and has no bare `signals` bullet) — patched: the note now states the order of all four lists; a bare `signals` bullet is not added because the doc lists leaf paths and `flatten` never emits a non-leaf.
  - `[low]` `[patch]` Blind: a rewrapped header line in `readings.mjs` ran far past the file's width (the `routes.mjs` "A host's" line is a correct sentence continuation, not a defect) — patched: the `readings.mjs` paragraph is rewrapped.
  - `[false]` `[reject]` Blind: `readingsFor`'s options are untested against a cache without option support, and `GET /resources` probing is untested — every cache is `createReadings` (the Host Agent never calls `readingsFor`), and `GET /resources` still calls it with no options, covered by the existing reachability tests that stayed green.
  - `[false]` `[reject]` Edge: an undefined `ctx.policy` makes `signals()` throw — the service always passes the strictly parsed policy; a missing block is a caller bug that fails loudly (Story 11.6's documented contract).
  - `[false]` `[reject]` Edge: `pending.list()` throws or the fold is unprimed — `list()` copies an in-memory Map and cannot throw on its own; an unprimed fold serving what it has is the fold's documented behaviour (Story 11.4).
  - `[low]` `[reject]` Edge: `ctx.pending.list()` is read after `await statusView`, so the fold could advance between `checkedAt` and the read — pending entries are not time-derived and the feed advances the fold before its own render serially; reading it earlier would only move the skew to the other side.
  - `[false]` `[reject]` Edge: `refresh: false` can leave the readings cache frozen — every request calls `ctx.onRequest()` (`server.mjs:93`), which is `track.ensure()`, so own phones are live on the track socket whenever anyone reads; pushed readings refresh on each push.
  - `[low]` `[patch]` Edge: the registered contract Resource persists across later samples — same root cause as the first Blind row; patched there.
  - `[low]` `[patch]` Edge: the doc's "changes no byte of the document" over-claims (`checked_at` and a track-live `view_at` follow the instant) — patched: reworded to "a document rendered again at the same instant is byte-identical and the feed's steady compare sends no frame for a change only time causes".
  - `[medium]` `[patch]` Verification gap: the `at` pinning of `read(records, {at})` was never observed because every test ran the cache and the render on one clock — patched: a new test builds the cache on a clock at T0+1h and renders at T0, asserting `view_at === checked_at === iso(T0)`, and a cache-level `read([record], {at})` assertion.
  - `[low]` `[reject]` Verification gap (other): the route's `retirement` pre-filter duplicates `signals()`'s own — intentional: it limits the cache read to live records; no output difference.
  - `[false]` `[reject]` Verification gap (other): a `reset` frame is not shown to carry `signals` — the stream route builds its one document for `ready` and `reset` with `statusDocument(ctx)` (`routes.mjs:628`), the same render, and the contract stream test holds every frame's `status` to the `Status` list.
  - `[low]` `[reject]` Intent: the real server's readings cache and pending fold feeding `away`/`pending` are not asserted end to end — `server.mjs:254` puts both on `ctx` and the feed renders `statusDocument`; the service test proves that path for `starving`, and the fold and cache have their own server tests; another end-to-end test adds nothing a defect could hide behind.
  - `[false]` `[reject]` Intent: no `reset` frame is asserted to carry `signals` — same refutation as the verification-gap row above.

## Design Notes

- **Why `refresh: false`.** `/status` has been read-only since Story 1.3; a probe writes `reachability` events, and the change feed renders twice per re-read (once at an old instant). Serving the cache without kicking a probe keeps the render free of side effects; the track socket (opened by any request) and `GET /resources` keep the cache fresh.
- **Why `at` on `read`.** A track-live reading is stamped at the read's clock. Without pinning it to the render's `at`, `view_at` would change on every re-read and a heartbeat touch would become a frame (AD-41). With `at`, the plain and steady renders of one instant agree, and the whole document is as of `checked_at`.
- Example `signals` for one agent waiter since `2026-11-25T10:00:00.000Z`: `{starving: [{host: 'linux', resource: 's26', pool: null, lock: 'adb', lease_id: 'w', request: null, claimant: {kind: 'agent', holder: 'waiter', repo: null, run: null}, since: '2026-11-25T10:00:00.000Z', starving_at: '2026-11-25T10:15:00.000Z'}], pending: [], away: [], retire: []}`.

## Verification

**Commands:**
- `node --test tools/hub-api/status-signals.test.mjs tools/hub-api/status.test.mjs tools/hub-api/contract.test.mjs tools/hub-api/changes.test.mjs tools/hub-api/stream.test.mjs tools/hub-api/readings-since.test.mjs tools/thresholds.test.mjs` -- expected: all pass
- `heavy mise run check` -- expected: actionlint clean, full suite green

## Auto Run Result

**Status: done.** No acceptance criterion needs a human outside the repo, so nothing is owed to an operator. Story 11.8 adds the CLI's Signals section; Story 11.10 ships the release.

**Summary.** `GET /status` now carries an additive `signals` key (`{starving, pending, away, retire}`), computed inside `statusDocument` by Story 11.6's pure `signals()` at the same instant (`checkedAt`) that derives `stale` and `checked_at`, and never cached (AD-57, AD-41, AD-50, FR-20, FR-28). Its inputs are the composed `hosts` (own and pushed views), the readings cache read through `readingsFor` (the `GET /resources` path, with its `source: 'host'` overlay for a marked host) pinned to `checkedAt` and starting no probe, the live Registry records, the pending fold's `list()` and `remote.stale`. Every stream frame (`ready`, `status`, `reset`) renders through the same function, so they carry it too. The readings cache's `read()` gained two optional options: `at` (read the cache as of a given instant, so a track-live reading's `view_at` is the render's instant and the change feed's steady compare stays byte-identical) and `refresh: false` (serve without starting a probe, so `/status` stays read-only). A time-only change (a waiter crossing `starving_at`) sends no frame. The Host Agent's `/status` carries no `signals`. `contract` stays 1.

**Files changed.**
- `tools/hub-api/routes.mjs`: `statusDocument` computes and serves `signals`; `readingsFor` takes `{at, refresh}`.
- `tools/hub-api/readings.mjs`: `read(records, {at, refresh})` options; header comment.
- `tools/hub-api/server.mjs`: comment only (the pending fold is now served).
- `docs/hub-api-contract.md`: dated Story 11.7 additive note (lists, order, threshold times, no frame for time-only, host reachability never a signal, Host Agent carries none) and every `signals.*` field in the `Status` list.
- `tools/hub-api/status-signals.test.mjs` (new): one test per matrix row, a cache-clock-offset test for the `at` pinning, and a service test through `startHubApi` (an agent waiter's frame carries its entry; crossing `starving_at` sends no frame).
- `tools/hub-api/contract.test.mjs`, `tools/hub-api/status.test.mjs`: top-level key lists gain `signals`; the `/status` contract sample fills all four lists.

**Review findings.** 20 findings across 4 layers; every row is in the Review Triage Log.
- 7 patched (1 medium, 6 low): the `at` pinning now observed by a test with a separate cache clock (medium); the doc names thresholds as the policy's keys and says they are never served; the doc states each list's order; the doc's time-only claim reworded to the steady-compare guarantee; the contract sample comment corrected (two rows, one root cause); the `readings.mjs` header rewrapped.
- 0 deferred.
- Rejected: 4 low (restore-vs-delete in `afterStatus`, pending read after the view's await, the intentional live-record pre-filter, one more end-to-end test) and 9 false (exclusion rules already pinned in `signals.test.mjs`, the no-probe control's record does have an id, loud failure on a missing policy or a throwing fold, `GET /resources` options, a frozen cache (every request ensures the track socket), `reset` frames render through `statusDocument` (two rows)).

**Follow-up review: false.** Patched counts: high 0, medium 1, low 6.

**Verification.**
- `node --test tools/hub-api/status-signals.test.mjs tools/hub-api/status.test.mjs tools/hub-api/contract.test.mjs tools/hub-api/changes.test.mjs tools/hub-api/stream.test.mjs tools/hub-api/readings-since.test.mjs tools/thresholds.test.mjs`: 136/136 pass.
- `heavy mise run check`: actionlint clean, full suite 2162/2162 pass. (One earlier run failed once on `tools/device/hub-device.test.mjs:777`, a 50 ms child-kill timing check in untouched code under load; it passed 3/3 alone and the rerun of the full suite was green.)

**Residual risks.**
- With the track socket down (no adb server), the render serves the cache as last read and starts no probe; `GET /resources` still refreshes it. `view_at` shows how old a reading is.
- A pending entry is read after the view's await; a fold advancing in that gap shows up one frame early or late, never lost.
