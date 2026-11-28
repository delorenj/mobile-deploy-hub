---
name: 'Hub Resource Registry v1c'
type: architecture-spine
purpose: build-substrate
altitude: feature
paradigm: 'the hub decides, Holocene shows: hub-computed judgements (Capacity Estimate, starvation, pending, away) served additively over the v1b hub-and-spoke control plane, rendered by a Holocene L4 page through a server-side module and stream relay'
scope: 'v1c of the Hub Resource Registry: the Capacity Estimate and the starvation signal in the hub (FR-19, FR-20); the Control Surface as a Holocene page in ~/code/33GOD/holocene (FR-24 to FR-28); the observability v1b deferred. Contract 1 stays frozen; every v1c addition is additive.'
status: draft
created: '2026-11-28'
updated: '2026-11-28'
binds: [FR-19, FR-20, FR-24, FR-25, FR-26, FR-27, FR-28, NFR-3, NFR-4, NFR-5, NFR-6, NFR-7, NFR-8, AD-17, AD-18, AD-19, AD-22, AD-23, AD-25, AD-26, AD-27, AD-31, AD-35, AD-36, AD-37, AD-38, AD-40, AD-41, AD-42, AD-43, AD-44, AD-46, AD-48, AD-49]
sources:
  - _bmad-output/planning-artifacts/prds/prd-mobile-deploy-hub-2026-11-21/prd.md
  - _bmad-output/planning-artifacts/prds/prd-mobile-deploy-hub-2026-11-21/addendum.md
  - _bmad-output/planning-artifacts/prds/prd-mobile-deploy-hub-2026-11-21/.memlog.md
  - _bmad-output/planning-artifacts/architecture/architecture-mobile-deploy-hub-v1a-2026-11-23/ARCHITECTURE-SPINE.md
  - _bmad-output/planning-artifacts/architecture/architecture-mobile-deploy-hub-v1b-2026-11-24/ARCHITECTURE-SPINE.md
  - docs/hub-api-contract.md
  - ~/code/33GOD/holocene (apps/api/src/candybar.ts, apps/web/app/candybar/*, AGENTS.md)
  - reviews/sweep-hub-capacity-seams.md
  - reviews/sweep-holocene-template.md
  - reviews/sweep-hub-docs-and-doctrine.md
  - reviews/sweep-tech-and-math.md
companions: []
---

# Architecture Spine: Hub Resource Registry v1c

## Design Paradigm

**The hub decides, Holocene shows.** The v1b control plane stands unchanged underneath: disk is the only state, `lock.mjs` owns every protocol path, and the Hub API and Host Agent are stateless loopback services over one Claims library (AD-1, AD-23, AD-24). v1c adds two kinds of thing and keeps them apart.

- **Judgements live in the hub.** The Capacity Estimate, starvation, pending deliveries, away and retire suggestions are computed by hub code from the Event Log, the Registry and the status views. They are served as additive fields and one additive route of contract 1, as absolute times and figures, so every reader applies only its own `now`.
- **Display lives in Holocene.** The Control Surface is a component page in Holocene, the L4 control surface. It consumes the contract and owns no primitive: it holds no threshold, folds no history, computes no statistic and keeps no Hold. Its API module calls the Hub API server-side, relays its stream, and forwards an allowlist of writes.
- **Nothing points up.** The hub never calls Holocene. The deploy path never depends on v1c (AD-25).

| Layer | Lives in | May import or call |
| --- | --- | --- |
| Pure functions (v1b + v1c) | `tools/ci/lib/eta.mjs`, `tools/registry/{match,history,capacity,signals}.mjs` | nothing; data comes in as arguments (`capacity.mjs` imports `percentile` from `eta.mjs`) |
| Hub API folds (v1b + v1c) | `tools/hub-api/{utilisation,capacity-fold,pending}.mjs` | `events.mjs` (`readEventsFrom`), `tools/hub-api/history.mjs` (`openReader`, `coverPeers`; `pending.mjs` never calls `coverPeers`), the pure functions |
| Hub front doors | `tools/hub-api/*`, `tools/host-agent/*`, `tools/device/hub-device.mjs`, `tools/device/forward.mjs` | v1b's set plus the v1c pure functions and folds |
| Health probe (v1c) | `tools/probe/health-probe.mjs`, run by the Candybar job `mobile-deploy-hub-health` | `tools/hub-client.mjs` (reads of the Hub API only), `node:` builtins |
| Holocene API module (v1c) | `holocene/apps/api/src/mobile-deploy-hub.ts`, `apps/api/src/sse-relay.ts` | the Hub API over loopback HTTP, through an injected `fetchImpl` (default `undici.fetch`) and `baseUrl` |
| Holocene page (v1c) | `holocene/apps/web/app/mobile-deploy-hub/*`, shared client stream in `apps/web/app/hub/` | the Holocene module's `/api/modules/mobile-deploy-hub/*` only |
| Deploy path (v1a, unchanged) | `tools/ci/commands/*.mjs`, `tools/catchup/*.mjs` | never anything v1b or v1c adds; the one v1c touch is the additive `holds` field on `timeout` events, written by `lock.mjs` (AD-58) |

## Inherited Invariants

All 49 decisions of the v1a and v1b spines bind v1c read-only, by their original ids. Every v1c AD builds on them; none reopens one. The ones v1c leans on hardest:

| Inherited | From parent | Binds here |
| --- | --- | --- |
| AD-1 One protocol owner [ADOPTED] | v1a spine | The additive `holds` field on `timeout` events (AD-58) is written by `lock.mjs`'s own event path; nothing in v1c writes a lock dir. |
| AD-2 Layout versioned and additive | v1a spine | Every new event field and status field is additive; pinned readers ignore them. |
| AD-6 One queue view | v1a spine | Signals read `queueView`/`statusView` output; nothing recomputes place or blocking. A no-wait try still writes no event (a known capacity bias, AD-52). |
| AD-9 Event Log exactly once, never fatal | v1a spine | Only `lock.mjs` appends; v1c services read the log and never write it. |
| AD-11 Queue tuning is policy | v1a spine | v1c tuning goes in strict policy blocks (AD-60). |
| AD-17 The CLI only grows | v1a spine | `hub-device capacity` and the Signals section of `hub-device status` are additive (AD-50). |
| AD-18 The ETA is a pure function | v1a spine | Capacity is a separate pure function; it does not reuse the ETA's claimant-kind filter (person Leases are demand, AD-52). |
| AD-19 No new clock [ADOPTED] | v1a spine | Nothing in v1c adds a hub timer; time-only flag changes are judged by the reader (AD-57); the one recurring job is a Candybar manifest (AD-68). |
| AD-22 iOS contention is red [ADOPTED] | v1a spine | An `ios-lane-contention` timeout is never a pending delivery (AD-58). `/capacity` makes AD-22's revisit trigger visible as a flag. |
| AD-23 Disk is the only state | v1b spine | The capacity and pending folds are caches rebuilt from the log; no v1c service writes a file. |
| AD-25 The deploy path never depends on v1b | v1b spine | Holds for v1c: no deploy command imports a v1c module or calls a service. |
| AD-26 Loopback-only services | v1b spine | v1c opens no listener. The probe reads the Hub API only and never ssh-es the Mac (AD-68). |
| AD-27 The Registry has one writer | v1b spine | Page registry writes go through the Hub API with `if_rev`; `HUB_REGISTRY_CONFLICT` reaches the form unchanged. |
| AD-31 Retirement is stored; seeded Resources cannot be retired | v1b spine | Retire suggestions name runtime Resources only (AD-59). |
| AD-35 Reachability, one owner per host | v1b spine | `since` is recorded by the host's own service; the Host Agent becomes the Mac's reachability appender, as AD-35 already says (AD-59). |
| AD-36 API Leases are lock-only and expiry-bound | v1b spine | A page Lease is one of these; it survives the tab closing. |
| AD-37 Waits through a service are connection-bound | v1b spine | The page never waits in a queue; the module keeps the hub leg open for the hub's own bound (AD-65). |
| AD-38 Force-release, cancel, override are `lock.mjs` functions | v1b spine | The page's confirm step is the v1c half of AD-38; the API still refuses an empty `why`. |
| AD-40 Remote history is a replica | v1b spine | Capacity folds read the Mac through the replica, with `partial` and `synced_through`. |
| AD-41 One status builder, absolute times | v1b spine | `/status.signals` carries absolute times only and emits no frame for a time-only change. |
| AD-42 The contract follows the Candybar house pattern | v1b spine | `/capacity` leaves the Reserved table as a real route row with a `Calls` cell; contract stays 1. |
| AD-43 One stream, Candybar wire | v1b spine | The relay depends on the 15 s `: keepalive` (AD-63); status frames carry `signals`. |
| AD-44 Reads never block the event loop | v1b spine | `/capacity` is a log read like `/utilisation`: it yields while it reads and between replay traces, and meets 200 ms at the realistic size (AD-51, AD-56). |
| AD-46 Strict policy blocks | v1b spine | `signals` and `capacity` blocks are parsed the same way (AD-60). |
| AD-48 Forwarding contract | v1b spine | Every page Hold write names its `resource` (AD-64); a lost answer on another host is read from the board, because `GET /leases/<id>` never forwards (AD-65). |
| AD-49 One Host Agent push message | v1b spine | Pushed readings carry the additive `since` (AD-59). |
| v1b Open Questions 1 to 3 [ADOPTED] | v1b spine, decided 2026-11-28 | Module id `mobile-deploy-hub` and `MOBILE_DEPLOY_HUB_API_URL`; person Leases stay out of Lease ETA history; the S24 stays dedicated-QA and first in `phone`. |
| Conventions (error `.code`, problem+json, `snake_case`, ISO UTC, seams, `hermetic()`, one test per AD) | v1a and v1b spines | Bind every v1c hub module; extended below. |

## Invariants & Rules

```mermaid
flowchart TD
  subgraph holocene[Holocene, L4]
    page[page: app/mobile-deploy-hub]
    mod[API module: mobile-deploy-hub.ts]
    relay[sse-relay.ts: shared with candybar]
  end
  subgraph hub[mobile-deploy-hub]
    api[Hub API]
    agent[Host Agent]
    cli[hub-device]
    fwd[forward.mjs]
    changes[changes.mjs re-read]
    cfold[capacity-fold.mjs]
    pfold[pending.mjs]
    cap[capacity.mjs: pure]
    sig[signals.mjs: pure]
    claims[claims.mjs statusView]
    lock[lock.mjs]
    events[(Event Log + replicas)]
    policy[policy.json]
    probe[health-probe.mjs]
  end
  cb[Candybar exec job] --> probe
  probe -. GET /health, /status .-> api
  probe --> textfile[(node-exporter textfile)]
  page --> mod
  mod --> relay
  mod -->|loopback HTTP| api
  relay -->|GET /stream| api
  cli -->|GET /capacity, /status| api
  api --> fwd
  fwd -->|ssh + loopback| agent
  agent -->|POST /agent/push| api
  api --> cfold
  api --> sig
  api --> claims
  changes --> pfold
  sig --> pfold
  cfold --> cap
  cfold -. read .-> events
  pfold -. read own log .-> events
  claims --> lock
  agent --> lock
  lock --> events
  cap --> policy
  sig --> policy
```

Arrows mean "may import or call". Nothing in the hub points at Holocene, and nothing in the deploy path points at v1c.

### AD-50: One owner for every v1c judgement; every front door shows the same answer

- **Binds:** `capacity.mjs`, `signals.mjs`, Hub API, `hub-device`, the Holocene module and page, FR-19, FR-20, FR-27, FR-28
- **Prevents:** a page that folds `/history` or holds a threshold, a CLI and a page that disagree on who is starving, and a second copy of the math in TypeScript.
- **Rule:** The hub computes the Capacity Estimate (AD-51 to AD-56) and every signal (AD-57 to AD-59), and serves them as figures and absolute times. A consumer compares a served time with its own `now` and does nothing else: the page renders, sorts and filters, and never computes a statistic, a threshold or a duration from raw events. `hub-device capacity [--pool <name>|--resource <id>] [--days n] [--json]` asks the Hub API and prints its answer. `hub-device status` adds a Signals section from `/status.signals` when the API answers, showing each entry whose `*_at` is at or before its clock, and says `unavailable` otherwise. Both are additive (AD-17). Thresholds exist only in `policy.json` (AD-60). Only the Hub API computes `signals`; a Host Agent view carries none.

### AD-51: Capacity math is one pure, deterministic function

- **Binds:** `tools/registry/capacity.mjs`, its tests, FR-19, NFR-5
- **Prevents:** two estimators, an estimate that changes between two identical requests, a test that depends on live data or a random draw, and a property test that fails on half its seeds.
- **Rule:**
  - `estimate(trace, {target, members, window, policy})` is pure: no I/O, no clock, no random generator, the `eta.mjs` style. It reuses `percentile` from `eta.mjs`; no module writes a second percentile, fold or event reader. The same input always gives the same output. `replay` is exported beside it for the property test.
  - Erlang B uses the stable recursion `B(E,0)=1; B(E,j)=E·B/(j+E·B)`. Erlang C is `P_w = c·B/(c − E·(1 − B))`, valid only for `E < c`, and `Wq = P_w·h/(c − E)`.
  - **Closed-form vectors.** E = 1.2, c = 2 gives `P_w = 0.45` and `Wq = 0.5625·h`; E = 0.5, c = 1 gives `Wq = h`.
  - **Property test.** A synthetic M/M/c trace of 400 000 arrivals (infinite patience, no blocks, exponential holds), drawn by a mulberry32 generator with seed 1 that lives inside the test file. The replay's mean wait is within 5 % of `Wq` at E = 1.2, c = 2 and at E = 0.5, c = 1, and within 8 % at E = 2.4, c = 3.
  - **Hand traces** pin AD-53's rules (ties, fixed blocks, imputed holds, abandonment).
  - **Timing, per target.** A 6 000-request, 30-day, one-target fixture finishes in under 200 ms of CPU. A 30 000-request one-target fixture finishes in under 1 s of wall time with the AD-56 yields.
  - UJ-4's figures are illustration and never a test oracle.

### AD-52: The demand sample is defined once

- **Binds:** `capacity-fold.mjs`, `capacity.mjs`, FR-19
- **Prevents:** one builder counting the catch-up's attempts as demand and another dropping every page Lease as "administrative", a Pool request counted twice, smoke runs polluting the phone Pool, and Pool membership read from today's Registry for an old window.
- **Rule:**
  - An **arrival** is one Hold request by a `deploy`, `agent` or `person` Claimant: a lock take, a Lease, a Pool request or a deploy wait. Its arrival time is the `request` event's `ts` (for a Pool request, the request's `since`), its patience is `deadline_at − arrival`, and its outcome is the first terminal event for its request id or `lease_id` (`acquire`, `timeout`, `cancel`, `prune`; later duplicates are ignored, which settles the Pool double-ending for capacity). A `timeout` of any reason (a pending delivery, an `ios-lane-contention`) is abandonment. A request still waiting at the window's end is censored and counts its wait so far.
  - `person` Leases are demand. Capacity does not reuse the ETA's claimant-kind filter.
  - **Pinned** demand names one Resource: every deploy, and every request by Resource name or id. **Flexible** demand is a Pool request (`pool` set). Only flexible demand may move to a new Resource. For a single-Resource target all demand is pinned, so its one-more-Resource saving is 0 with the `no-flexible-demand` flag.
  - **Excluded from arrivals, listed separately with counts:** `hub-job` Claimants; internal locks; smoke runs (a Claimant holder or Resource id matching `smoke-`, or the holder `hosts:smoke`); administrative holds, meaning `held_ms` or `for_ms` over `capacity.admin_hold_min`. "Administrative" is never judged by `--no-connect` or lock-only, because every page and API Lease is lock-only (AD-36).
  - Excluded Holds still occupy their device: the replay places hub-job, internal and administrative Holds and `idle_while_reserved` (grace) spans as **fixed blocks** at their logged times.
  - A `reclaim` hold time is cut back to `last_alive_at`, as `eta.mjs` does.
  - The members of a Pool are its non-smoke members registered and not retired as of the window's `to`, from `created_at` and `retired_at` in `registry.json` (never the current `/pools`); `c` is their count. So `GET /capacity?to=<a Resource's created_at>` reproduces the estimate shown before it was added (SM-5).
  - A no-wait try that found the lock busy writes no event (AD-6), so arrivals are undercounted while busy; every answer's method notes say so.

### AD-53: The always-on method is a bounded trace replay at c and c + 1

- **Binds:** `capacity.mjs`, FR-19, SM-5
- **Prevents:** a one-more-Resource figure that changes with a random seed, a savings figure that double-counts mixed or abandoned demand, and a range with no stated basis.
- **Rule:**
  - **Replay.** Requests are walked in arrival order, with a `capacity.warmup_h` warm-up before the window. Ties go by host key rank (`linux`, then `mac`), then month, then byte offset. A pinned request takes its own member; a flexible one takes the member that frees first, ties in member order. A start is pushed past any fixed block it would overlap. A request whose start is after its deadline abandons and books nothing. A request served in the replay that never held in reality gets an imputed hold: the scenario's quantile of served holds of the same class. The c + 1 replay appends one hypothetical member last, with no pinned demand and no blocks.
  - **Range.** Every figure for c and for c + 1 is a range: the minimum over the traces of an optimistic scenario (imputed holds at p25, grace blocks dropped, abandoners leave at their deadline) to the maximum over the traces of a pessimistic scenario (imputed holds at p75, grace blocks kept, abandoners wait until served). The traces are the full trace plus every leave-one-day-out trace of the window. No random generator is used.
  - **Savings.** Hours per week saved is the paired difference of replayed total waiting at c and at c + 1 (same trace, same scenario) divided by the window in weeks, reported as `{lo, hi}`. This replaces addendum B.9's `(Wq(c) − Wq(c+1)) × arrivals` formula.
  - **Measured figures** are always reported from the logged outcomes: arrivals per week, mean and variance of hold, mean and p95 wait, utilisation, abandoned share.
  - **Fidelity** is `replay(c, full trace, point scenario) / measured mean wait`. Outside `capacity.fidelity_band` it raises `model-mismatch`.

### AD-54: The modelled number appears only where it is valid

- **Binds:** `capacity.mjs`, the page's capacity panel, FR-19, FR-27
- **Prevents:** a point number shown on low data, an Erlang C figure for a Pool whose demand is pinned to one member, a number or Infinity for an unstable queue, two builders estimating variability from different samples, and an abandonment model with the wrong patience law.
- **Rule:**
  - The modelled point is Erlang C times the Allen-Cunneen factor `(Ca² + Cs²)/2`, on flexible demand only. `cs2` is the sample variance (n − 1) of flexible holds over their mean squared; `ca2` is the same for the gaps between consecutive flexible arrivals in the window. Both are window averages, and the method notes say so.
  - `model` is `null` when holds < `queue.eta_low_data_min_holds` (one low-data threshold for the ETA and capacity), when `pinned_share` ≥ `capacity.model_max_pinned_share`, or when there are fewer than 3 flexible arrivals.
  - Otherwise `model` is an object. With `E < c` it carries every number. With `E ≥ c` it is `{name, offered_erlangs, stable: false, c_min: floor(E) + 1, ca2: null, cs2: null, wq_ms_c: null, wq_ms_c_plus_1: null}`, and the replay figures are marked `transient`.
  - No Erlang A number is computed: hub patience is the logged deadline, not exponential. An abandoned share above `capacity.abandon_flag_share` raises `high-abandonment`.
  - `low_data`, `method`, the sample size, the window, utilisation and `pinned_share` are present in every answer. The page shows `low_data` and `pinned_share` beside every figure and never hides them; `no-flexible-demand` is the headline when flexible arrivals are 0.

### AD-55: `GET /capacity` is one additive route of contract 1

- **Binds:** `docs/hub-api-contract.md`, `tools/hub-api/routes.mjs`, `contract.test.mjs`, `contract-freeze.json`, FR-19, FR-21
- **Prevents:** a per-Pool route family, a capacity answer shaped differently on each call, refusals invented per builder, and the Reserved row's wrong meaning surviving into code.
- **Rule:** `GET /capacity?from&to[&pool=<name>|&resource=<id>]` is served by the Hub API only; the Host Agent answers 404 `HUB_NO_ROUTE`, and `/capacity` joins the Hub-only exclusion list in `contract.test.mjs`. With no filter, it returns every Pool and every non-retired Resource in one answer. `to` defaults to the receipt time floored to the minute, `from` to `to` minus `capacity.default_window_days`.
  - **Refusals**, all `HUB_USAGE` 400 before anything is read: `bad-query` (an unknown, repeated or empty key), `bad-range` (a bad time, or `from` not before the effective `to`, as `/utilisation`), `bad-window` (a span over `capacity.max_window_days`), `bad-target` (both `pool` and `resource`, or an unknown name). The contract's `HUB_USAGE` row lists them.
  - **Answer.** `{format, contract, window: {from, to}, checked_at, partial, synced_through, targets: [...]}`, with `partial` and `synced_through` exactly as `/utilisation`. Each target has:
    - `target: {kind: pool|resource, id, host}`, `members`, `c`;
    - `sample: {arrivals, holds, flexible, pinned, censored, excluded: {hub_job, internal, smoke, admin}}`, `pinned_share`, `low_data`;
    - `method: {name: "btr", warmup_h, traces, scenarios, notes}`;
    - `measured: {arrivals_per_week, hold_mean_ms, hold_var_ms2, wait_mean_ms, wait_p95_ms, utilisation, abandoned_share}`;
    - `replay: {c, c_plus_1}`, each `{wait_mean_ms: {lo, hi}, wait_p95_ms: {lo, hi}, abandoned: {lo, hi}, transient}`;
    - `savings_hours_per_week: {lo, hi}`, `fidelity`, `flags`;
    - `model` (`null` or the AD-54 object `{name, offered_erlangs, stable, c_min, ca2, cs2, wq_ms_c, wq_ms_c_plus_1}`);
    - `series: [{start, arrivals, wait_mean_ms, wait_p95_ms, starved}]` with `bucket_ms` (1 h for a window of 1 day, else 1 day), the wait history FR-27 plots;
    - `starved: [...]` and `pending: [...]`, the events in the window that crossed the starvation threshold or went pending.
  - **Contract change.** The same change moves the row out of `## Reserved` with its description rewritten to FR-19's meaning, and adds `capacity` (`tools/registry/capacity.mjs`) to the `Calls` module list so the cell reads `capacity.estimate`. It replaces the reserved-route test with the route's contract test (GET sample, every refusal, the `Calls` cell) and extends `contract-freeze.json`. `contract` stays 1.

### AD-56: The capacity fold advances on request and never blocks the loop

- **Binds:** `tools/hub-api/capacity-fold.mjs`, AD-44, NFR-3, NFR-7
- **Prevents:** a full-log walk per request, a warm-up timer, a fold that misses bytes appended to an earlier month, a replay that stalls `/status` and the keepalives, a memo that never hits, and a worker spawn costing more than the work.
- **Rule:**
  - The fold sits beside `utilisation.mjs` and copies its mechanics. It keeps a per-host `{month: size}` position for every month file it has read, in the own log and each replica. On a request it reads only the bytes appended since, through `openReader` in 256 KiB chunks with `setImmediate` yields. Every month whose size grew is re-read from its last position, so an append to an earlier month is caught. It calls `coverPeers` for the window like `/utilisation`.
  - The replay yields with `setImmediate` between traces and between targets, so no synchronous slice is longer than one trace of one target.
  - Results are memoized by `(target, from, to, positions)`. Because `to` defaults to the minute (AD-55), repeated calls within a minute with no new bytes hit the memo.
  - Nothing recomputes on a timer or at start. It runs on the main thread, because a worker spawn costs about 15 ms; it moves to a worker only if AD-51's timing fixtures fail.

### AD-57: Signals ride on `/status` as absolute times

- **Binds:** Hub API snapshot, `tools/registry/signals.mjs`, `/status`, `/stream`, the page, `hub-device status`, FR-20, FR-28, AD-41
- **Prevents:** a page that needs its own fold to know who is starving, a hub timer to flip a flag, a flag on the CLI but not on the page, and two sources for one fact.
- **Rule:** `/status` gains the additive top-level key `signals`, computed by the pure `signals(views, registry, pending, stale, policy)` whenever the snapshot is rebuilt, so every `status`, `ready` and `reset` frame carries it. Its shape is:
  - `starving: [{host, resource, pool, lock, lease_id, request, claimant, since, starving_at}]`
  - `pending: [{host, event_id, at, lock, resource, repo, run, job, holds}]`
  - `away: [{host, resource, state, since, flag_at}]`
  - `retire: [{host, resource, absent_since, suggest_at}]`

  Entries are listed as soon as their condition starts, carrying the absolute time at which they cross their threshold (`starving_at = since + signals.starvation_wait_min`, `flag_at = since + signals.away_flag_min`, `suggest_at = absent_since + signals.retire_suggest_absent_days`). A reader shows the flag when `now ≥` that time; a pending entry shows at once. No frame is sent because time passed (AD-41). The page re-evaluates on its 1 s render tick. A host's reachability is not a signal: `stale.<host>` is its one source (AD-62). The `/status` top-level key test grows by `signals`. `contract` stays 1.

### AD-58: Starvation and pending, defined once

- **Binds:** `signals.mjs`, `tools/hub-api/pending.mjs`, `tools/hub-api/changes.mjs`, `capacity.mjs`, `lock.mjs` timeout events, FR-7, FR-20, AD-22
- **Prevents:** a catch-up retry flagged as a starved Claimant, a red iOS job shown as a delivery the catch-up will install, a pending delivery that never closes or closes on the wrong run, ssh on the `/status` path, and a page that cannot say which Holds blocked a delivery.
- **Rule:**
  - **Starving** applies to every waiter on every Queued lock and Pool on both hosts, of kind `deploy`, `agent` or `person`, read from each host's view (a stale Mac view's waiters stay listed under that host). `hub-job` waiters are never starving: the catch-up's attempts and pending waits are the hub's own retries (FR-7). An iOS deploy waiting on `mac-ios` is starving like any other waiter.
  - **Pending** opens at a `timeout` event with `reason: delivery-pending`, which only the Android lane writes, in the own log. iOS contention is red, not pending (AD-22): an `ios-lane-contention` timeout never enters `pending`.
  - **Close.** A pending closes at a later `acquire` on the same lock by a `deploy` Claimant whose `claimant.repo` is the pending's repo, or a `hub-job` Claimant whose `delivery.repo` is (the catch-up runs outside GitHub, so its `claimant.repo` is `null`). It never expires on time.
  - **The pending fold** lives in `pending.mjs`. It advances inside the change feed's re-read (`changes.mjs`), over the same new own-log lines the re-read sends as `event` frames, before the status document is rendered. The first snapshot after a start reads back `signals.pending_lookback_days` of the own log in 256 KiB chunks with yields. It never calls `coverPeers` or `/agent/sync`.
  - **`holds`.** Every `timeout` event `queuedLock` writes gains the additive field `holds`, exactly `holdsOf(owner, blockers)`: the list the `HUB_LOCK_TIMEOUT` error already carries as `.holds` and the receipt's `contention.blocked_by`. The page names the blocking Holds from the event alone; an event from an older pin with no `holds` shows its `blocked_by` string.
  - **Revisit flag.** `/capacity` on the `ios-lane` target raises `ios-contention-revisit` when `capacity.contention_revisit_count` or more `ios-lane-contention` timeouts fall in any `capacity.contention_revisit_days` of the window: AD-22's revisit trigger.

### AD-59: Away comes from device readings; host silence is not away

- **Binds:** `reachability.mjs` readings, `tools/hub-api/readings.mjs`, the Host Agent, `signals.mjs`, FR-5, FR-28, NFR-8, AD-35, AD-49
- **Prevents:** a nightly away flag on every Mac device while the laptop sleeps, an away clock reset by every Hub API restart, an iPad that can never be flagged, a retire suggestion for a seeded Resource, and an away duration measured from a reading's `checked_at`.
- **Rule:**
  - **`since`.** Every Reachability reading, own or pushed, gains the additive `since`: the `ts` of the first `reachability` event of the current unbroken run of the same `to` state in that host's own log. A `from: null` reading logged after a service start, or an `unknown` gap (a `track-lost`) that returns to the same state, does not break the run. Each host's own service computes it at start from its own log and keeps it as readings change. A state with no event yet has `since: null` and is never flagged.
  - **The Mac's owner.** The Host Agent keeps a readings cache through `createReadings` (`readings.mjs`) and calls `noteReachability` when an iPad reading changes, as AD-35 already assigns, so the Mac's own log holds its `reachability` events. Its pushed readings carry `since` (AD-49).
  - **`away`** lists Resources reading `offline` or `absent` from a device source. A reading derived from its host being unreachable (`source: host`) is never away. A Resource whose host has a `stale.<host>` key (a view older than `registry.reachability_max_age_s`, or marked unreachable) is omitted from `away` and `retire`, because its reading is old; the page shows the host's age instead (AD-62).
  - **`retire`** lists only runtime Resources (`seeded: false`) reading `absent`. Seeded Resources cannot be retired (AD-31).

### AD-60: v1c tuning lives in strict policy blocks

- **Binds:** `policy.json`, `policy.mjs`, `capacity.mjs`, `signals.mjs`, AD-11, AD-46
- **Prevents:** a threshold in the page, an env override, and a second low-data threshold.
- **Rule:** `policy.json` gains:
  - `signals: {starvation_wait_min: 15, away_flag_min: 30, retire_suggest_absent_days: 14, pending_lookback_days: 30}`;
  - `capacity: {admin_hold_min: 240, default_window_days: 14, max_window_days: 30, warmup_h: 24, model_max_pinned_share: 0.2, abandon_flag_share: 0.1, fidelity_band: [0.5, 2], contention_revisit_count: 2, contention_revisit_days: 14}`.

  Both are parsed strictly, with exact key lists and range checks, like AD-46. The low-data threshold is `queue.eta_low_data_min_holds` (20) and no second key exists. Changing a value is a hub release. Holocene reads no threshold.

### AD-61: The Holocene module and page boundary

- **Binds:** `holocene/apps/api/src/mobile-deploy-hub.ts`, `apps/api/src/server.ts`, `apps/web/app/mobile-deploy-hub/`, the System nav group, FR-24 to FR-28, SM-3, PRD 4.6 [ADOPTED module id and env, 2026-11-28]
- **Prevents:** the browser calling the Hub API, a module id or env var colliding with Holocene's `hub` module and `HUB_*` names, a board with no Pool list, and a page that cannot be tested without the live hub.
- **Rule:**
  - **API module.** It is `registerMobileDeployHubRoutes(app, {fetchImpl, baseUrl, pingMs, ownHolders})`, wired in `server.ts`, serving only `/api/modules/mobile-deploy-hub/*`. Its upstream is `MOBILE_DEPLOY_HUB_API_URL`, default `http://127.0.0.1:8794`, read once at registration. Every Hub API call is made from `apps/api` on big-chungus (`holocene-api.service`); the web container cannot reach host loopback, and the page fetches only the module's routes.
  - **Reads.** The module's reads mirror the hub's GET routes it uses: `health`, `status`, `stream`, `discovery`, `resources`, `pools`, `capacity`, `utilisation`, `history` and `leases/<id>`. The `capacity` and `utilisation` reads take `window` = 1, 7, 14 or 30 and map it to `from` server-side, leaving `to` to the hub. The page re-reads `pools` when a `status` frame's `registry.rev` changes, and the register form re-reads `discovery` when it opens (SM-3).
  - **Page.** It is `apps/web/app/mobile-deploy-hub/` at `/mobile-deploy-hub` in the System nav group: a nav icon, the nav test's href list, and the EXPERIENCE.md "System contains…" line. It renders inside `HubShell` with the Ledger tokens in `hub.css`.
  - **Tests.** Every module test injects `fetchImpl` and `baseUrl` and never reaches 127.0.0.1:8794, because CI runs on big-chungus beside the live hub.

### AD-62: The module reads the contract defensively and degrades per source

- **Binds:** the Holocene module, the page, FR-24, NFR-8
- **Prevents:** a page that breaks when the hub adds a field, a page that shows a stale board as live, a Mac section marked down all day, and writes offered against a hub that is down.
- **Rule:**
  - **Contract check.** The module requires `/health.contract === 1`. Any other value is shown as "unsupported contract", and the module refuses every write `MDH_CONTRACT`.
  - **Validation.** It validates only the fields it uses, field by field with allowlist projections (the Candybar `isRecord`/`str`/`num`/`stamp` pattern), and ignores every unknown field.
  - **Missing routes and fields.** A 404 `HUB_NO_ROUTE` on `/capacity`, or an absent `signals`, `reachability.since` or event `holds`, makes that panel say the hub predates it; the rest of the page works.
  - **Source state.** Every read carries the Candybar `source` shape: `name`; `value` (`live` or `stale`); `ageSeconds`; `maxSeconds`; `down`; `detail`. A failed read serves the last good payload with `down` set.
  - **Hub down.** When the Hub API is unreachable, the board says so, shows the time of the last good data and offers no write action.
  - **The Mac.** The Mac section always shows its view's age, from `stale.mac.since`, else fresh. It reads unreachable only while `stale.mac.unreachable` is non-null. An old view on a reachable Mac reads "last change <age> ago", never "down".

### AD-63: One SSE relay helper; the board rides the stream

- **Binds:** `holocene/apps/api/src/sse-relay.ts`, the Candybar and mobile-deploy-hub modules, the page's stream client, Traefik's `holocene-web` router, the Cloudflare hop, FR-24, AD-43
- **Prevents:** a second copy of the relay, a board that polls, a stream that Next gzip-buffers, a page that reconnects every 45 s on an idle hub, and a page kept alive by relay pings over a dead upstream.
- **Rule:**
  - **One helper.** The relay in `candybar.ts` is extracted into `sse-relay.ts`, and both modules use it.
  - **Headers.** It sends its own headers: `text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform` (the `no-transform` turns off Next's compression) and `X-Accel-Buffering: no`. It never passes the hub's headers through.
  - **Resume.** It takes `Last-Event-ID` from the header, then from `?after`, and forwards it only when it matches `^[\w-]{1,64}$`.
  - **Connections.** It opens one upstream fetch per viewer. The fetch has a 10 s connect timeout and its `AbortController` is aborted on `reply.raw` `close` and in `preClose`. A failed connect answers 502 `MDH_HUB_DOWN` with the reason.
  - **Liveness.** It pipes the hub's frames unchanged, except that each upstream `: keepalive` comment is forwarded as an id-less `event: ping`. That translation is the liveness path: the page sees a ping every 15 s from a live hub. `withPings` keeps its 15 s ping only for an upstream stall. The upstream `bodyTimeout` is 45 s, three keepalives: on expiry the relay ends the browser response, and the page reconnects. The hub's 15 s keepalive (AD-43) keeps undici, Next's 30 s rewrite `proxyTimeout` and Cloudflare's 125 s proxy read timeout from closing a live stream.
  - **Page client.** The page uses the Schedule tab's snapshot-plus-stream pattern, never a poll. The client stream and sync move to `apps/web/app/hub/` as shared code, and Candybar uses the moved copy. The client buffers frames while the snapshot loads, treats every `status` frame as absolute state, takes a `reset` frame's `status` as its new snapshot and refetches `/history` for the events panel, and dedupes `event` frames by event id. Its silence watchdog is 45 s (`SILENCE_MS`). The page owns reconnect, with backoff from 1 s to 30 s and `?after=<last id>`, because EventSource gives up for good on a non-200.
  - **Edge.** The `holocene-web` router never gains Traefik `compress` or `buffering`. Streams must flush through Cloudflare; AD-67's ship check proves it on the public hostname.

### AD-64: Page writes are an allowlist built server-side

- **Binds:** the Holocene module's POST routes, the page's forms and confirms, `tools/device/forward.mjs`, FR-25, FR-26, AD-36, AD-38, AD-48
- **Prevents:** a page reaching a hub route it should not, a body field passed through unchecked, a page write on a Mac Hold that silently does nothing, a Mac Reservation the page cannot end, a force-release without confirmation, and a refusal reduced to "HTTP 409".
- **Rule:**
  - **The allowlist.** The module forwards exactly these writes. Each body is built from validated fields, never passed through. `resource` is always the board row's Resource id. No body carries `host`: the Hub API sets it when it forwards, and a `host` on another host's Hold is `HUB_WRONG_HOST`.

    | Page action | Hub route | Fixed fields |
    | --- | --- | --- |
    | Lease | `POST /leases` (word, id or `match`) | page-minted `id` (AD-65); `holder`; non-empty `why` from the form; `claimant_kind: person`; `for_ms` within the hub's bounds (default 60 min); no `wait_ms`, no `require_reachable` |
    | Extend, with override and `why` | `POST /leases/<id>/extend` | `resource`; `for_ms`; an `override` carrying `why` only when the board shows waiters |
    | Release own | `POST /leases/<id>/release` | `resource` |
    | Force-release a Lease | `POST /leases/<id>/force-release` | `resource`; `why` |
    | Force-release an emulator slot | `POST /leases/emulator-<n>/force-release` | `why` |
    | Cancel a Reservation | `POST /reservations/<run_key>/force-release` | `name` (the Reservation's lock, `adb` or `mac-ios`, from the board row); `why` |
    | Cancel a queued request | `POST /requests/<id>/cancel` | `resource`; `pool` for a Pool request; `why` when given |
    | Register | `POST /registry/resources` | |
    | Edit | `POST /registry/resources/<id>` | `if_rev` |
    | Retire | `POST /registry/resources/<id>/retire` | `if_rev` |

  - **The hub half.** The Hub API forwards `POST /reservations/{run_key}/force-release` when its `name` is a reservable lock of another host (`mac-ios`), through `forward.mjs` like every other Hold route: its `NAMED` entry forwards by `name`. With no `name` it acts on this host as today. The refusal set is unchanged. This widens Story 9.3's scope; the contract's forwarding text is updated with a dated note.
  - **Actor.** Every forwarded write carries `actor: {holder, via: "control-surface"}` (AD-66), and `holder` equal to `actor.holder` where the body has one.
  - **Confirmation.** Force-release, Reservation cancel and override need a page confirm dialog with a required `why`. The hub still refuses an empty one.
  - **Refusals.** A hub refusal reaches the page with its problem `code`, `reason`, `exit`, `detail` and any extension (`rev`, `{repo, run, job}`) intact. The module's own refusals use the same problem shape (Conventions). The page shows the reason and keeps everything typed in the form.
  - **Results.** Every result or refusal is shown, and the board reflects the change from the stream.

### AD-65: A page write's upstream leg is bound by the hub, not the browser

- **Binds:** the Holocene module's write routes and transport, the page, AD-37, AD-48, FR-26
- **Prevents:** Next's 30 s rewrite timeout or undici's 300 s defaults aborting an emulator boot, a page that never learns the id it needs to recover a lost answer, and a retried write taking a second Lease.
- **Rule:**
  - **Id.** The page mints the Lease id before it sends anything: `l-` plus 12 lowercase hex, or `e-` plus 12 for an emulator take (the `newLeaseId` convention), from `crypto.getRandomValues`. It keeps the id in `sessionStorage` and sends it as `id`. The module refuses any other shape 400 `MDH_USAGE` and forwards it unchanged, so a repeat of the same id and holder can never take a second Lease (AD-48).
  - **Transport.** Every upstream call uses `undici.fetch` (undici ^8.14.0, a dependency of `apps/api`) with an `Agent` whose `headersTimeout` and `bodyTimeout` are set for its call class (Conventions), never undici's 300 s defaults: the hub writes no header until the outcome.
  - **Bound.** A Lease is bound at 30 s, and an emulator take at 900 s. 900 s is a ceiling above the hub's own bound (AD-48: the 360 s default boot budget plus 30 s), so the hub always ends the call. The upstream call is not aborted when the browser leg closes. A test injects a `fetchImpl` that stays silent past 300 s on a fake clock and asserts the module has not aborted.
  - **Lost answer.** When the browser leg drops (Next cuts every emulator take's browser leg at 30 s), the page shows the id as in progress and resolves it from the board: a lock or emulator row carrying that `lease_id`. For a Resource on `linux` it may also ask `GET /leases/<id>` through the module; that route never forwards (AD-48), so a Mac Lease is resolved from the board alone. The page never repeats the write. An id the board has not shown 900 s after the send reads "not taken".
  - **No queueing.** The page never places a queued wait, so AD-37's connection binding never depends on a browser tab.

### AD-66: The actor is the authenticated person, recorded as given

- **Binds:** the Holocene module, page writes, `hub-device status`, NFR-6, FR-26 [ADOPTED own-Lease map, Jarad 2026-11-28]
- **Prevents:** a write with an invented actor, a page Lease that `hub-device status` cannot attribute, Jarad's own CLI Leases offered only as force-release, a holder parsed into an agent or pane, and a builder hardcoding one user.
- **Rule:**
  - **Holder.** The module takes `holder` from the `X-Forwarded-User` header that Traefik's google-oidc middleware sets, and records it verbatim. Any identity the google-auth middleware admits can be a holder (today the `delo.sh` and `acd.consulting` domains and `jaradd@gmail.com`). A write with no such header is refused 403 `MDH_NO_IDENTITY` and never forwarded; reads stay open.
  - **Own.** A Lease is "own" when its `holder` equals the request's `X-Forwarded-User`, or is one of the holders `ownHolders` maps that email to. `ownHolders` is module config: a constant in `mobile-deploy-hub.ts`, passed through registration so tests supply their own, default `{"jaradd@gmail.com": ["delorenj@big-chungus", "delorenj@mommymac.local"]}`. Changing it is a Holocene push. An own Lease offers release and extend; any other Lease offers force-release with a confirm. The map changes only what the page offers: the hub has no holder check, and every write still records the email as `actor.holder`.
  - **Display.** Holders are shown as given: no mapping to agents, panes or projects. A repo link uses Holocene's existing pjangler read.

### AD-67: Two release trains, hub first

- **Binds:** hub releases, `hosts:install`, the Holocene deploy (push to main), the Cloudflare and Traefik edge, NFR-2
- **Prevents:** a page shipped against fields the running hub does not serve, with no visible degrade, a hub release that waits on a Holocene push, and a stream that works on the LAN but batches through the public edge.
- **Rule:**
  - **Hub train.** Hub-side v1c ships as hub releases: the policy blocks, `/capacity`, `signals` and the pending fold, `since` (Hub API and the Host Agent's readings cache), the `holds` event field, the Reservation forward, `hub-device capacity` and Signals, the probe and its Candybar manifest, and the contract and freeze update. Each ships with `mise run release -- X.Y.Z` and `hosts:install` on both hosts, as every hub release does. Hub epics carry the seam acceptance criteria (shapes, `actor.via`, refusals).
  - **Holocene train.** The page ships as a Holocene push to main, after the hub release it reads, and degrades on any older hub (AD-62). The page's stories belong on Holocene's board and loop.
  - **Ship check.** The page's ship story is a push plus a live check through `https://holocene.delo.sh` from outside the LAN (Cloudflare proxies `delo.sh`; on big-chungus the name resolves to loopback and skips the edge). The check opens `/api/modules/mobile-deploy-hub/stream` and asserts the first `ping` within 20 s and a `status` frame within 2 s of a change, not batched. It is re-run whenever Traefik, Cloudflare settings or Next change.

### AD-68: Observability without a listener

- **Binds:** `tools/probe/health-probe.mjs`, `.candybars/mobile-deploy-hub-health.candybar.toml` and its desk directory, `33GOD/monitoring` rules and `prometheus.yml`, AD-19, AD-23, AD-26, NFR-3, NFR-8
- **Prevents:** a non-loopback bind for scraping, a hub timer, a service-written metrics file, an ssh to the Mac every 2 minutes, an alert every night the Mac sleeps, a signal count that includes waiters not yet starving, a rules file Prometheus never loads, and high-cardinality labels.
- **Rule:**
  - **The probe.** A Candybar `exec` job runs `health-probe.mjs` every 2 minutes. It reads only the Hub API (`/health`, `/status`) through `hub-client.mjs`, and never ssh-es the Mac. It writes `mobile-deploy-hub.prom` atomically (tmp plus rename) into the textfile directory passed as an argument (default `~/.local/state/node-exporter-textfile`; a test passes a temp dir).
  - **Series and labels.**
    - `mobile_deploy_hub_service_up{service="hub-api"}`;
    - `mobile_deploy_hub_probe_timestamp_seconds`;
    - `mobile_deploy_hub_peer_view_age_seconds` from `stale.<host>.since`, and `mobile_deploy_hub_peer_unreachable` from `stale.<host>.unreachable`, each with label `host`;
    - `mobile_deploy_hub_signals{host, kind}` (`starving`, `pending`, `away`, `retire`), counting entries whose `*_at` is at or before the probe's own clock, plus every `pending` entry.

    Labels are bounded (`host` is a host key). `lease_id`, `holder`, `run`, `request` and event ids never become labels.
  - **Alerts.** `33GOD/monitoring/prometheus/rules/mobile-deploy-hub.yml` alerts `warning` when the Hub API has been down for 10 minutes or the probe timestamp is over 10 minutes old. The file is added to `prometheus.yml` `rule_files`; the roll-out reloads Prometheus and reads the rule back from `/api/v1/rules`. Nothing alerts on the Mac, because a sleeping Mac is normal (NFR-8).
  - **The manifest.** `.candybars/mobile-deploy-hub-health.candybar.toml` (runner `exec`, `argv` with the mise `node/24` path, `schedule = "*/2 * * * *"`, a `timeout_s`) sits beside its desk directory, like the iPad catch-up's. It is registered and read back through the Candybar API, with a proven run, before it counts as installed.
  - **What is not added.** The hub service itself writes no metrics file and opens no port. No Bloodbank Hold or starvation events are added (PRD 7.2) [ADOPTED].

## Consistency Conventions

| Concern | Convention |
| --- | --- |
| New fields | All additive to contract 1, documented in `docs/hub-api-contract.md` with a dated note: `/status.signals`, `since` on every reading (own and pushed), `holds` on every `timeout` event `queuedLock` writes, and the `/capacity` route. The Reservation force-release forward is a behaviour note, with no new field. Removing or renaming any of them is a new contract version. |
| Durations and times | Durations end in `_ms`, or `_hours_per_week` for the savings figure. Times are ISO UTC strings. A range is always `{lo, hi}` with `lo ≤ hi`. Threshold crossings are absolute times named `*_at`. No served field is a countdown. |
| Capacity flags | A closed set: `low-data`, `no-flexible-demand`, `high-abandonment`, `model-mismatch`, `transient`, `partial`, `ios-contention-revisit`. The page renders unknown flags as text and never hides one. |
| Holocene module | TypeScript in Holocene (the hub's `.mjs` rule binds hub code only). Upstream payloads go through allowlist projections, and every source carries Candybar's `source` shape. |
| Module timeouts | `headersTimeout` and `bodyTimeout` per call: reads 4 s; writes 30 s; an emulator slot force-release 150 s (it can wait 2 min on `emulator-reaper`); an emulator take 900 s (AD-65); the stream connect 10 s, then a 45 s `bodyTimeout`. A write that times out after it was sent is `MDH_UNKNOWN` ("may have applied", the `HUB_API_UNKNOWN` meaning): the page re-reads the board and never shows it as a refusal. |
| Actor | `actor: {holder: <X-Forwarded-User>, via: "control-surface"}` on every page write (`control-surface` is already in `ACTOR_VIA`, `lock.mjs:192`; the contract documents it). |
| Error codes | v1c adds no hub error code. `/capacity` refusals reuse `HUB_USAGE` (AD-55) and `HUB_NO_ROUTE` on the Host Agent. The module's own refusals are problem+json with `code`, `reason` and `detail`: `MDH_USAGE` 400 (a body or id the allowlist refuses), `MDH_NO_IDENTITY` 403, `MDH_HUB_DOWN` 502 (the hub is unreachable), `MDH_CONTRACT` 502 (an unsupported contract), `MDH_UNKNOWN` 504. Hub problems, the hub's own `HUB_API_UNKNOWN` included, pass through unchanged. |
| Tests | Hub: `node --test`, `hermetic()`, fixtures for every AD Rule, the closed-form vectors, the 400 000-arrival property trace, hand traces and the timing fixtures. Holocene: `node --import tsx --test`, with injected `fetchImpl` and `baseUrl` in every test, a fake clock for the AD-65 bound, and the new test files added to the API's explicit test list. |
| Log markers | `HUB_CAPACITY` (`key=value`: target, window, `ms`, cached) and `HUB_PROBE` (service, up). |

## Stack

| Name | Version |
| --- | --- |
| Hub runtime | Node.js >= 24.15 (24.15.0 running on both hosts; 24 is Maintenance LTS to 2028-04-30, latest 24.22.3); CI on Node 24 and 26 |
| Hub dependencies | none (`node:` builtins only); actionlint 1.7.12 |
| Holocene API runtime | Node.js 26.13.0 under `holocene-api.service` (LTS since 2026-10-28, Maintenance from 2027-10-20, EOL 2029-04-30) |
| Holocene API framework | Fastify 5.8.5 (`^5.1.0`); `@fastify/sse` 0.6.0, used only for Holocene-generated streams, never the relay |
| Holocene API HTTP client | undici ^8.14.0, a new dependency of `apps/api` (engines Node >= 22.19; Node 26.13.0 bundles 8.12.2) |
| Holocene web | Next.js 15.0.0 (exact pin; below 15.0.8, the last 15.0.x, which carries the CVE-2025-66478 and 2025-12-11 fixes; the 15.x line ends 2027-01-31); React 18.3.1 declared, the App Router renders Next's vendored React 19 RC; Node 22.22.3 container (`node:22`) |
| Holocene language and tests | TypeScript 5.9.3 in `apps/api` and `apps/web` (`apps/agent-pad` runs ^7.0.2); pnpm 10.0.0; tsx 4.22.3 with `node:test` |
| Public edge | Cloudflare proxy for `delo.sh` (proxy read timeout 125 s) |
| Edge router | Traefik v3.6.0 with the google-oidc middleware (sets `X-Forwarded-User`); the 3.6 line is EOL since 2026-08-16, latest 3.8.0; the relay's flush behaviour is verified on 3.6.0 only |
| Clock and metrics | Candybar `exec` job (single clock); node-exporter textfile collector; Prometheus and Alertmanager in `33GOD/monitoring` |

## Structural Seed

```text
mobile-deploy-hub/
  tools/registry/capacity.mjs        # pure: estimate, replay, Erlang C x Allen-Cunneen, flags (AD-51..AD-54)
  tools/registry/signals.mjs         # pure: starving, pending, away, retire (AD-57..AD-59)
  tools/hub-api/capacity-fold.mjs    # per-host position cache, yields, memo (AD-56)
  tools/hub-api/pending.mjs          # pending fold, fed by the change feed's re-read (AD-58)
  tools/hub-api/changes.mjs          # + advances the pending fold before the status render
  tools/hub-api/readings.mjs         # + since on readings, own-log rebuild (AD-59)
  tools/hub-api/routes.mjs           # + GET /capacity row; /status gains signals
  tools/host-agent/server.mjs        # + readings cache via createReadings, noteReachability, since in pushes
  tools/device/forward.mjs           # + Reservation force-release forwarded by name (AD-64)
  tools/ci/lib/lock.mjs              # + holds on every queued-lock timeout event (AD-58)
  tools/device/hub-device.mjs        # + capacity verb, Signals section (AD-50)
  tools/probe/health-probe.mjs       # Candybar-run probe, textfile writer (AD-68)
  tools/ci/policy.json               # + signals, capacity blocks (AD-60)
  .candybars/mobile-deploy-hub-health.candybar.toml
  .candybars/mobile-deploy-hub-health/
  docs/hub-api-contract.md           # /capacity, signals, since, holds, Reservation forward, control-surface actor
holocene/
  apps/api/package.json              # + undici ^8.14.0
  apps/api/src/sse-relay.ts          # extracted from candybar.ts (AD-63)
  apps/api/src/mobile-deploy-hub.ts  # registerMobileDeployHubRoutes (AD-61, AD-62, AD-64..AD-66)
  apps/web/app/hub/                  # + shared live stream and sync (moved from candybar)
  apps/web/app/mobile-deploy-hub/    # board, forms, capacity panel, signals
33GOD/monitoring/
  prometheus/prometheus.yml          # + rules/mobile-deploy-hub.yml in rule_files
  prometheus/rules/mobile-deploy-hub.yml
```

```mermaid
flowchart LR
  subgraph browser[Browser, usually remote]
    P[Control Surface page]
  end
  CF[Cloudflare proxy, delo.sh]
  subgraph bc[big-chungus]
    T[Traefik google-oidc]
    W[holocene-web container: Next 15]
    H[holocene-api.service: Fastify, 0.0.0.0:4000]
    A[Hub API 127.0.0.1:8794]
    CB[Candybar exec job]
    PR[health-probe.mjs]
    NE[(textfile dir)]
    PM[Prometheus + Alertmanager]
  end
  subgraph mac[Mac]
    AG[Host Agent 127.0.0.1:8795]
  end
  P -->|HTTPS, EventSource| CF
  CF --> T
  T --> W
  W -->|rewrite /api/modules/*| H
  H -->|loopback HTTP + SSE relay, undici| A
  A -->|ssh + loopback, on request| AG
  AG -->|push on change| A
  CB --> PR
  PR -->|/health, /status| A
  PR --> NE
  NE --> PM
```

**Roll-out:** one or more hub releases first (AD-67): `mise run release -- X.Y.Z`, the six strict app dry runs, then `hosts:install` on both hosts, then register the Candybar job and read it back with a proven run. Then the Holocene push to main deploys the module and page, followed by the public ship check. Then the `33GOD/monitoring` rules: list the file in `rule_files`, reload Prometheus, read the rule back from `/api/v1/rules`. Deploy jobs and the catch-ups need nothing from v1c on any pin.

## Capability → Architecture Map

| Capability | Lives in | Governed by |
| --- | --- | --- |
| FR-19 Capacity Estimate | `capacity.mjs`, `capacity-fold.mjs`, `GET /capacity`, `hub-device capacity` | AD-50 to AD-56, AD-60 |
| FR-20 Starvation signal | `signals.mjs`, `pending.mjs`, `/status.signals`, the `holds` event field | AD-57, AD-58, AD-60 |
| FR-24 Resource board | Holocene module and page, `sse-relay.ts` | AD-61, AD-62, AD-63 |
| FR-25 Register and edit | page forms, module registry writes | AD-64, AD-62, AD-27 |
| FR-26 Act on Holds | page actions, module writes, the Reservation forward, identity | AD-64, AD-65, AD-66, AD-36, AD-38, AD-48 |
| FR-27 History and capacity panel | page panel over `/capacity` and `/utilisation` | AD-54, AD-55, AD-61 |
| FR-28 Starvation and away alerts | page signals strip over `/status.signals`; the Host Agent readings cache | AD-57, AD-59 |
| SM-3 Time to register | the register form's fresh `/discovery` read | AD-61 |
| SM-5 Capacity credibility | members as of `to`, the replayed range | AD-52, AD-53 |
| NFR-3 No new clock | every v1c module; the probe as a Candybar job | AD-19, AD-56, AD-57, AD-68 |
| NFR-4 Node only | hub-side v1c modules | Stack, AD-51 |
| NFR-5 Hermetic tests | hub and Holocene tests | Conventions (Tests), AD-51, AD-61 |
| NFR-6 Reach and access | Cloudflare, Traefik google-oidc, the module | AD-26, AD-66 |
| NFR-7 Latency | `/capacity`, `/status` | AD-44, AD-51, AD-56 |
| NFR-8 The Mac is a laptop | signals, the Mac section, probe series and alerts | AD-58, AD-59, AD-62, AD-68 |
| Observability (v1b Deferred) | probe, textfile, `33GOD/monitoring` | AD-68 |

## Departures from the inputs

Each is deliberate. The source named here is the older text, and the AD decides.

| Source | Spine | AD |
| --- | --- | --- |
| Addendum B.8: Holocene reads `HUB_API_URL` | `MOBILE_DEPLOY_HUB_API_URL`, module id `mobile-deploy-hub` (decided 2026-11-28) | AD-61 |
| Addendum B.9: savings = `(Wq(c) − Wq(c+1)) × arrivals/week` | paired difference of replayed total waiting (the formula double-counts mixed and abandoned demand) | AD-53 |
| Addendum C: use Erlang A once timeouts are frequent | no Erlang A number; `high-abandonment` flag; the replay uses logged deadlines | AD-54 |
| Addendum C sources (arXiv 2504.18705, MMNM_IAO Erlang-B remark) | Wikipedia M/M/c, Erlang (unit), M/G/k, Kingman; Whitt (1993); the MMNM_IAO Erlang-B recursion is misprinted | AD-51 |
| FR-19: administrative holds, "for example `--no-connect` holds" | judged by `held_ms` or `for_ms` over `capacity.admin_hold_min`, never by `--no-connect` (every page Lease is lock-only) | AD-52 |
| Contract Reserved row: `/capacity` is "how many Leases a Pool can take now" | FR-19's meaning; the row moves to the route table | AD-55 |
| Contract v1c note: module id "a proposal (open question Q3)" | decided; the note is updated with a dated annotation | AD-61 |
| Story 9.3 and the contract: "the Reservation force-release is not forwarded" | the Hub API forwards it when its `name` is another host's reservable lock | AD-64 |
| v1b Deferred: down alerts for the two services | a Hub API alert only; the Mac is watched by peer series and never alerted (NFR-8) | AD-68 |
| PRD UJ-4 figures (9 to 1.5 min, 4 h/week) | illustration only, never a test oracle | AD-51 |

## Open Questions

None open. Open Question 1 (whose Leases are "own" on the page) was closed by Jarad on 2026-11-28 with the `ownHolders` map (AD-66).

## Deferred

- **A `try-busy` event**, so failed no-wait tries count toward arrivals. v1c keeps the log as it is and names the bias (AD-52).
- **Erlang A or any abandonment model.** Revisit only if patience stops being a logged deadline.
- **The iOS build/lane split** (AD-22's revisit). `ios-contention-revisit` on `/capacity` says when it is due; the split itself is a later plan item.
- **Bloodbank Hold, starvation or pending events.** Revisit when another 33GOD component needs Hold events (PRD 7.2).
- **Queued waits from the page.** The page leases with no wait (AD-65). A queued page wait needs v2 remote waiting (AD-3).
- **journald to Loki** for every big-chungus user unit (Hub API, holocene-api, candybar-executor). This is a `33GOD/monitoring` ticket at that level, not hub code. The Host Agent's file logs on the Mac stay out of Loki.
- **A Grafana operator dashboard** over the probe's series. It is optional, and Holocene never embeds Grafana.
- **A `features.toml` atom** such as `device.lease` owned by mobile-deploy-hub. That is a catalog decision; v1c needs no feature entry.
- **Holocene and edge chores outside v1c's design:** raise `next` to at least 15.0.8 now, then to 15.5.x or 16 deliberately, re-running the `proxyTimeout` and `no-transform` checks AD-63 cites from 15.0.0's source; pin `holocene-api.service` to a resolved Node path instead of mise `latest` (Fastify's LTS table and `@types/node ^22` lag Node 26); move Traefik off the EOL 3.6 line and re-run AD-67's ship check; fix the `monitoring-stack` skill's stack path (`~/code/33GOD/monitoring`).
- **DW-17 and DW-18 in the v1b folds:** a Hub API restart shows the Mac unknown until its next push, and `/utilisation` does not look back at earlier months. v1c's own folds do not inherit DW-18 (AD-56). The utilisation fix stays in deferred work.
- **Docs of record:** `docs/features.md` and the `AGENTS.md` design-of-record line gain the Registry, Hub API and Control Surface in the v1c ship story.
- **Release policy:** whether `mise run release` re-runs failed dry-run jobs once before moving `v1` back. This is not v1c scope and is still open with Jarad from 2026-11-25.
