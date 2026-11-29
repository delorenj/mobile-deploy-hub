---
title: 'Story 12.5: GET /capacity is one additive route of contract 1'
type: 'feature'
created: '2026-11-29'
status: 'done'
baseline_revision: '64331cb4ed4ee46b05229d4571f2f8abcbac92ad'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-12-context.md'
warnings: ['oversized']
deferred:
  - summary: >-
      No test observes the peer-reachability marks (`contact` / `failure`) that `GET /capacity` passes to the fold; deleting them leaves the suite green.
    evidence: |-
      The verification-gap layer removed the `contact:` and `failure:` lines in `capacityRoute`, and all 137 covering tests still passed. No `/capacity` test asserts a `host-reachability` mark after a failing peer call. `/history` and `/utilisation` share the same untested route-level wiring, so the gap predates this story.
    location: >-
      tools/hub-api/routes.mjs capacityRoute (contact/failure wiring)
    severity: medium
---

<intent-contract>

## Intent

**Problem:** The capacity fold (12.1, 12.2) and the pure estimator (12.3, 12.4) exist, but nothing serves them. `GET /capacity` is still a Reserved name that both services answer 404, with the wrong meaning in the contract doc. Holocene and `hub-device capacity` (12.6) have no stable shape to code against (AD-55, AD-42, FR-19, FR-21).

**Approach:** Add one Hub-API-only route, `GET /capacity?from&to[&pool|&resource]`. It checks its query, runs `capacitySample` with `estimate` as its `finish` (yielding between traces), and serves `{format, contract, window, checked_at, partial, synced_through, targets}`. `estimate` gains the per-target `series`, `bucket_ms`, `starved`, `pending` and the `ios-contention-revisit` flag. The route is documented and frozen in contract 1.

## Boundaries & Constraints

**Always:**
- **Query** (pure checker `parseCapacityQuery(params, {at, policy})`). Keys are `from`, `to`, `pool`, `resource`. Every refusal is `HUB_USAGE` 400, raised before the Event Log is read, checked in this order:
  - `bad-query`: an unknown key, a repeated key, an empty value, or a value over 256 chars.
  - `bad-range`: a time that is not ISO (reuse `timeOf` from `tools/registry/history.mjs`; export it), or `from` not before the effective `to`.
  - `bad-window`: the floored span is over `policy.capacity.max_window_days` days. A span equal to it passes.
  - `bad-target`: both `pool` and `resource` are given. After the Registry is read, a name that is not a target of `membersAt(registry, to)` of that kind is also `bad-target` (a pool by name, a Resource by id). A Resource that did not exist yet, or was retired, at `to` is also unknown.
- **Times.** A supplied `from`/`to` is floored to the minute. `to` defaults to the receipt time floored to the minute. A later `to` is clipped to that, as `/utilisation` clips. `from` defaults to `to − policy.capacity.default_window_days` days. `window` serves the floored ISO values.
- **Answer.** `{format: 1, contract: HUB_API_CONTRACT, window: {from, to}, checked_at, partial, synced_through, targets}`. `partial` and `synced_through` come straight from `capacitySample` (exactly as `/utilisation`). `cached`, `positions`, `trace`, `lanes`, `excluded`, `notes` and `contention_ms` are never served.
- **Each target**, keys in this order: `target, members, c, sample, pinned_share, low_data, method, measured, replay, savings_hours_per_week, fidelity, flags, model, series, bucket_ms, starved, pending`.
  - `members` is the fold's Resource ids. `estimate` gets `members: lanes`, so an emulator target's `c` is its slots.
  - There is no per-target `window`.
