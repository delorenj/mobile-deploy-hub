---
title: 'Story 12.1: The demand sample is defined once'
type: 'feature'
created: '2026-11-29'
status: 'ready-for-dev'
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
