---
title: 'Story 12.1: The demand sample is defined once'
type: 'feature'
created: '2026-11-29'
status: 'done'
baseline_revision: '27735baa9fa00250297cdf88638f426a8ba48ea7'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-12-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Every Capacity figure (Epic 12) needs one definition of demand: which Event Log lines are arrivals, how they end, which Holds are excluded but still occupy a device, and which Resources a Pool had at the window's end. Without one builder, the replay, the model and the route would each fold events differently (AD-52, FR-19).

**Approach:** Add `tools/hub-api/capacity-fold.mjs`, a pure builder that turns Event Log entries (the `openReader` entry shape `{host, month, offset, event}`) plus the current Registry into per-target trace records `{host, key, class, member, arrival_ms, deadline_ms, start_ms, end_ms, outcome, hold_ms}`, excluded counts, membership as of `to`, and method notes. Story 12.2 adds the incremental reader, memo and side products around it; `capacity.mjs` (12.3) reads only these records.

## Boundaries & Constraints

**Always:**
- An arrival is one Hold request by a `deploy`, `agent` or `person` Claimant. Its arrival time is the `request` event's `ts`, patience `deadline_at − arrival`, outcome the first terminal event (`acquire`, `timeout`, `cancel`, `prune`) for its id (`request` field, else `lease_id`); later terminals for a settled id are ignored (the Pool double-ending) until a new `request` reopens the id.
- A job wait (no id) joins its terminal by `(host, lock, claimant.repo, claimant.run, claimant.attempt, claimant.job)`.
- An `acquire` with no open or settled arrival for its id/tuple is a no-wait take: arrival at its `ts`, `deadline_ms = arrival_ms`, served, wait 0. `person` Leases are demand.
- Any `timeout` is abandonment. No terminal before `to` → outcome `censored` (wait derivable from `arrival_ms`, `deadline_ms` and `to`).
- Pinned: a lock-level request (no `pool`). Flexible: a Pool request (`pool` set). A `match:` request is flexible for a Pool only when `match()` of its query over the membership registry equals that Pool's member set; otherwise it is `excluded.match` for any Pool whose members it overlaps.
- Resource target: every arrival whose outcome (or, while censored, whose request) is on its lock(s), Pool requests included, all `pinned`.
- Exclusions (listed with counts, precedence `internal`, `hub_job`, `smoke`, `admin`, then target-level `match`): `internal` = the `emulator` gate lock; `hub_job` = `claimant.kind === 'hub-job'`; `smoke` = holder containing `smoke-` or equal to `hosts:smoke`, or a lock/Resource id containing `smoke-`; `admin` = `for_ms` or hold time over `capacity.admin_hold_min` minutes (never `--no-connect`/lock-only).
- Fixed blocks (`class: 'fixed'`) at logged times on a target lane: hub-job and admin Holds (outcome `hub-job`/`admin`) and reservation grace spans (outcome `grace`, `[grace_started_at, min(grace_started_at + grace_ms, reservation end, to)]`). The gate lock occupies no lane, so internal arrivals add no block.
- Holds pair acquire → `release`/`reclaim`/`force-release` per `(host, lock)` (one open Hold per lock, as `foldHold`); `end_ms = start + held_ms` (a `reclaim` cut back to `last_alive_at`); a Hold never closed ends at the next acquire on its lock, its Lease `expires_at` (updated by `extend`), or `to`, whichever is first. Nothing at or after `to` is read (SM-5).
- Membership as of `to`: `match()` over records with `created_at ≤ to` (records without `created_at`, or stamped with the Registry's earliest `created_at` — the first-creation seed — count from the log start) and `retired_at` null or after `to` (cleared before `match()`), smoke ids dropped, current Pool list. A gate Pool's members are its gate Resource and its `c` is the caller-supplied `emulatorSize` (hostPool).
- Pure module: no I/O, clock, env or random; it imports only `match`/`parseQuery` (`match.mjs`) and `resourceOf` (`lock.mjs`).

**Never:** read `/pools` or the in-memory `since`; reuse the ETA's claimant-kind filter; judge admin by `--no-connect`; add a timer, a reader, the memo, `starved`/`pending` side products (12.2) or any replay/statistic (12.3+); write an event or registry file; change any existing module's behaviour.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Job wait | `request` then `acquire` (same job tuple) then `release` on `adb` | one pinned record, member `s26`, `start_ms` = acquire ts, hold from `held_ms` | — |
| Pool double-ending | Pool `request` (lock null), member `acquire`+`release` tagged `request`, Pool `timeout` same id | one flexible record, outcome `acquire`; the later timeout ignored | — |
| No-wait take | lone Lease `acquire`, `claimant.kind: person` | arrival at acquire ts, wait 0, served | — |
| Censored | `request` with no terminal before `to` | outcome `censored`, `start/end/hold` null | — |
| Reclaim | job held, `reclaim` with `last_alive_at` | `end_ms = last_alive_at` | — |
| Exclusions | hub-job wait, gate request, smoke holder, Lease `for_ms` > 240 min | counted in `excluded.*`; hub-job/admin Holds become fixed blocks | — |
| Membership at `to` | runtime phone created after `to`; one retired after `to` | first absent, second present; `c` counts | `HUB_NO_MATCH`/cross-host → `members: []`, `c: 0` |
| Resource target | Pool request served on `s24` | in target `s24` as pinned, `flexible` 0 | — |

</intent-contract>

## Code Map

- `tools/hub-api/utilisation.mjs` -- template module (I/O half); 12.1 adds only the pure builder beside it.
- `tools/ci/lib/lock.mjs:162` `eventOf` -- every event's shape: `lock`, `resource`, `hold_kind`, `claimant{kind,holder,repo,run,attempt,job}`, `lease_id`, `for_ms`, `expires_at`, `deadline_at`, `waited_ms`, `held_ms`, `reason`, `last_alive_at`; Pool events add `pool`, `request`.
- `tools/ci/lib/lock.mjs:1228` `poolRequest` -- Pool-level `request` (lock null, `request` = `lease_id` = id); settle writes Pool-level `timeout`/`cancel`. `:1416`/`:1793` member acquire tagged `pool`+`request`. `:1455` `pool-duplicate` release.
- `tools/ci/lib/lock.mjs:1539/1612` job `request`/`acquire`; `:1723` Lease request skipped when `tryOnly`; `:808` ticket `prune` (pool tickets carry `pool`,`request`); `:324` `release`/`reclaim` (`last_alive_at`); `:2090` `extend`; `:883` reservation fields (`hold_kind: 'reservation'`, `run_key`, `grace_started_at`, `grace_ms`); `:1049` `grace`.
- `tools/ci/lib/lock.mjs:63` `resourceOf` -- lock → Resource id (`adb`→`s26`, `mac-ios`→`ios-lane`, `emulator`/`emulator-N`→`emulator`, `res-*`→itself).
- `tools/device/emulator.mjs:556-583` -- emulator flow: Pool request, gate Lease on `emulator` with the same id (internal), slot `acquireLease(emulator-k, {pool: tag})`.
- `tools/registry/match.mjs:102` `match(registry, {pool}|{query}, policy)` -- the one matcher; throws on gate Pools, `HUB_NO_MATCH`, `HUB_POOL_CROSS_HOST`; `parseQuery` (:16) parses `match:<canonical>`.
- `tools/registry/history.mjs:270` `foldHold` -- precedent for one open Hold per lock and late closes.
- `tools/registry/seed.mjs:94` `reseed` -- first creation stamps every record with one `created_at`; later records get their own.
- `tools/ci/policy.json:62` -- `capacity.admin_hold_min` 240, `capacity.warmup_h` 24.
- `tools/hub-api/history.mjs:53` `openReader` -- entry `{host (key), month, offset, id, event, ts}`, per-host log order.
- `tools/deploy-path.test.mjs:16` -- `tools/hub-api/` already forbidden in the deploy path; no edit.

## Tasks & Acceptance

**Execution:**
- `tools/hub-api/capacity-fold.mjs` -- create: export `CAPACITY_NOTES`, `membersAt(registry, to, {policy, emulatorSize})` (target descriptors `{target:{kind,id,host}, members, lanes, c, locks}`) and `buildSample(entries, {registry, window:{from,to}, policy, emulatorSize, target})` → `{targets:[{target, members, lanes, c, trace, excluded, notes}]}` per the rules above -- the one demand definition.
- `tools/hub-api/capacity-fold.test.mjs` -- create: in-memory hand fixtures pinning the Pool double-ending, job-wait join, no-wait take, censoring, reclaim cut, each exclusion and its count, the fixed blocks (hub-job, admin, grace), membership at `to` (created after, retired after, seed from log start, smoke dropped, gate `c`), `match:` classing, Resource target all-pinned, events at/after `to` ignored, and the notes -- AC fixtures.

**Acceptance Criteria:**
- Given entries and a registry, when `buildSample` runs twice on the same input, then both answers are deep-equal and the inputs are unmodified.
- Given any answer, when its `notes` are read, then they state that membership uses current attributes and that a no-wait try on a busy lock writes no event (arrivals undercounted while busy); emulator targets also state `c` is the host's emulator pool size.
- Given trace records, when inspected, then every record has exactly the ten keys, `class` ∈ {pinned, flexible, fixed}, and records are sorted by `arrival_ms`, host rank (`linux`, `mac`), `key`.

## Design Notes

`key` is the opening event's log position, `"<YYYY-MM>:<offset zero-padded to 12>"`; with `host` it gives AD-53's tie order. `lanes` are what `member` values refer to: Resource ids, or `emulator-1..c` slot names for the emulator Pool/Resource. Trace records cover arrivals with `arrival_ms ≥ from − warmup_h` (the replay's warm-up) and blocks overlapping that span; `excluded` counts only arrivals inside `[from, to)`. Records whose `claimant.kind` is none of the arrival kinds and not `hub-job` (an unknown older shape) are ignored.

## Verification

**Commands:**
- `node --test tools/hub-api/capacity-fold.test.mjs` -- expected: all pass
- `mise run check` -- expected: green

## Spec Change Log

_No bad_spec loopbacks._

## Review Triage Log

### 2026-11-29 — Review pass
- verdicts: 23 findings — high 0, medium 1, low 9, false 13, maybe-false 0
- findings:
  - `[false]` `[reject]` (blind) Dead `HUB_USAGE` catch in `queryMembers` — `parseQuery` runs inside that `try` before `matched()` and throws `HUB_USAGE` on a malformed `match:` tag, so the catch is live.
  - `[low]` `[reject]` (blind) A `match:` request whose query matches nothing, or a request naming a Pool no target knows, is counted nowhere — spec-conformant (`excluded.match` is for overlapping Pools); rare, and counting it needs a new rule and branch.
  - `[low]` `[reject]` (blind) Tests read the live `policy.json`, so the 240-min/24-h boundaries are coupled to it — repo convention (a policy change is a hub release that updates its tests); not worth a fixture policy.
  - `[false]` `[reject]` (blind) `Date.parse(event.ts)` drops a numeric `ts` — `appendEvent` (`tools/ci/lib/events.mjs`) always writes `ts` as ISO text; a numeric `ts` cannot reach the fold.
  - `[low]` `[reject]` (blind) Undocumented coupling `warmup_h > admin_hold_min/60` — unreachable with the current strict policy (24 h > 4 h); theoretical.
  - `[low]` `[reject]` (blind) `settled` keeps every id and suppresses a later no-wait take reusing a settled lease id — the spec's rule ("no open or settled arrival"); ids are minted `l-<12 hex>`, reuse is rare; memory is per build.
  - `[false]` `[reject]` (blind) A re-announced `request` with a later deadline is ignored — `lock.mjs` writes exactly one `request` per wait (queuedLock, acquireLease, poolRequest); no re-announce exists.
  - `[low]` `[reject]` (blind) Missing `emulatorSize` silently gives the gate Pool `c: 0`; `policy.capacity` dereferenced unguarded — callers (12.2/12.5) pass `hostPool`; a missing policy fails loudly with a TypeError.
  - `[false]` `[reject]` (blind) Pinned and Pool requests with the same id collide on `arrivalKey` — a Pool request's id is freshly minted and shared only with its own gate Lease (prefixed `gate`) and its own tagged member acquire (meant to join).
  - `[low]` `[reject]` (blind) A malformed Pool entry (no `members`, no `gate`) is skipped silently — the Registry store only writes those two shapes; adding a diagnostic is new surface.
  - `[false]` `[reject]` (edge) Numeric `event.ts` dropped — same refutation as the blind row: `appendEvent` writes ISO `ts`.
  - `[false]` `[reject]` (edge) A job request with `lock: null` never joins — every job `request` is written by `queuedLock` on a named lock; no job event has a null lock.
  - `[low]` `[reject]` (edge) `match:` tag that matches nothing is uncounted — same root as the blind row; spec-conformant, rare.
  - `[low]` `[reject]` (edge) A request naming a retired/renamed Pool is uncounted — same root; spec-conformant, rare.
  - `[low]` `[reject]` (edge) `membersAt` with an unparseable `to` silently misfilters — `buildSample` validates the window first; a direct caller passes a floored time (12.5); a guard is added complexity.
  - `[false]` `[reject]` (edge) Non-numeric `admin_hold_min`/`warmup_h` give NaN — `parsePolicy` (`tools/ci/lib/policy.mjs`) parses the `capacity` block strictly; a non-number never loads.
  - `[false]` `[reject]` (edge) A huge `emulatorSize` makes `Array.from` throw — `hostPool` (`tools/device/emulator.mjs`) refuses any size outside 1..8.
  - `[medium]` `[patch]` (verification-gap) No fixture closes a Hold or a grace span with `force-release` — added a Lease `force-release` case (end = start + held_ms) and a reservation `force-release` case (grace cut at its ts) to `capacity-fold.test.mjs`.
  - `[low]` `[patch]` (verification-gap) The "or settled" half of the no-wait rule is never exercised — added a second tagged `acquire` for a settled id to the Pool double-ending test; the trace still holds one record and `s26` stays empty.
  - `[false]` `[reject]` (intent) The `openReader` seam is asserted by comment, not by a real reader — out of this story by design (12.2 adds the reader); the fold reads `entry.host/month/offset/event`, which `openReader` emits.
  - `[false]` `[reject]` (intent) "Defined once" across consumers is unobservable until 12.3–12.5 exist — no bad outcome in this diff; the module is the only builder.
  - `[false]` `[reject]` (intent) `emulatorSize` is a pass-through rather than `hostPool` — AD-52 has the caller supply `hostPool` at `to`; the note says so.
  - `[low]` `[reject]` (intent) The test reads the real policy — same root as the blind policy-coupling row.

## Auto Run Result

Status: done

**Summary.** Story 12.1 adds `tools/hub-api/capacity-fold.mjs`, the one definition of demand for every Capacity figure (AD-52, FR-19). It is a pure builder over Event Log entries (the `openReader` entry shape) and the current Registry. Per Pool and per Resource target it gives trace records `{host, key, class, member, arrival_ms, deadline_ms, start_ms, end_ms, outcome, hold_ms}`, `excluded` counts (`internal`, `hub_job`, `smoke`, `admin`, `match`), membership and `c` as of `to`, `lanes`, and the method notes. It covers the arrival/terminal rules (first terminal per id, the Pool double-ending, job-tuple joins, no-wait takes, censoring), Hold pairing (reclaim cut to `last_alive_at`, unclosed Holds end at the next acquire, expiry or `to`), fixed blocks (hub-job, admin, grace spans cut by their reservation's end) and the SM-5 rule that nothing at or after `to` is read. The reader, memo and side products are Story 12.2's.

**Files changed.**
- `tools/hub-api/capacity-fold.mjs` — new: `CAPACITY_NOTES`, `EXCLUDED_KEYS`, `membersAt`, `buildSample`.
- `tools/hub-api/capacity-fold.test.mjs` — new: 21 hand-fixture tests pinning every matrix row and acceptance criterion, plus the force-release and settled-acquire cases from review.
- `_bmad-output/implementation-artifacts/epic-12-context.md` — new compiled Epic 12 context.
- `_bmad-output/implementation-artifacts/spec-12-1-the-demand-sample-is-defined-once.md` — this spec.

**Review.** 23 findings. Patched 2 (1 medium, 1 low: force-release and settled-acquire test coverage). Deferred 0. Rejected 21: 13 false and 8 low, each with its reason in the triage log above.

**Follow-up review recommendation:** false. Patched by verdict: high 0, medium 1, low 1. A first pass recommends a follow-up only after a high patch or two medium patches.

**Verification.** `node --test tools/hub-api/capacity-fold.test.mjs`: 21 pass. `mise run check` (actionlint plus the full suite) exits 0 with 2240 of 2240 tests passing, both before review and after the patches.

**Residual risks.**
- The settled-id rule ignores a later no-wait take that reuses a settled lease id (rare; spec rule).
- Demand from a `match:` query that matches nothing, or from a Pool no longer in the list, is counted in no target's `excluded`.
- The emulator `c` is the caller's current `hostPool`; there is no record of the pool size at `to`.
- Nothing is owed by an operator: every acceptance criterion is met inside the repo.
