---
title: 'Story 12.3: The replay is bounded, deterministic and honest about its range'
type: 'feature'
created: '2026-11-29'
status: 'done'
baseline_revision: '7a325d34a1d27c7a9102fee4b5370f2f79cd86e5'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-12-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Stories 12.1 and 12.2 build each target's trace records, but nothing turns them into the one-more-device figure yet. `/capacity` (12.5) needs a pure, deterministic estimator that replays the logged history at c and c + 1. It must state the range and its basis, and it must report the measured figures from logged outcomes (AD-51, AD-53, FR-19).

**Approach:** Create `tools/registry/capacity.mjs`, a pure module in the `eta.mjs` style. It exports `replay`, which runs one deterministic walk of one trace under one scenario at c or c + 1. It also exports `estimation`, a generator that yields between traces, and `estimate`, which drains that generator. `estimate` returns `{target, members, c, window, method, measured, replay: {c, c_plus_1}, savings_hours_per_week, fidelity, flags}`. Story 12.4 adds `model`, `sample`, `pinned_share`, `low_data` and its own flags to the same object.

## Boundaries & Constraints

**Always:**
- Pure: no I/O, no `Date.now`/`new Date()` for the clock, no `Math.random`, no timer, and inputs are never mutated. The same input gives a deep-equal output. Import `percentile` from `tools/ci/lib/eta.mjs`, and write no second percentile, fold or event reader. Read only trace records (`{host, key, class, member, arrival_ms, deadline_ms, start_ms, end_ms, outcome, hold_ms}`), never an event.
- `estimate(trace, {target, members, window, policy, notes = []})`: `members` is the target's lane list in member order (the fold's `lanes`, which a record's `member` names), and `c = members.length`. `window` is `{from, to}` in ms or ISO. `policy.capacity` supplies `warmup_h` and `fidelity_band`. A bad window (to ≤ from, or not finite) or a missing policy key throws `TypeError`.
- **Walk:** take the records with `class` pinned or flexible and `arrival_ms` in `[from − warmup_h, to)`, ordered by `arrival_ms`, then host rank (`linux`, `mac`, then others), then `key` (`month:offset`, compared as a string). Fixed records with `end_ms > from − warmup` become blocks on their `member`.
- **Placement:** a pinned request takes its own member. If that member is null or not in `members`, it takes whichever of the c real members frees first, never the hypothetical one. A flexible request takes the member with the earliest feasible start, ties in member order. The feasible start on a member is `max(arrival, free_at)`, pushed past every block it would overlap for the hold's length. The c + 1 run appends one hypothetical member last, with no pinned demand and no blocks.
- **Hold:** a record's own `hold_ms` when it held in reality. Otherwise the hold is imputed: the scenario's quantile of the served holds of the same class in the trace being replayed. If that class has no served holds, use the other class; if neither has any, use 0.
- **Abandonment:** a request is abandoned when its replayed start is after its `deadline_ms`. Under `leave`, it books nothing and waits `deadline − arrival`. Under `wait`, it waits until served and books its hold. Every wait is capped at `to`, and a start that never comes (no member) is treated as `to`.
- **Scenarios** (exported frozen `SCENARIOS`): optimistic `{quantile: 0.25, grace: false, abandon: 'leave'}`, mid `{0.5, true, 'leave'}`, pessimistic `{0.75, true, 'wait'}`. `grace: false` drops the fixed records whose outcome is `grace`.
- **Traces:** the full trace plus one leave-one-day-out trace per day of the window. Days run in 24 h steps from `from`; the last day may be shorter. A left-out day removes the pinned and flexible arrivals inside it and keeps every block and the warm-up. There are no leave-one-day-out traces when the window holds fewer than 2 days. `method.traces = 1 + their count`, and `method.scenarios = 3`.
- **Figures:** each replay figure (`wait_mean_ms`, `wait_p95_ms`, `abandoned` as a share) is computed over the window's arrivals (`[from, to)`). It is a range `{lo, hi}`: `lo` is the minimum over the traces of the optimistic run, and `hi` is the maximum over the traces of the pessimistic run. If they invert, they are swapped, so `lo ≤ hi` always. A figure with no arrivals is null, and nulls are skipped. `transient` is `false` here (12.4 sets it).
- **Savings:** per trace and scenario, `(total wait at c − total wait at c + 1) / weeks`, in hours. `weeks` is the window length, less the left-out day for a leave-one-day-out trace. The range is the optimistic minimum and the pessimistic maximum, swapped if they invert.
- **Measured** (window arrivals and logged outcomes only): `arrivals_per_week`; `hold_mean_ms` and `hold_var_ms2` (sample variance, n − 1, null under 2) over served records; `wait_mean_ms`/`wait_p95_ms`, where a served record waits to `start_ms`, a `timeout` to `min(deadline, to)` and a `censored` one to `min(deadline, to)`, and `cancel`/`prune` records are left out, because the trace carries no end for them; `utilisation`, the mean over members of the union of logged busy spans (served `start_ms..end_ms` plus fixed blocks) clipped to `[from, to)`, over the window length (null when c = 0); and `abandoned_share`, timeouts over arrivals.
- **Fidelity:** `replay(c, full trace, mid).wait_mean / measured.wait_mean_ms`. It is null, with no flag, when the measured mean is 0 or null. Outside `fidelity_band` it raises `model-mismatch`. Zero flexible arrivals in the window raise `no-flexible-demand`. Flags come from the exported frozen `CAPACITY_FLAGS` (the closed set of 7), in that order.
- `estimation` yields once after each trace's runs, then returns the answer. Draining it gives exactly `estimate`'s answer. Waits are rounded to whole ms; shares, hours and fidelity are rounded to 4 decimals. `method.notes` is the caller's notes plus the module's notes on the range basis and on the measured-wait rules.

