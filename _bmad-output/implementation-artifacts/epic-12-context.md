# Epic 12 Context: Ask how much waiting one more device would save

<!-- Generated from planning artifacts. Regenerate with compile-epic-context if planning docs change. -->

## Goal

For any Pool or Resource and any window, the hub answers "how much waiting would one more device save?" from the Event Log. Every answer carries measured figures always, a replayed range at one more Resource always, a modelled point only where the math is valid, and its sample size, method and flags. It is served over `GET /capacity` and printed by `hub-device capacity`. All of it lives in the `mobile-deploy-hub` repo and ships as its own hub release (Story 12.7). Every number is computed in the hub; the Holocene page (Epic 16) only renders. Measurement is deterministic and bounded: no random generator, no timer, no stalled event loop.

## Stories

- Story 12.1: The demand sample is defined once
- Story 12.2: The fold advances on request and never blocks the loop
- Story 12.3: The replay is bounded, deterministic and honest about its range
- Story 12.4: The modelled number appears only where it is valid
- Story 12.5: GET /capacity is one additive route of contract 1
- Story 12.6: hub-device capacity asks the Hub API
- Story 12.7: Ship the capacity release

## Requirements & Constraints

- Measured figures (arrivals per week, hold mean and variance, wait mean and p95, utilisation, abandoned share) always come from logged outcomes, never from a replay. The one-more-device figure is a `{lo, hi}` range, never a lone point; `lo ≤ hi`.
- Savings are hours per week, from the paired difference of replayed total waiting at c and c + 1. The addendum's `(Wq(c) − Wq(c+1)) × arrivals` formula is deliberately not used (it double-counts mixed and abandoned demand).
- Every answer states `low_data`, `method`, sample size, window, utilisation and `pinned_share`. Flags come from a closed set: `low-data`, `no-flexible-demand`, `high-abandonment`, `model-mismatch`, `transient`, `partial`, `ios-contention-revisit`.
- A single-Resource target is all pinned demand, so its saving is 0 with `no-flexible-demand`. `GET /capacity?to=<a Resource's created_at>` must reproduce the estimate shown before that Resource was added (SM-5).
- Method notes must say that membership uses current attributes (a `registry-*` event names only changed keys) and that a no-wait try on a busy lock writes no event, so arrivals are undercounted while busy.
- Performance (NFR-7): one-target answer at realistic size within 200 ms; 30 000-request one-target fixture and an unfiltered realistic answer (about 6 000 requests per 30 days) each under 1 s wall time with yields; a 6 000-request one-target replay under 200 ms CPU.
- Hub code is Node 24 ESM `.mjs` with `node:` builtins, no dependencies, hermetic `node --test` fixtures. Nothing in the deploy path imports a v1c module (conformance table extended). The ship story needs `mise run check` green on Node 24 and 26, `mise run release -- X.Y.Z`, and `hosts:install` on both hosts (operator actions).

## Technical Decisions