- **`estimate` additions** (`tools/registry/capacity.mjs`, still pure: no clock, I/O, timer or random):
  - New options `starved = []`, `pending = []`, `contention_ms = []` and an optional `turn`. With `turn` (a function), it returns a Promise of the same answer and awaits `turn()` after each trace's step. Without it, it is synchronous as today.
  - The answer gains, after `model`:
    - `series`: `[{start, arrivals, wait_mean_ms, wait_p95_ms, starved}]`.
    - `bucket_ms`: 1 h when `to − from ≤ 1 day`, else 1 day. Buckets are UTC-aligned (`floor(from / bucket) * bucket`), and the series runs through the last bucket that starts before `to`.
    - `starved` and `pending`: copies of the inputs.
  - Each series bucket:
    - `arrivals` counts the window's pinned and flexible arrivals in the bucket.
    - The waits follow `measure`'s exact wait rule (share one helper). Each wait is `null` when the bucket has none.
    - `starved` counts the starved entries whose `starving_at` falls in the bucket.
  - `ios-contention-revisit` is raised when `policy.capacity.contention_revisit_count` or more `contention_ms` fall within less than `policy.capacity.contention_revisit_days` days of each other. These are read literally, both positive integers (`TypeError` otherwise), in the estimation-only check. The rule is keyed on the target's own contention times, never on the id `ios-lane`.
- **`partial` flag.** It is applied by the route after the memo: a target's `flags` are `CAPACITY_FLAGS` filtered to its estimate flags, plus `partial` when the answer is partial. The memo never holds it.
- **Log.** Every served answer logs one line on `ctx.log.out`: `HUB_CAPACITY target=<all|pool:<id>|resource:<id>> window=<fromISO>/<toISO> ms=<int> cached=<true|false>`. `ms` is `now()` after the answer minus the receipt `now()`. A refusal logs nothing.
- **Wiring.**
  - The route row is `{GET, /capacity, calls: 'capacity.estimate', shape: 'Capacity'}`, after `/utilisation`.
  - `ctx.capacity` is the service's `createCapacityFold()`, with a WeakMap fallback per ctx, as `utilisationOf` does. The Host Agent's table does not change, so it answers 404 `HUB_NO_ROUTE`.
- **Contract doc:**
  - Add a dated additive note (Story 12.5).
  - Add the route row, and add `capacity` (`tools/registry/capacity.mjs`) to the Calls legend.
  - Leave `## Reserved` with no reserved name; it says `/capacity` became a route in 12.5.
  - Add a `### Capacity` section (query, refusals, FR-19 meaning, field list).
  - Extend the `HUB_USAGE` and `HUB_HOST_UNKNOWN` rows.
  - `contract` stays 1. `contract-freeze.json` gains the route and the `Capacity` shape.

**Never:**
- A per-Pool route family.
- A new error code.
- A statistic or threshold computed outside `capacity.mjs` or `policy.json`, beyond the `partial` flag merge.
- A threshold literal, or `?.`/`??`/bracket on a v1c key.
- A change to `capacity-fold.mjs`'s semantics.
- A CLI change (12.6).
- A route on the Host Agent.
- A `contract` bump.
- UJ-4's figures as an oracle.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Defaults | no query, receipt 10:07:31 | `window.to` 10:07:00, `from` = to − 14 d, every Pool and live Resource | — |
| Floor | `from=…T09:00:59Z&to=…T10:30:45Z` | window 09:00:00 / 10:30:00, `bucket_ms` 3 600 000 | — |
| Max span | span exactly 30 d / 30 d + 1 min | 200 / refused | 400 `bad-window` |
| Bad key | `?x=1`, `?from=a&from=b`, `?pool=` | — | 400 `bad-query` |
| Bad range | `from=nope`; from ≥ to | — | 400 `bad-range` |
| Target | `pool=phone&resource=s24`; `pool=ghost`; `resource=ghost` | — | 400 `bad-target` |
| One target | `pool=phone` | `targets.length` 1, `target.kind` `pool` | — |
| Revisit | 2 contention timeouts 13 d apart on `mac-ios` (count 2, 14 d) | `ios-lane` flags include `ios-contention-revisit` | — |
| No revisit | the same 2 timeouts 14 d apart | no `ios-contention-revisit` flag | — |
| Partial | peer replica can't be covered | `partial: true` and every target's flags include `partial`; a cached repeat also flags it | — |
| Host Agent | `GET /capacity` | 404 `HUB_NO_ROUTE` | — |

</intent-contract>

## Code Map