**Never:** a random generator anywhere in the module, Erlang B/C, `model`, the `low-data`, `transient` or `high-abandonment` flags (12.4), a route, contract or CLI change (12.5/12.6), a change to `capacity-fold.mjs`'s output, the addendum's `(Wq(c) − Wq(c+1)) × arrivals` formula, or reading an event.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Ties | two flexible arrivals at one ms, `mac` key before `linux`; c = 2, both free | `linux` walks first and takes member 1 | — |
| Fixed block | pinned 30-min hold arrives 5 min before a 60-min block on its member | start pushed to the block's end; wait = 65 min | — |
| Imputed hold | flexible timeout in reality, served in replay; served flexible holds 10/20/30/40 min | books p25 = 17.5 min (opt), p50 = 25 (mid), p75 = 32.5 (pess) | — |
| Abandonment | busy member, patience 5 min | leave: books nothing, waits 5 min, abandoned 1; wait: served later, abandoned still 1 | — |
| LOO range | 3-day window, all congestion on day 2 | `lo` is from the trace without day 2 (lower than the full trace) | — |
| Paired savings | 2 flexible overlapping arrivals on a 1-member Pool | c + 1 wait 0; savings = c's total wait / weeks, per scenario | — |
| Single Resource | all pinned | savings `{0, 0}`, flag `no-flexible-demand` | — |
| Bad window | `to ≤ from` | — | `TypeError` |

</intent-contract>

## Code Map

- `tools/hub-api/capacity-fold.mjs:363-381` -- the trace record the estimator reads: `member` is `laneOf(lock)` (a Resource id, or `emulator-N` for the emulator), `outcome` is `acquire|timeout|cancel|prune|censored` for demand and `hub-job|admin|grace` for blocks, and `hold_ms` is null when nothing was held. `:389` is the sort order (arrival, host rank, key). `:391` is the per-target object `{target, members, lanes, c, trace, excluded, notes}`: 12.5 calls `estimate(t.trace, {target: t.target, members: t.lanes, window, policy, notes: t.notes})`. `:599` is the `finish(target, {turn})` seam that will drain `estimation` with a `turn()` per yield.
- `tools/ci/lib/eta.mjs:25` `percentile(sorted, p)`: the one percentile (linear interpolation). It works on a sorted `Float64Array` too. `:1-20` is the header style to copy (pure, what it reads, what it answers).
- `tools/ci/policy.json:62` `capacity`: `warmup_h` 24, `fidelity_band` [0.5, 2].
- `tools/deploy-path.test.mjs:16` `FORBIDDEN` already holds `tools/registry/`, so the deploy path cannot import the new module, and no conformance edit is needed.
- `tools/ci/lib/source-scan.mjs` `strip`: for the source assertion (no `Math.random`, `Date.now`, `new Date(`, `setTimeout`, `setInterval`, `node:fs`, or `capacity-fold`/event imports).
- `tools/registry/signals.mjs`: the precedent for a pure registry module with frozen exported constants and a header comment.

## Tasks & Acceptance