- **One owner (AD-50):** the hub computes; the CLI and page print or render the same answer. No threshold or statistic lives in a consumer. Thresholds exist only in `policy.json`: the strict `capacity` block (`admin_hold_min`, `default_window_days`, `max_window_days`, `warmup_h`, `model_max_pinned_share`, `abandon_flag_share`, `fidelity_band`, `contention_revisit_count`, `contention_revisit_days`) already exists. The one low-data threshold is `queue.eta_low_data_min_holds`; add no second key.
- **Split of modules (AD-51, AD-52):** `tools/hub-api/capacity-fold.mjs` alone turns events into trace records `{host, key, class: pinned|flexible|fixed, member, arrival_ms, deadline_ms, start_ms, end_ms, outcome, hold_ms}`. `tools/registry/capacity.mjs` is pure (no I/O, no clock, no random, `eta.mjs` style), exports `estimate` and `replay`, reads only trace records plus the fold's side products (`starved`, `pending`, excluded counts, `ios-lane-contention` times), and never reads an event. Reuse `percentile` from `eta.mjs`; write no second percentile, fold or event reader. Use `match()` (AD-33) as the one matcher.
- **Demand definition (AD-52):** arrivals are Hold requests by `deploy`, `agent` or `person` Claimants. The arrival time is the `request` event's `ts`. The outcome is the first terminal event per request id or `lease_id`. Job waits join by `(host, lock, repo, run, attempt, job)`. A no-wait `acquire` is an arrival with wait 0 and patience 0. Any `timeout` is abandonment; a still-waiting request is censored at its `deadline_at`. Excluded from arrivals but kept as fixed blocks on their device: `hub-job`, internal, smoke and administrative Holds, plus `idle_while_reserved` grace spans. `reclaim` holds are cut back to `last_alive_at`. Pool membership is derived at the window's `to` from current `registry.json` records (registered and not retired at `to`), not from `/pools`.
- **Replay (AD-53):** arrival-ordered, with a warm-up. A pinned request takes its own member; a flexible one takes the member that frees first. Starts are pushed past fixed blocks. Imputed holds use the scenario's quantile. Optimistic (p25, no grace blocks, abandoners leave at deadline) and pessimistic (p75, grace blocks, abandoners wait) scenarios run over the full trace plus every leave-one-day-out trace. Fidelity is mid-scenario replay over measured mean wait, and outside `fidelity_band` it raises `model-mismatch`.
- **Model (AD-54):** Erlang C times Allen-Cunneen, flexible demand only, with Erlang B by stable recursion. `model` is `null` on low data, high pinned share, or fewer than 3 flexible arrivals. With `E ≥ c` it is an unstable object and the replay is `transient`. Never compute Erlang A.
- **Fold mechanics (AD-56):** copies `utilisation.mjs`. It keeps per-host `{month: size}` positions, reads appended bytes through `openReader` in 256 KiB chunks with `setImmediate` yields, re-reads any month that grew, and calls `coverPeers`. It is memoized by `(target, from, to, positions)` with floored times. No timer, no start-up work, main thread (a worker only if the timing fixtures fail). Import `isStarving` and `pendingOpen` from `signals.mjs`; never restate them.
- **Route (AD-55):** `GET /capacity?from&to[&pool|&resource]` is Hub API only; the Host Agent answers 404 `HUB_NO_ROUTE`. `/capacity` joins the Hub-only exclusion list in `contract.test.mjs`. The refusals are `HUB_USAGE` 400 (`bad-query`, `bad-range`, `bad-window`, `bad-target`), raised before any read. `from` and `to` are floored to the minute. The contract doc moves the row out of `## Reserved`, `Calls` reads `capacity.estimate`, `contract-freeze.json` is extended, and `contract` stays 1. The log line `HUB_CAPACITY` carries `target`, `window`, `ms` and `cached`. The `ios-lane` target raises `ios-contention-revisit` on enough contention timeouts in the revisit window.
- **CLI (AD-50, AD-17):** `hub-device capacity [--pool|--resource] [--days n | --from --to] [--json]` asks the Hub API (`--days` sends `to` as the clock floored to the minute). It exits with the existing Hub API-down code when the API is down. Existing commands, exit codes and `--json` shapes stay unchanged.
- **Testing (AD-51):** the M/M/c property test uses a mulberry32 generator with seed 1 inside the test file. It replays 400 000 arrivals and the mean wait must be within 5 % of `Wq` (8 % at E = 2.4, c = 3). Closed-form vectors are pinned (E = 1.2, c = 2 gives `Wq = 0.5625·h`; E = 0.5, c = 1 gives `Wq = h`). UJ-4's figures never serve as an oracle.

## Cross-Story Dependencies

- 12.1 defines the trace and side products that 12.2 (the fold's mechanics), 12.3 and 12.4 (`capacity.mjs`) and 12.5 (route output) all consume. 12.3 comes before 12.4 (the model shares the flexible sample and flags). 12.5 needs 12.1 to 12.4; 12.6 needs 12.5; 12.7 ships everything.
- Depends on Epic 11: `signals.mjs` predicates (`isStarving`, `pendingOpen`), the strict `capacity` policy block, the timeout `holds` field and the claimant kind on waiter rows.
- Depends on v1b's `utilisation.mjs`, `openReader`, `coverPeers` and the log replication for the fold's mechanics.
- Epic 16's page and Epic 15's module only render `/capacity` and ship after this hub release (two-train order: every hub epic ships before the Holocene page).
- Epic 13's probe is independent and tolerates this epic's absence.