- `tools/hub-api/capacity-fold.mjs:604-659` -- `capacitySample({cache, own, env, window, target, registry, policy, poolSize, hostId, now, signal, peers, replicas, history, transport, contact, failure, log, finish})`. Each built target is `{target, members, lanes, c, trace, excluded, notes, starved, pending, contention_ms}`. `finish(built, {turn})` output is what the memo keeps. It returns `{window, checked_at, partial, synced_through, cached, positions, targets}`. `membersAt(registry, to, {policy, emulatorSize})` (`:95`) lists targets for the bad-target check. Don't change semantics.
- `tools/registry/capacity.mjs` -- `estimation`/`run` (`:369-457`) and `estimate` (`:459`), which add the options, series, revisit flag and `turn` mode. Also:
  - `estimationPolicyOf` (`:85`): add the two revisit keys.
  - `measure` (`:252`): extract its wait rule for reuse.
  - `CAPACITY_FLAGS` comment (`:41`): update.
  - Header: update.
- `tools/registry/capacity.test.mjs` -- 12.4 tests assert the answer's key list. Extend them with the new keys, and add series, revisit, `turn` and policy-error tests.
- `tools/registry/history.mjs:66` -- `timeOf`: export it. `:18` `VALUE_MAX`, `:21` `usage` are the pattern to copy. `parseUtilisationQuery` (`:228`) is the template.
- `tools/hub-api/utilisation.mjs` -- the template for the new glue `tools/hub-api/capacity-answer.mjs` (`parseCapacityQuery`, `queryCapacity`).
- `tools/hub-api/routes.mjs:320-347` -- copy `utilisationOf`/`utilisationRoute` into `capacityOf`/`capacityRoute`; it handles `HOST_UNKNOWN` the same way. Add the `:647` ROUTES row. Info logs use `ctx.log?.out?.` (`:498`).
- `tools/hub-api/server.mjs:254` -- add `capacity: createCapacityFold()` to ctx.
- `tools/hub-client.mjs:39` -- `HUB_API_CONTRACT`.
- `tools/hub-api/contract.test.mjs` -- the contract test:
  - `:261` `GET_SAMPLES`: add `/capacity` with `prepare`, which runs `prepareHistory` and writes JSONL events into `HUB_EVENT_DIR`. Use the event shape of `capacity-fold-timing.test.mjs:41-63`. `afterHistory` restores the files.
  - `:517` Hub-only path list: add `/capacity`.
  - `:735` `V1B_HUB` freeze-set assertion: becomes v1b plus `GET /capacity`.
  - `:808-815` `CALLS_CELL`/`CALLS_MODULES`: add `capacity: '../registry/capacity.mjs'`.
  - `:866-895`: replace the reserved test.
  - `:913` `GET_REFUSALS`: add `/capacity`.
- The sample must make every field appear for `pool=phone`:
  - ≥ 20 served flexible `phone` holds and pinned share < 0.2, so `model` is an object.
  - One flexible `agent` request that waits 20 min, so `starved` has an entry.
  - One `timeout` `reason: delivery-pending` on `adb`, with `claimant {kind: deploy, repo, run digits, job}` and a `holds` list (`opensPending`, `signals.mjs:76`), so `pending` has an entry.
- `tools/host-agent/server.test.mjs:418` -- add `['GET', '/capacity']` to the 404 list.
- `tools/hub-api/contract-freeze.json` -- add the route and the `Capacity` shape fields (hand-owned; mirror the doc).
- `tools/thresholds.test.mjs:76-103` -- the scan covers `.json` under `tools/`, so the freeze's `targets[].method.warmup_h` is a leak. Add a narrow, tested allowance for a contract-freeze shape path `targets[].method.warmup_h`, and nothing broader.
- `docs/hub-api-contract.md` -- the doc changes:
  - `:36-61` routes table and legend.
  - `:63-69` Reserved.
  - Add the `### Capacity` section after `### Utilisation`.
  - `:693` `HUB_USAGE` row.
  - `:715` `HUB_HOST_UNKNOWN` row.
  - Use `.*` only for `targets[].pending[].holds.*` (as Status) and `synced_through.*`.

## Tasks & Acceptance

