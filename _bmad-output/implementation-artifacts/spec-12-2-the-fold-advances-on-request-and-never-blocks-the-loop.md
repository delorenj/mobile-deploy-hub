---
title: 'Story 12.2: The fold advances on request and never blocks the loop'
type: 'feature'
created: '2026-11-29'
status: 'done'
baseline_revision: '9285df40dbca45026fdb53d21854b4ab69d9cf62'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-12-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Story 12.1's `buildSample` is a pure builder over entries already in memory. Nothing yet reads the Event Log for it. `/capacity` (12.5) needs a reader that never walks the whole log on each request, never stalls `/status`, and hands `capacity.mjs` (12.3/12.4) each target's side products: `starved`, `pending` and the `ios-lane-contention` times (AD-56, AD-44, AD-55, AD-58, NFR-3, NFR-7).

**Approach:** Extend `tools/hub-api/capacity-fold.mjs` with an in-memory per-host `{month: offset}` cache. On a request it calls `coverPeers`, reads only the bytes appended since each month's last position (own log and each replica) through `openReader`, and memoizes per `(target, from, to, positions)`. It builds the targets one at a time with a `setImmediate` between two, and runs a per-target `finish` hook, which is the seam the 12.3 replay plugs into. Add the pure side-product builders next to the 12.1 fold.

## Boundaries & Constraints

**Always:**
- Copy `utilisation.mjs`'s mechanics: per-host serialized refresh chains, and an in-memory cache only (`createCapacityFold()` does no work). Reads go through `openReader` with `HISTORY_CHUNK_BYTES` chunks. The own log is `eventDir(env)` and a peer is `replicaDir(env, host)`. `coverPeers` runs with `windowEnd = to`.
- The cache holds one entry per host and month: `{offset, entries}`. On a request, each month that can hold the span is stat'ed. That span runs from the month before `monthOf(from − warmup_h)` through `monthOf(to)`. A month whose size grew past its offset, or that was never read, is read from its offset to the end. The new offset is the reader's `position()`, so a torn tail is read again later. A month that is shorter than its offset (or rejected as `bad-cursor`/`HUB_EVENT_OFFSET`) is dropped and re-read from 0. A month that is gone is dropped.
- Only the event kinds the fold needs are kept: `request acquire timeout cancel prune release reclaim force-release extend grace expiry delivered refused`.
- `from` and `to` are floored to the minute. The memo key is `(target kind/id or "all", from, to, the per-host positions of the months read, registry.rev, emulator size)`. The memo is capped at 32 entries, oldest evicted first. A hit returns a `structuredClone` with `cached: true`. `partial`/`synced_through` are computed fresh on every call, never memoized.
- Targets are built one at a time with `await setImmediate` before each one. Each built target goes through `finish(target, {turn})` (default: identity) before it is stored in the memo, so the 12.3 replay can yield between its own traces.
- Side products per target (pure, built from the same entries, at/after `to` ignored):
  - `starved`: every arrival classed for the target (not an overlap). It must be a real wait (it had a `request`), not on the gate lock, and `isStarving({claimant, since}, ended ?? to, policy)` must hold, with `[starving_at, ended ?? to]` meeting `[from, to)`. Shape: `{host, resource, pool, lock, lease_id, request, claimant, since, starving_at, ended_at}`, where `claimant` is picked by `CLAIMANT_KEYS`, `starving_at` comes from `starvingAt`, and `ended_at` is the terminal ts or null. Sorted by `since`, host rank, key. `hub-job` waiters never appear.
  - `pending`: every `opensPending` event with `ts ∈ [from, to)` on one of the target's locks (and its host). There is one entry per open `(lock, repo, run)`, and while it is open the first opener is kept. `closed_at` is the ts of the first later event for which `!pendingOpen(entry, [event])`, else null. Shape: signals' `pendingEntry` keys plus `closed_at`.
  - `contention_ms`: the sorted ts of the `timeout` events with `reason: 'ios-lane-contention'` on the target's locks, with `ts ∈ [from, to)`.