**Execution:**
- `tools/registry/capacity.mjs` -- create the module: `SCENARIOS`, `CAPACITY_FLAGS`, `replay(trace, {members, window, policy, scenario, extra = false})` → `{arrivals, total_wait_ms, wait_mean_ms, wait_p95_ms, abandoned, abandoned_share}` (`scenario` is a `SCENARIOS` key or an object), `estimation` (a generator) and `estimate`. Share the per-trace preparation (sorted walk, blocks per member, served-hold lists) between runs so each trace is prepared once.
- `tools/registry/capacity.test.mjs` -- write hermetic hand-trace tests: every matrix row; determinism (two calls deep-equal, input unchanged after `structuredClone` compare); `lo ≤ hi` for every range over a deterministic sweep of generated traces (an LCG inside the test); `estimation` yields `traces` times and drains to `estimate`'s answer; measured figures (utilisation union, variance, cancel left out of waits, censored capped); fidelity null on a zero measured wait and `model-mismatch` outside the band; and the source scan. Add a smoke test: 6 000 requests over 30 days on one target, timing logged only.

**Acceptance Criteria:**
- Given `capacity.mjs`, when its stripped source is scanned, then it imports only `../ci/lib/eta.mjs` (for `percentile`) and holds no `Math.random`, clock read, timer or file I/O.
- Given any trace, when `estimate` runs twice on deep-equal inputs, then the answers are deep-equal and the inputs are unchanged.
- Given any answer, when its ranges are read, then every non-null `{lo, hi}` has `lo ≤ hi`, and `savings_hours_per_week` is the paired difference, never the `Wq × arrivals` formula.
- Given `mise run check`, when it runs, then it is green.

## Spec Change Log

## Review Triage Log