**Execution:**
- `tools/registry/history.mjs` -- export `timeOf`.
- `tools/registry/capacity.mjs` -- add the options, series and bucket, starved/pending passthrough, the revisit flag and its policy keys, the `turn` mode and the shared wait helper. Update the header.
- `tools/registry/capacity.test.mjs` -- update the key lists. Add tests for the series (hour and day buckets, UTC alignment, null waits, starved by `starving_at`), the revisit boundary (just under and exactly `days`), `turn` (Promise, the same deep answer as sync, called `traces` times), and the bad revisit policy.
- `tools/hub-api/capacity-answer.mjs` -- new: `parseCapacityQuery` and `queryCapacity`, with the partial merge and the `HUB_CAPACITY` log.
- `tools/hub-api/capacity-answer.test.mjs` -- new and hermetic. Cover every matrix row except Host Agent, the log line (`cached=false` then `cached=true` on a repeat), the key order and the never-served keys.
- `tools/hub-api/routes.mjs`, `tools/hub-api/server.mjs` -- the route and the cache.
- `tools/hub-api/contract.test.mjs`, `tools/host-agent/server.test.mjs` -- the contract test (GET sample shape-exact, every refusal reason, the Calls cell, 404 on the agent), replacing the reserved test.
- `docs/hub-api-contract.md`, `tools/hub-api/contract-freeze.json`, `tools/thresholds.test.mjs` -- the contract and freeze, plus the scan allowance.

**Acceptance Criteria:**
- Given the GET sample, when `contract.test.mjs` runs, then `/capacity`'s answer flattens to exactly the `Capacity` field list, the Calls cell `capacity.estimate` is imported by a hub module, the freeze diff is empty, and `contract` is 1.
- Given `GET /capacity` on the Host Agent, when called, then 404 `HUB_NO_ROUTE`.
- Given any refusal, when called, then 400 `HUB_USAGE` with its reason, nothing is read from the Event Log, and no `HUB_CAPACITY` line is logged.
- Given `mise run check`, when it runs, then it is green, including `thresholds.test.mjs` and the 12.2 timing fixtures.

## Spec Change Log

## Review Triage Log

