---
title: '/status carries signals, computed once per render'
type: 'feature'
baseline_revision: '815df3ad6161b3cb169f39338daaa7ef73cb05ea'
created: '2026-11-28'
status: 'in-progress'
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

## Design Notes

- **Why `refresh: false`.** `/status` has been read-only since Story 1.3; a probe writes `reachability` events, and the change feed renders twice per re-read (once at an old instant). Serving the cache without kicking a probe keeps the render free of side effects; the track socket (opened by any request) and `GET /resources` keep the cache fresh.
- **Why `at` on `read`.** A track-live reading is stamped at the read's clock. Without pinning it to the render's `at`, `view_at` would change on every re-read and a heartbeat touch would become a frame (AD-41). With `at`, the plain and steady renders of one instant agree, and the whole document is as of `checked_at`.
- Example `signals` for one agent waiter since `2026-11-25T10:00:00.000Z`: `{starving: [{host: 'linux', resource: 's26', pool: null, lock: 'adb', lease_id: 'w', request: null, claimant: {kind: 'agent', holder: 'waiter', repo: null, run: null}, since: '2026-11-25T10:00:00.000Z', starving_at: '2026-11-25T10:15:00.000Z'}], pending: [], away: [], retire: []}`.

## Verification

**Commands:**
- `node --test tools/hub-api/status-signals.test.mjs tools/hub-api/status.test.mjs tools/hub-api/contract.test.mjs tools/hub-api/changes.test.mjs tools/hub-api/stream.test.mjs tools/hub-api/readings-since.test.mjs tools/thresholds.test.mjs` -- expected: all pass
- `heavy mise run check` -- expected: actionlint clean, full suite green