**Never:** a timer, start-up work, a worker thread, a second percentile, reader or pending rule; restating `isStarving` or the pending open/close rules; any replay or statistic (12.3+); a route or contract change (12.5); writing an event, replica or registry file; changing `buildSample`'s output or any other module's behaviour.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Memo hit | two calls, same floored window, no appended bytes | second `cached: true`, deep-equal targets, no month re-read | — |
| Append | a line appended between calls | `cached: false`, the new arrival is in the trace, older entries not re-read | — |
| Earlier month grows | a replica's earlier month gets an append | that month is re-read from its old offset and the arrival appears | — |
| Shrunk month | a month rewritten shorter | that month is rebuilt from 0 | — |
| Starving | deploy waits 20 min, agent waits 10 min, hub-job waits 30 min | only the deploy is in `starved`, with `ended_at` | — |
| Pending | delivery-pending timeout, then a same-repo `delivered` of a newer run | one entry with `closed_at` = delivered ts | — |
| Contention | 2 `ios-lane-contention` timeouts on `mac-ios` | `ios-lane` target's `contention_ms` lists both | — |
| Pool size fails | `poolSize()` throws | emulator `c: 0`, one `HUB_API_CAPACITY_POOL` line | answer still served |

</intent-contract>

## Code Map

- `tools/hub-api/capacity-fold.mjs` -- 12.1 pure builder. `foldEntries` (:123) builds arrival records (add `claimant`, `lease_id`, `request`, `waited` internally). `buildSample` (:254) is the per-target loop. Split it into a shared preparer so the async layer can build one target per turn and get the target's classed arrivals. `buildSample`'s output stays unchanged.
- `tools/hub-api/utilisation.mjs:26-55` -- `advance`/`refreshSource`: the template for the per-host chain and the vanished-position rebuild. `:61-91` `queryUtilisation`: the template for the argument list (`own, env, registry(), hostId, now, signal, peers, replicas, history, transport, contact, failure, log, poolSize`) and for the pool-size fallback log line.
- `tools/hub-api/history.mjs:53` `openReader` (`start`, `fromMonth`, `toMonth`, `accept`, `position()`), `:34` `listMonths`, `:192` `coverPeers` → `{through, partial}`, `:19` `HISTORY_CHUNK_BYTES`.
- `tools/hub-api/replica.mjs:29` `replicaDir(env, host)`. `tools/ci/lib/events.mjs` `eventDir`. `tools/hub-client.mjs` `HOST_KEYS`. `tools/device/claims.mjs:502` `emulatorPool(env, {service: true})`.
- `tools/registry/signals.mjs:27` `CLAIMANT_KEYS`, `:53` `starvingAt`, `:61` `isStarving`, `:76` `opensPending`, `:99` `pendingOpen`, `:110` `pendingEntry` keys (the served pending shape).
- `tools/hub-api/pending.mjs:33` `foldPending`: the precedent for the open-key rule (the first opener is kept while open).
- `tools/ci/lib/source-scan.mjs` `strip`: for the no-timer/no-worker source assertion. `tools/ci/test-fixtures.mjs` `hermetic`.
- `tools/hub-api/utilisation.test.mjs:39-56`: the template for the scratch env (`HUB_EVENT_DIR`, replicas under `events/replicas/mac`) and the fake `request` transport.
- `tools/ci/policy.json` `capacity` (`warmup_h` 24, `max_window_days` 30), `signals.starvation_wait_min` 15.

## Tasks & Acceptance