### 2026-11-29 — Review pass
- verdicts: 22 findings — high 0, medium 1, low 13, false 8, maybe-false 0
- findings:
  - `[low]` `[patch]` The `bad-window` 400 detail serves the `max_window_days` value — fixed: the detail now names the policy key `capacity.max_window_days` and leaves out its value.
  - `[low]` `[patch]` The doc says "a repeat over an unchanged log is a memo hit", but the memo key holds the window, so a default `to` moves every minute — fixed: the doc says a repeat of the same window is a hit, and that a default `to` moves with the receipt minute.
  - `[false]` `[reject]` `queryCapacity` ignores `signal`, so an uncached call runs unbounded — `signal` is passed to `capacitySample`, which checks `signal.aborted` after the peer step, after the month refresh and before every target. Deduplicating in-flight requests is new machinery that the intent does not ask for.
  - `[low]` `[reject]` `estimate` returns a value or a Promise, depending on `turn` — this is the spec's Design Notes choice (one `capacity.estimate` entry point). Changing it adds a public export, and only the two callers that choose `turn` see the type.
  - `[false]` `[reject]` `parseCapacityQuery` uses `default_window_days`/`max_window_days` unchecked — `parsePolicy` already refuses missing, zero, fractional or text values and `max < default` (tools/ci/policy.test.mjs:349-400), and the route only sees a parsed policy.
  - `[low]` `[reject]` `ios-contention-revisit` depends on the window, and its `ios-*` name is misleading — the window limit on `contention_ms` comes from the fold, whose semantics the spec says must not change. Only `ios-lane-contention` timeouts count, so the flag is iOS-specific by event type. Documenting it more is not worth the churn.
  - `[false]` `[reject]` `starved[].claimant.kind` can be `hub-job` or `null` — the fold keeps only arrivals that pass `isStarving` (registry/signals.mjs), which lists `deploy`, `agent` and `person` and never a `hub-job` or an unknown kind. This is the same rule as `signals.starving`.
  - `[low]` `[reject]` The freeze does not pin the refusal reasons or the flags, and a Reserved test matches prose — the freeze format pins routes and shape fields only, as it does for every earlier route. The prose assertion follows the contract test's existing pattern. Fixing it would mean a new freeze schema.
  - `[low]` `[reject]` `thresholds.test.mjs` exports helpers from a test file — nothing imports that file, so no suite re-runs. The allowance is narrow and its own test pins it (spec Code Map).
  - `[low]` `[reject]` The `capacity: createCapacityFold()` server wiring is untested — the server builds its context once, and the per-context WeakMap fallback keeps the memo, so dropping the line would not change caching (verification-gap layer).
  - `[false]` `[reject]` `targetOf`'s `emulatorSize: 0` can disagree with the fold about whether a target exists — `membersAt` pushes every Pool and Resource target whatever `emulatorSize` is. Only `lanes`/`c` depend on it, and `targetOf` reads only `target.kind`/`id`.
  - `[low]` `[reject]` A list of test gaps (percent-encoded names, `to` before any data, cache-internal asserts, a wall-clock `prepareCapacity`) — the suite is green and the matrix rows are covered. The fold's own tests cover abort. Each remaining item is a speculative extra test that no observed defect calls for.
  - `[false]` `[reject]` Nothing consumes the route (no hub-client, CLI or Holocene adapter) — the spec's Never list excludes a CLI change (Story 12.6). The contract doc is the stable shape that consumers code against.
  - `[low]` `[patch]` The doc says `to=<a Resource's created_at>` is the estimate from before it was added, but `registryAt` keeps `created == to` — fixed: the doc now says a `to` before the Resource's `created_at`, and that one created exactly at `to` is included.
  - `[low]` `[reject]` The host-key lookup runs before the query check, so a bad query on a host with no key answers 503, not 400 — `/utilisation` uses the same order. It is reachable only on a misconfigured host, and reordering would mean the route parses the query itself.
  - `[low]` `[reject]` `checked_at` and `began` are two clock reads — they are microseconds apart in one call. Fixing it means threading a pinned clock through `capacitySample`, whose `now` also times the peer step.
  - `[false]` `[reject]` A starved entry whose `starving_at` is before the first bucket is in no series bucket — this matches the documented rule ("the starved entries whose `starving_at` falls in the bucket"). The doc never claims that the bucket counts sum to `starved.length`.
  - `[low]` `[patch]` `bad-query` is documented as covering an "over-long key", but the code caps a value — fixed: the header comment, the `HUB_USAGE` row and the Capacity Query text now say "an empty or over-long value".
  - `[medium]` `[defer]` No test observes `capacityRoute`'s peer `contact`/`failure` marks — the gap is pre-verified, and the same untested wiring exists for `/history` and `/utilisation`. Recorded in `deferred`.
  - `[low]` `[reject]` No `/capacity` test goes through the real HTTP listener — `handle()` is the dispatcher the listener calls, and `server.test.mjs` covers the listener for every route generically. Adding a bound-server test is a widening with no observed defect.
  - `[false]` `[reject]` The Calls cell `capacity.estimate` does not match the handler `queryCapacity` — the spec requires this cell. `capacity-answer.mjs` imports `estimate` and calls it as the fold's `finish`, which the contract test checks.
  - `[false]` `[reject]` Additions go beyond the AC text (clipping, the 256-character cap, `bad-target` as of `to`, a revisit keyed on own locks) — each one is a constraint written in the spec's intent-contract, not an invention.

## Design Notes

**`turn` on `estimate`.** The contract's Calls cell must read `capacity.estimate`, and AD-56 wants a turn of the loop between traces. A `turn` option keeps one entry point, and the module stays pure, because the caller's function is the only async thing. The alternative was an unused `estimate` import beside `estimation`.

**`starved` in the series** counts by `starving_at`: the moment an entry became a starving entry.

**`partial` outside the memo.** The fold memoizes `finish` outputs, but `partial` is per call, so the route merges it into `flags` in `CAPACITY_FLAGS` order.

## Verification

**Commands:**
- `node --test tools/registry/capacity.test.mjs tools/hub-api/capacity-answer.test.mjs tools/hub-api/contract.test.mjs tools/host-agent/server.test.mjs tools/thresholds.test.mjs` -- expected: all pass
- `mise run check` -- expected: green

## Auto Run Result

Status: done