### 2026-11-29 — Review pass
- verdicts: 31 findings — high 0, medium 0, low 25, false 6, maybe-false 0
- findings:
  - `[low]` `[reject]` (blind) Replay and measured waits cover different sets: the replay keeps `cancel`/`prune` arrivals and the measured wait leaves them out, so fidelity compares unlike sets. This is the spec's deliberate rule, because the AD-52 trace shape has no end time for them, and the method notes say so. Cancels and prunes are rare, so the skew is small. Aligning the sets would mean a second wait population in `walk` (a new branch) and a different fidelity definition from AD-53.
  - `[low]` `[reject]` (blind) "Bounded" is not enforced: no cap on window or trace size. 12.5's `bad-window` refusal caps every window at `capacity.max_window_days` (30) before the estimator runs, which is the same refutation as 12.2's `monthsFor` row. The 200 ms CPU budget is Story 12.4's AC. Measured here: 6 000 requests, 31 traces, about 80 ms.
  - `[false]` `[reject]` (blind) The generator does not yield at the expensive points (`contextOf`, `measure`). Each of those is one sort or one pass over the trace, cheaper than one trace's five walks, so no slice is longer than one trace (AD-56). The whole 6 000-request, 31-trace answer takes about 80 ms.
  - `[low]` `[reject]` (blind) `lowHigh` swaps an inverted range silently, so the sweep's `lo ≤ hi` holds by construction. The swap is the spec's chosen guard: lo/hi keep their stated meaning in the monotone case, and an inversion only happens on a non-monotone trace. A flag or note would add surface the closed flag set does not have.
  - `[low]` `[reject]` (blind) Malformed or unmatched records are dropped, and an orphan pinned request is reassigned, without a count. The only producer is `capacity-fold.mjs`, which emits records whose `member` is a current lane. Reassignment is the spec's rule. Counting would add answer surface.
  - `[low]` `[reject]` (blind) `members` is not checked for duplicates. The caller passes the fold's `lanes`, which are unique: `membersAt` builds them from `match()` ids or from `emulator-1..c`. A guard for an unreachable input adds complexity.
  - `[low]` `[patch]` (blind) `fidelity` and the `model-mismatch` check were two expressions (unrounded vs rounded) and could disagree at a band edge. Fixed: the ratio is computed once, and the flag is raised from the served `fidelity`.
  - `[low]` `[patch]` (blind) `whole`/`four` turn a NaN into 0. The only NaN source is a custom scenario quantile outside 0..1, so this is grouped with the edge-case quantile row. Fixed: `scenarioOf` rejects such a quantile with a `TypeError`, and a test pins it.
  - `[low]` `[reject]` (blind) Leave-one-day-out days are anchored at `from`, and a non-aligned window gets a short last day. This is the spec's rule. Front doors send `from = to − n days`, so their days are whole. A short last slice barely changes the range, and keeping blocks on a left-out day is deliberate (blocks are not demand).
  - `[false]` `[reject]` (blind) The answer depends on input order for duplicate `(host, key)` demand. The fold emits one demand record per log position, so `(host, key)` is unique. Blocks that tie on start and end are interchangeable for the push rule, so the output does not depend on input order.
  - `[low]` `[patch]` (blind) No test shows a pinned request never lands on the hypothetical member. Grouped with the verification-gap row below. Fixed: a test places orphan pinned requests (null and unknown member) on `['a','b']` with `extra` false and true.
  - `[low]` `[reject]` (blind) No tests cover a non-list `notes`/`members`, a malformed scenario, a negative warm-up or an inverted band. These are guard paths for an internal caller, and the window and policy guards are already pinned. More tests here add little.
  - `[low]` `[reject]` (blind) `structuredClone(target)` can throw `DataCloneError`. The target comes from the fold's JSON-shaped `target`, so this is unreachable.
  - `[low]` `[patch]` (blind) The header line "arrival order (host rank, then key, break ties)" was garbled. Fixed: it now reads "in arrival order, ties broken by host rank, then key".
  - `[false]` `[reject]` (blind) `CAPACITY_FLAGS` lists flags this module never raises. That is by design: it is the closed set of AD-54 that 12.4 and 12.5 raise into, and the header says which story raises which flag.
  - `[low]` `[patch]` (edge) A 1.2-day window got leave-one-day-out traces (`ceil(span/day) >= 2`), but the spec says none under 2 days. Fixed: the gate is now `to − from ≥ 2 days`, and a 1.5-day window gives `traces === 1` in the test.
  - `[low]` `[reject]` (edge) No window-length cap. Same as the blind "bounded" row: 12.5's `bad-window` caps the window first.
  - `[low]` `[patch]` (edge) A scenario quantile outside 0..1 gives NaN. Grouped with the blind NaN row; fixed by the same `scenarioOf` check.
  - `[low]` `[patch]` (edge) `hostRank` read inherited properties (`constructor`), which gives a NaN comparator. Fixed: it uses `Object.hasOwn`.
  - `[low]` `[reject]` (edge) A fixed block with `end_ms` before its start. The fold sets `hold.end = max(start, end)` and keeps a grace span only when `end > start`, so this is unreachable. A guard adds a branch.
  - `[false]` `[reject]` (edge) An acquired record still held at the trace end has `hold_ms` null. The fold closes every open Hold at `min(expires, to)` (`capacity-fold.mjs:254`), so a served record always has `start_ms`, `end_ms` and `hold_ms`.
  - `[low]` `[reject]` (edge) Cancel/prune population mismatch in fidelity. Same as the first blind row.
  - `[low]` `[reject]` (edge) `measure` drops an `acquire` record with no finite `start_ms`. The fold gives every served record a start (see the row above). An `acquire` that opened no Hold (a non-lease/job `hold_kind`) is not a case the v1 vocabulary writes for demand.
  - `[low]` `[reject]` (edge) A truthy non-boolean `extra` runs at c. `extra` is documented as a boolean, and the only callers (the property test, 12.5's `finish`) pass booleans. A throw adds a guard.
  - `[low]` `[reject]` (edge) `structuredClone(target)` fails late. Same as the blind row: the target is JSON-shaped.
  - `[low]` `[reject]` (edge) A caller could mutate the trace between generator steps. `estimate` drains the generator synchronously, and 12.5's `finish` gets a built target that nothing else touches. Snapshotting would copy the trace on every call.
  - `[low]` `[reject]` (edge) Duplicate members. Same as the blind row: the fold's lanes are unique.
  - `[low]` `[patch]` (verification-gap) Orphan pinned placement was unverified for c ≥ 2. Choosing member 0, the latest-freeing member, or the hypothetical member would all have passed. Fixed: the new test asserts wait 0 (takes the free `b`), 90 min when `b` is busier (takes `a`), and 90 min with `extra: true` (never the hypothetical member).
  - `[low]` `[reject]` (verification-gap other) `measure` drops an `acquire` with no start. Same as the edge row.
  - `[false]` `[reject]` (intent) Reading C, "bounded" meaning a runtime cap, is not asserted, because the smoke test only logs its time. The epic splits these bounds: the 200 ms CPU fixture is Story 12.4's AC and the window cap is 12.5's `bad-window`. In 12.3, "bounded" means the replay's span (window plus warm-up) and its fixed trace and scenario count, which the tests pin.
  - `[false]` `[reject]` (intent) Reading B, the estimator wired to a live surface, does not apply. The epic puts the route in 12.5 and the CLI in 12.6, and this story's surface is the pure function they call.

## Design Notes

`estimation` is the bridge to AD-56's "the replay yields between traces": 12.5's `finish` does `for (let step = gen.next(); !step.done; step = gen.next()) await turn();`, so the estimator stays pure and synchronous. The abandoned count under `wait` still counts starts after the deadline, so the abandonment range stays monotone with congestion, and `lo ≤ hi` holds without the swap in the normal case. The measured wait leaves out `cancel`/`prune`, because the fixed trace shape (AD-52) has no terminal time for them. The method notes say so.

## Verification

**Commands:**
- `node --test tools/registry/capacity.test.mjs` -- expected: all pass
- `mise run check` -- expected: green

## Auto Run Result

Status: done

**Summary.** Story 12.3 adds `tools/registry/capacity.mjs`, the pure, deterministic capacity estimator (AD-51, AD-53, FR-19). It imports only `percentile` from `eta.mjs`. It reads no event, file, env or clock, uses no random generator or timer, and never mutates its inputs.
- `replay`: one walk of one trace under one scenario at c or c + 1.
  - Walk order: by arrival, ties broken by host rank and then key, with the `warmup_h` warm-up first.
  - Placement: a pinned request takes its own member; an orphan pinned request takes the real member that frees first. A flexible request takes the earliest feasible member, ties in member order.
  - Blocks: starts are pushed past fixed blocks; grace blocks are dropped in the optimistic scenario.
  - Holds: a request that never held gets an imputed hold at the scenario's quantile of same-class served holds.
  - Abandonment: under leave, the request books nothing and waits to its deadline; under wait, it is served late and still counted abandoned.
  - Waits are capped at `to`.
- `estimation`: a generator that yields once per trace, the seam 12.5's `finish` turns on. `estimate` drains it.
- The answer:
  - `replay.{c, c_plus_1}` ranges: the optimistic minimum and the pessimistic maximum over the full trace and every leave-one-day-out trace, which exist only for a window of at least 2 days. A range is swapped if inverted, so `lo ≤ hi`.
  - Paired `savings_hours_per_week`.
  - `measured` figures from logged outcomes only, including utilisation as the union of busy spans and blocks.
  - `fidelity` from the mid scenario.
  - Flags `no-flexible-demand` and `model-mismatch`, from the frozen closed set `CAPACITY_FLAGS`.

**Files changed.**
- `tools/registry/capacity.mjs`: new. `SCENARIOS`, `CAPACITY_FLAGS`, `REPLAY_NOTES`, `replay`, `estimation`, `estimate`.
- `tools/registry/capacity.test.mjs`: new, 29 hermetic hand-trace tests. They cover:
  - every matrix row, with ties made observable
  - orphan pinned placement, grace blocks, the warm-up and the window-end cap
  - determinism and the untouched input
  - `lo ≤ hi` over a 25-seed LCG sweep
  - the generator's yields
  - the measured figures and fidelity
  - the source scan and a 6 000-request smoke run
- `_bmad-output/implementation-artifacts/spec-12-3-the-replay-is-bounded-deterministic-and-honest-about-its-range.md`: this spec.

**Review.** 31 findings: 6 entries patched (9 rows, all low), 0 deferred, 22 rejected (16 low, 6 false). Each rejection's reason is in the triage log above.
- Patched:
  - fidelity and its flag come from one value
  - scenario quantile limited to 0..1
  - header wording
  - leave-one-day-out traces need at least 2 days
  - `hostRank` uses `Object.hasOwn`
  - a test for orphan pinned placement with c ≥ 2 and `extra`

**Follow-up review recommendation:** false. Patched by entry verdict: high 0, medium 0, low 6.

**Verification.**
- `node --test tools/registry/capacity.test.mjs`: 29 pass. The smoke run (6 000 requests, 30 days, 31 traces) takes about 82 ms.
- `mise run check` (actionlint plus the full suite) exits 0 with 2312/2312 passing after the patches. It was 2310/2310 before review.

**Residual risks.**
- `method` carries `traces`, `scenarios` and `notes` but not AD-55's `name: "btr"` or `warmup_h`. `tools/thresholds.test.mjs` only lets a policy key be read as a literal `policy.capacity.<key>`, so 12.5 should add both when it shapes the route's answer.
- Fidelity compares a replay mean over every window arrival with a measured mean that leaves out `cancel`/`prune`, because the trace has no end time for them. The method notes say so.
- The estimator has no size cap of its own. It relies on 12.5's `bad-window` (30 days), and the 200 ms CPU fixture is 12.4's.
- `transient` is always `false` until 12.4 adds the model.
- Nothing is owed by an operator: every acceptance criterion is met inside the repo.