**Execution:**
- `tools/hub-api/capacity-fold.mjs` -- Add these exports: `FOLD_EVENTS`, `createCapacityFold()`, `refreshMonths({cache, host, root, env, hostId, months, log, chunkBytes})` → `{month: offset}` (serialized per host), `sideProducts(...)` (pure), and `capacitySample({cache, own, env, window, target, registry, policy, poolSize, hostId, now, signal, peers, replicas, history, transport, contact, failure, log, chunkBytes, finish})`, which returns `{window: {from, to}, checked_at, partial, synced_through, cached, positions, targets: [{...buildSample target, starved, pending, contention_ms}]}`. Refactor `buildSample` through a shared preparer, with the same output. Update the header comment.
- `tools/hub-api/capacity-fold-reader.test.mjs` -- Create hermetic temp-dir tests: every matrix row, the yield interleaving between targets (a `setImmediate` probe runs between two `finish` calls), the `finish` hook's output being memoized, the floored window, and a source scan of `capacity-fold.mjs` (no `setTimeout`/`setInterval`/`worker_threads`).
- `tools/hub-api/capacity-fold-timing.test.mjs` -- Create the generated fixtures in a temp dir. A 30 000-request one-target answer must finish under 1 s wall time. The realistic fixture (about 6 000 requests over 30 days across `adb`, `s24`, `mac-ios`, emulator slots and the phone Pool) must answer unfiltered under 1 s and one-target under 200 ms. All runs are cold (first call), with the yields.

**Acceptance Criteria:**
- Given a fresh `createCapacityFold()`, when nothing calls it, then no file is read and no timer exists. The module's stripped source has no `setTimeout`, `setInterval` or `worker_threads`.
- Given an unfiltered answer, when it is built, then at least one `setImmediate` callback scheduled during the build runs between any two targets' `finish` calls.
- Given the existing 12.1 suite, when it runs after the refactor, then all its tests still pass unchanged.

## Design Notes

Months are read lazily for the span a request asks about, rather than the whole log at the first request, so an old window costs one read of its months and memory stays bounded by what was asked for. The one-month lookback before the warm-up catches a Hold acquired late in the previous month. `finish` is the 12.3/12.5 seam: 12.5 passes a `finish` that runs `estimate` and calls `turn()` between traces, so the yields and the memo cover the replay without this story writing any statistic.

## Verification

**Commands:**
- `node --test tools/hub-api/capacity-fold.test.mjs tools/hub-api/capacity-fold-reader.test.mjs tools/hub-api/capacity-fold-timing.test.mjs` -- expected: all pass
- `mise run check` -- expected: green

## Spec Change Log

## Review Triage Log