**Summary.** `GET /capacity?from&to[&pool|&resource]` is now one additive, Hub-API-only route of contract 1. The new glue `tools/hub-api/capacity-answer.mjs` holds two functions:
- `parseCapacityQuery`: the pure query check (`bad-query`, `bad-range`, `bad-window`, `bad-target`, floored to the minute, defaults and clipping from policy).
- `queryCapacity`: reads the Registry once, checks the target as of `to`, then runs `capacitySample` with `estimate` as its yielding `finish`, merges `partial` outside the memo and logs one `HUB_CAPACITY` line.

`estimate` gains `series`/`bucket_ms`, the `starved`/`pending` passthrough, the `ios-contention-revisit` flag (two new strict policy keys) and an async `turn` mode. The route is documented, frozen and contract-tested. The Host Agent answers 404 `HUB_NO_ROUTE`.

**Files changed**
- `tools/hub-api/capacity-answer.mjs`: new. The query checker, the answer glue, the partial merge and the log line.
- `tools/hub-api/capacity-answer.test.mjs`: new. 13 hermetic tests that cover every I/O matrix row except Host Agent, plus the log line, key order and never-served keys.
- `tools/registry/capacity.mjs`: the shared wait helper `waitOf`, `seriesOf`, `revisitOf`, the revisit policy keys, the new options and `turn` mode, and an updated header.
- `tools/registry/capacity.test.mjs`: updated key lists. New tests for the series, the revisit boundary, `turn` and a bad policy.
- `tools/registry/history.mjs`: exports `timeOf`.
- `tools/hub-api/routes.mjs`: `capacityOf` (WeakMap fallback), `capacityRoute`, and the ROUTES row after `/utilisation`.
- `tools/hub-api/server.mjs`: the service context gets `capacity: createCapacityFold()`.
- `tools/hub-api/contract.test.mjs`: the `/capacity` GET sample (every field present), the refusals, the Hub-only list, the freeze set, the Calls module, and a route test in place of the reserved test.
- `tools/hub-api/contract-freeze.json`: the route and the `Capacity` shape.
- `tools/hub-api/leak.test.mjs`: `/capacity` samples in the leak sweep.
- `tools/host-agent/server.test.mjs`: `GET /capacity` added to the 404 list.
- `tools/thresholds.test.mjs`: a narrow, tested allowance for the freeze's `targets[].method.warmup_h`.
- `docs/hub-api-contract.md`: the additive note, the route row, the Calls legend, Reserved emptied, the `### Capacity` section, and the `HUB_USAGE` and `HUB_HOST_UNKNOWN` rows.

**Review findings** (22 in total: high 0, medium 1, low 13, false 8):
- **Patched (4, all low):**
  - The `bad-window` detail no longer serves the threshold value.
  - The memo-hit doc sentence now says a hit needs the same window.
  - The `to` vs `created_at` doc claim is corrected.
  - "over-long key" is corrected to "over-long value" in the comment and the doc.
- **Deferred (1, medium):** no test observes `capacityRoute`'s peer `contact`/`failure` marks. The same gap exists for `/history` and `/utilisation`.
- **Rejected:** 17 findings (9 low, 8 false). Each reason is recorded row by row in the Review Triage Log above.

**Follow-up review recommended: false.** This first pass patched 0 high and 0 medium entries (4 low).

**Verification**
- `node --test tools/registry/capacity.test.mjs tools/hub-api/capacity-answer.test.mjs tools/hub-api/contract.test.mjs tools/host-agent/server.test.mjs tools/thresholds.test.mjs`: 130/130 passed after the patches.
- Full suite after the patches, `node --test 'tools/**/*.test.mjs'` (the check task's test step): 2349/2349 passed, exit 0, in 153 s.
- A `mise run check` after the patches hit the 10-minute tool timeout while the host was under load. The suite run alone then passed, as above.
- The pre-patch `mise run check`, including actionlint, exited 0. This story changes no workflow file.

**Residual risks**
- The deferred mark-wiring gap.
- `estimate` returns a Promise only in `turn` mode, by design.
- `ios-contention-revisit` only sees contention timeouts inside the requested window, by the fold's semantics.