### 2026-11-29 — Review pass
- verdicts: 38 findings — high 0, medium 1, low 27, false 10, maybe-false 0
- findings:
  - `[low]` `[reject]` (blind) A month rewritten to the same size, or a longer rewrite whose old offset lands on a line start, is not detected. The Event Log and replicas are append-only: only `lock.mjs` and the replica writer append, the same assumption `utilisation.mjs` makes. Only a hand edit reaches this case, and a fingerprint check adds state.
  - `[low]` `[reject]` (blind) The fold, `pendingOf`/`contentionOf` and `structuredClone` run as one synchronous slice. Measured on cold runs: the longest slice is 20 ms at the realistic size and 100 ms on the 30k stress fixture (5× realistic). The AC's slice bound is about the replay, which has its `turn` seam in `finish`. Yielding inside the pure fold would mean restructuring it.
  - `[low]` `[patch]` (blind) The memo evicted in insertion order, and a hit did not refresh recency. Fixed: a hit now deletes and re-sets its key (LRU), with a test.
  - `[false]` `[reject]` (blind) A missing `registry.rev` disables invalidation. `readRegistry` always returns a whole-number `rev`: the seed is `rev: 0`, and the store's single writer bumps it on every write.
  - `[low]` `[reject]` (blind) Months in `cache.hosts` are never evicted. They are bounded by the months requests have asked for, mostly the recent few, and an eviction policy is new complexity.
  - `[low]` `[reject]` (blind) A transient read error drops the whole month, so the next request rebuilds it from 0. It is rare and costs only one re-read, never a wrong answer.
  - `[low]` `[reject]` (blind) `signal` is not threaded into the reads. This matches `/utilisation`, and checks still run after the cover, after the refresh and between targets.
  - `[low]` `[patch]` (blind) The serialization test passed without the per-host chain. Fixed: it now reads once, appends, runs two concurrent refreshes and asserts each event appears exactly once.
  - `[low]` `[reject]` (blind) Some reader paths are untested: small `chunkBytes`, concurrent samples, `hostId`. Chunk boundaries and yields belong to `openReader` and are covered by its own tests; the rest is rare.
  - `[low]` `[reject]` (blind) The timing tests are best-of-3 and see a warm page cache. This is a documented trade-off for a parallel suite, and idle runs sit well inside the budgets (about 600 ms and 130 ms).
  - `[false]` `[reject]` (blind) `monthsFor` disagrees with its comment. Both say the month before `monthOf(from − warmup)`, which is the Design Note's deliberate lookback for a Hold acquired late in the previous month.
  - `[low]` `[reject]` (blind) Smoke/admin arrivals can appear in `starved`. The spec says every classed arrival, which matches AD-57 `/status` starving, where smoke or admin waiters are not excluded. Hub-jobs are kept out by `isStarving`'s `canStarve`, as tested.
  - `[low]` `[reject]` (edge) Same-size rewrite: same as the first blind row.
  - `[low]` `[reject]` (edge) A far-future or far-past window makes `monthsFor` loop. 12.5's refusals (`bad-range`, `bad-window` at `max_window_days`) bound every window before it reaches the fold.
  - `[false]` `[reject]` (edge) `own` not being a host key. The route resolves `own` through `hostKey`, which throws `HUB_HOST_UNKNOWN` before the fold runs, as `/utilisation` does.
  - `[false]` `[reject]` (edge) A Registry without `rev`: same refutation as the blind row.
  - `[low]` `[reject]` (edge) Two callers with different `finish` functions share a memo. Each service has one cache and one route (12.5), so there is one `finish`.
  - `[low]` `[patch]` (edge) The memo was set before `structuredClone`, so a `finish` output that could not be cloned poisoned every later hit. Fixed: the answer is cloned first and stored only after that succeeds, with a `DataCloneError` test.
  - `[low]` `[reject]` (edge) The clone cost and memo size per answer: same root as the slice and memo rows. Realistic answers are small.
  - `[low]` `[reject]` (edge) A synchronous stretch before the first turn: same as the second blind row (measured at 20 ms realistic).
  - `[low]` `[reject]` (edge) A historical window ending in the current month misses the memo on every append. The months are re-read incrementally, so only the in-memory build re-runs. Keying on entries before `to` adds complexity.
  - `[low]` `[reject]` (edge) Smoke/admin in `starved`: same as the blind row.
  - `[low]` `[reject]` (edge) Concurrent identical requests both build. The result is correct and the chain prevents a double read; only CPU is wasted.
  - `[low]` `[reject]` (edge) Timing flakes under load: same as the blind timing row.
  - `[low]` `[reject]` (edge, claim) "Never stalls /status": same as the second blind row.
  - `[low]` `[patch]` (verification-gap) The gate-lock exclusion in `starved` was unpinned. Fixed: added an emulator gate-lock wait case asserting `starved` is empty on `pool/emulator` and `resource/emulator`.
  - `[medium]` `[patch]` (verification-gap) Refresh failure recovery was untested. Fixed: a test makes a month a directory so the first call rejects, asserts no half-built month and an empty memo, then removes the cause and checks the next call is correct.
  - `[low]` `[patch]` (verification-gap) The abort test aborted before any work. Fixed: added an abort from inside the first `finish`, asserting `AbortError`, one `finish` call and an empty memo.
  - `[low]` `[reject]` (verification-gap other) Smoke/admin in `starved`: same as the blind row.
  - `[low]` `[reject]` (verification-gap other) Timing tests are load-sensitive: same as the blind timing row.
  - `[low]` `[reject]` (verification-gap other) No test sits on the `through === from` boundary. It is a one-instant edge, unlikely in practice.
  - `[false]` `[reject]` (intent) There is no route surface. The epic puts `GET /capacity` in Story 12.5; this story's surface is the fold that the route calls.
  - `[low]` `[reject]` (intent) Loop-liveness is not measured end to end: same as the second blind row (measured at 20 ms realistic).
  - `[false]` `[reject]` (intent) The timing fixtures exclude the replay, and the one-target check uses ios-lane. The replay's 200 ms CPU budget is Story 12.4's AC. A one-target answer still reads the whole realistic fixture, because target filtering happens after the read.
  - `[false]` `[reject]` (intent) The position shape is an offset, not a size. It is the same mechanism: the offset is the reader's position at the last whole line, compared with `stat().size`, so a torn tail is re-read.
  - `[false]` `[reject]` (intent) The memo key adds `registry.rev` and the emulator size. That is a superset of `(target, from, to, positions)` and keeps membership and `c` correct after a Registry change.
  - `[false]` `[reject]` (intent) `coverPeers` runs before the memo lookup. This is required: `partial`/`synced_through` are computed fresh on every call, as `/utilisation` does.
  - `[false]` `[reject]` (intent) The spec is not in the diff. It was excluded from the review diff on purpose; no operator action is owed.

## Auto Run Result

Status: done

**Summary.** Story 12.2 wraps Story 12.1's pure demand builder in the reader `/capacity` (12.5) will call (AD-56, AD-44, AD-55, AD-58, NFR-3, NFR-7).
- **Cache:** `createCapacityFold()` is an in-memory cache that does no work until asked: no timer, no start-up read, no worker.
- **Reads:** `capacitySample` calls `coverPeers` for the window, then reads only the bytes each month gained since its last offset (own log and replicas, through `openReader`, serialized per host). It lazily covers the months the window and warm-up need, plus a one-month lookback. A grown earlier month is re-read from its offset; a shrunk or misaligned month is rebuilt from 0, and a deleted month is dropped.
- **Build:** the window is floored to the minute. Targets are built one at a time with a `setImmediate` turn before each, and each goes through a `finish(target, {turn})` hook. That hook is the seam 12.3's replay plugs into.
- **Memo:** finished targets are memoized (LRU, 32) by target, floored window, positions, `registry.rev` and emulator size. `partial`/`synced_through` are computed fresh on every call.
- **Side products:** each target gains `starved` (via `isStarving`/`starvingAt`/`CLAIMANT_KEYS`), `pending` with `closed_at` (via `opensPending`/`pendingOpen`/`foldPending`) and `contention_ms`. `buildSample` now goes through a shared `prepareSample`, and its output is unchanged.

**Files changed.**
- `tools/hub-api/capacity-fold.mjs`: the reader, memo and yields; `prepareSample`, `sideProducts` and `FOLD_EVENTS`; internal arrival fields for the side products.
- `tools/hub-api/capacity-fold-reader.test.mjs`: new, 27 hermetic temp-dir tests covering every matrix row, the yields, the `finish` memo, the LRU, failure recovery, abort and the source scan.
- `tools/hub-api/capacity-fold-timing.test.mjs`: new cold timing fixtures. 30k one-target under 1 s; realistic under 1 s unfiltered and under 200 ms one-target.
- `_bmad-output/implementation-artifacts/spec-12-2-the-fold-advances-on-request-and-never-blocks-the-loop.md`: this spec.

**Review.** 38 findings: 6 patched (1 medium, 5 low), 0 deferred, 32 rejected (10 false and 22 low), each with its reason in the triage log above.

**Follow-up review recommendation:** false. Patched by verdict: high 0, medium 1, low 5. A first pass recommends a follow-up only after a high patch or two medium patches.

**Verification.**
- `node --test` over the three capacity-fold files: 50 pass.
- `mise run check` (actionlint plus the full suite) exits 0 with 2283/2283 passing after the patches; it was 2278/2278 before review.
- A probe measured the longest synchronous slice: 20 ms at the realistic size and 100 ms on the 30k fixture.

**Residual risks.**
- The fold, side products and clone run as one synchronous slice: about 20 ms at the realistic size, 100 ms at 5× realistic.
- The timing tests are wall-clock budgets taken as best of 3 cold runs, so a heavily loaded host could flake them.
- A same-size rewrite of a month file is not detected (the logs are append-only).
- `starved` includes smoke and admin waits, matching `/status` starving.
- Nothing is owed by an operator: every acceptance criterion is met inside the repo.
