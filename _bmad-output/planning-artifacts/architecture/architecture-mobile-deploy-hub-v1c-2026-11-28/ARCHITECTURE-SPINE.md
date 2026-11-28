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
binds: [FR-19, FR-20, FR-24, FR-25, FR-26, FR-27, FR-28, NFR-3, NFR-4, NFR-5, NFR-6, NFR-7, NFR-8, AD-17, AD-18, AD-19, AD-23, AD-25, AD-26, AD-27, AD-35, AD-36, AD-37, AD-38, AD-40, AD-41, AD-42, AD-43, AD-44, AD-46]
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

- **Judgements live in the hub.** The Capacity Estimate, starvation, pending deliveries, away and retire suggestions are computed by hub code from the Event Log, the Registry and the status views, and served as additive fields and one additive route of contract 1. They are served as absolute times and figures, so every reader applies only its own `now`.
- **Display lives in Holocene.** The Control Surface is a component page in Holocene, the L4 control surface. It consumes the contract and owns no primitive: it holds no threshold, folds no history, computes no statistic and keeps no Hold. Its API module calls the Hub API server-side, relays its stream, and forwards an allowlist of writes.
- **Nothing points up.** The hub never calls Holocene. The deploy path never depends on v1c (AD-25).

| Layer | Lives in | May import or call |
| --- | --- | --- |
| Pure functions (v1b + v1c) | `tools/ci/lib/eta.mjs`, `tools/registry/{match,history,capacity,signals}.mjs` | nothing; data comes in as arguments (`capacity.mjs` imports `percentile` from `eta.mjs`) |
| Hub API folds (v1b + v1c) | `tools/hub-api/{utilisation,capacity-fold}.mjs` | `events.mjs` (`readEventsFrom`), `tools/hub-api/history.mjs` (`openReader`, `coverPeers`), the pure functions |
| Hub front doors | `tools/hub-api/*`, `tools/host-agent/*`, `tools/device/hub-device.mjs` | v1b's set plus the v1c pure functions and folds |
| Health probe (v1c) | `tools/probe/health-probe.mjs`, run by `.candybars/mobile-deploy-hub-health/` | `tools/hub-client.mjs` (reads only), `node:` builtins |
| Holocene API module (v1c) | `holocene/apps/api/src/mobile-deploy-hub.ts`, `apps/api/src/sse-relay.ts` | the Hub API over loopback HTTP, through an injected `fetchImpl` and `baseUrl` |
| Holocene page (v1c) | `holocene/apps/web/app/mobile-deploy-hub/*`, shared client stream in `apps/web/app/hub/` | the Holocene module's `/api/modules/mobile-deploy-hub/*` only |
| Deploy path (v1a, unchanged) | `tools/ci/commands/*.mjs`, `tools/catchup/*.mjs` | never anything v1b or v1c adds; the one v1c touch is the additive `holds` field on the pending timeout event, written through `lock.mjs` (AD-58) |

## Inherited Invariants

All 49 decisions of the v1a and v1b spines bind v1c read-only, by their original ids. Every v1c AD builds on them; none reopens one. The ones v1c leans on hardest:

| Inherited | From parent | Binds here |
| --- | --- | --- |
| AD-1 One protocol owner [ADOPTED] | v1a spine | The additive `holds` field on pending timeout events (AD-58) is written by `lock.mjs`'s `appendEvent` path; nothing in v1c writes a lock dir. |
| AD-2 Layout versioned and additive | v1a spine | Every new event field and status field is additive; pinned readers ignore them. |
| AD-6 One queue view | v1a spine | Signals read `queueView`/`statusView` output; nothing recomputes place or blocking. A no-wait try still writes no event (a known capacity bias, AD-52). |
| AD-9 Event Log exactly once, never fatal | v1a spine | Only `lock.mjs` calls `appendEvent`; v1c reads the log and never writes it from a service. |
| AD-11 Queue tuning is policy | v1a spine | v1c tuning goes in strict policy blocks (AD-60). |
| AD-17 The CLI only grows | v1a spine | `hub-device capacity` and the Signals section of `hub-device status` are additive (AD-50). |
| AD-18 The ETA is a pure function | v1a spine | Capacity is a separate pure function; it does not reuse the ETA's claimant-kind filter (person Leases are demand, AD-52). |
| AD-19 No new clock [ADOPTED] | v1a spine | Nothing in v1c adds a hub timer; time-only flag changes are judged by the reader (AD-57); the one recurring job is a Candybar manifest (AD-68). |
| AD-23 Disk is the only state | v1b spine | The capacity fold and the pending fold are caches rebuilt from the log; no v1c service writes a file. |
| AD-25 The deploy path never depends on v1b | v1b spine | Holds for v1c: no deploy command imports a v1c module or calls a service. |
| AD-26 Loopback-only services | v1b spine | v1c opens no listener; Prometheus learns the hub's health from a Candybar probe's textfile (AD-68). |
| AD-27 The Registry has one writer | v1b spine | Page registry writes go through the Hub API with `if_rev`; `HUB_REGISTRY_CONFLICT` reaches the form unchanged. |
| AD-35 Reachability, one owner per host | v1b spine | `since` is recorded by the same owner that notes the reading (AD-59). |
| AD-36 API Leases are lock-only and expiry-bound | v1b spine | A page Lease is one of these; it survives the tab closing. |
| AD-37 Waits through a service are connection-bound | v1b spine | The page never waits in a queue; the module keeps the hub leg open for the hub's own bound (AD-65). |
| AD-38 Force-release, cancel, override are `lock.mjs` functions | v1b spine | The page's confirm step is the v1c half of AD-38; the API still refuses an empty `why`. |
| AD-40 Remote history is a replica | v1b spine | Capacity and pending folds read the Mac through the replica, with `partial` and `synced_through`. |
| AD-41 One status builder, absolute times | v1b spine | `/status.signals` carries absolute times only and emits no frame for a time-only change. |
| AD-42 The contract follows the Candybar house pattern | v1b spine | `/capacity` leaves the Reserved table as a real route row with a `Calls` cell; contract stays 1. |
| AD-43 One stream, Candybar wire | v1b spine | The relay depends on the 15 s `: keepalive` (AD-63); status frames carry `signals`. |
| AD-44 Reads never block the event loop | v1b spine | `/capacity` answers within 200 ms on a warm fold and yields while it reads (AD-56). |
| AD-46 Strict policy blocks | v1b spine | `signals` and `capacity` blocks are parsed the same way (AD-60). |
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
    cli[hub-device]
    cfold[capacity-fold.mjs]
    ufold[utilisation.mjs]
    cap[capacity.mjs: pure]
    sig[signals.mjs: pure]
    claims[claims.mjs statusView]
    lock[lock.mjs]
    events[(Event Log + replicas)]
    policy[policy.json]
    probe[health-probe.mjs]
  end
  cb[Candybar exec job] --> probe
  probe -. GET /health .-> api
  probe --> textfile[(node-exporter textfile)]
  page --> mod
  mod --> relay
  mod -->|loopback HTTP| api
  relay -->|GET /stream| api
  cli -->|GET /capacity, /status| api
  api --> cfold
  api --> sig
  api --> claims
  cfold --> cap
  cfold -. read .-> events
  ufold -. read .-> events
  claims --> lock
  lock --> events
  cap --> policy
  sig --> policy
```

Arrows mean "may import or call". Nothing in the hub points at Holocene, and nothing in the deploy path points at v1c.

### AD-50: One owner for every v1c judgement; every front door shows the same answer

- **Binds:** `capacity.mjs`, `signals.mjs`, Hub API, `hub-device`, the Holocene module and page, FR-19, FR-20, FR-27, FR-28
- **Prevents:** a page that folds `/history` or holds a threshold, a CLI and a page that disagree on who is starving, and a second copy of the math in TypeScript.
- **Rule:** The hub computes the Capacity Estimate (AD-51 to AD-56) and every signal (AD-57 to AD-59), and serves them as figures and absolute times. A consumer compares a served time with its own `now` and does nothing else: the page renders, sorts and filters, and never computes a statistic, a threshold or a duration from raw events. `hub-device capacity [--pool <name>|--resource <id>] [--days n] [--json]` asks the Hub API and prints its answer; `hub-device status` adds a Signals section from `/status.signals` when the API answers and says `unavailable` otherwise. Both are additive (AD-17). Thresholds exist only in `policy.json` (AD-60).

### AD-51: Capacity math is one pure, deterministic function

- **Binds:** `tools/registry/capacity.mjs`, its tests, FR-19, NFR-5
- **Prevents:** two estimators, an estimate that changes between two identical requests, and a test that depends on live data or a random draw.
- **Rule:** `capacity(trace, {target, members, window, policy})` is pure: no I/O, no clock, no random generator, the `eta.mjs` style. It reuses `percentile` from `eta.mjs`; no module writes a second percentile, fold or event reader. The same input always gives the same output. Erlang B uses the stable recursion `B(E,0)=1; B(E,j)=E·B/(j+E·B)`, Erlang C is `P_w = c·B/(c − E·(1 − B))`, valid only for `E < c`, and `Wq = P_w·h/(c − E)`. Tests pin the closed-form vectors (E = 1.2, c = 2 gives `P_w = 0.45` and `Wq = 0.5625·h`; E = 0.5, c = 1 gives `Wq = h`), a replay-versus-Erlang-C property within 5 % at ρ ≤ 0.8 on a fixture trace, the hand traces named in AD-53, and a 30 000-request timing fixture under 200 ms. UJ-4's figures are illustration and never a test oracle.

### AD-52: The demand sample is defined once

- **Binds:** `capacity-fold.mjs`, `capacity.mjs`, FR-19
- **Prevents:** one builder counting the catch-up's attempts as demand and another dropping every page Lease as "administrative", a Pool request counted twice, and smoke runs polluting the phone Pool.
- **Rule:**
  - An **arrival** is one Hold request by a `deploy`, `agent` or `person` Claimant: a lock take, a Lease, a Pool request or a deploy wait. Its arrival time is the `request` event's `ts` (for a Pool request, the request's `since`), its patience is `deadline_at − arrival`, and its outcome is the first terminal event for its request id or `lease_id` (`acquire`, `timeout`, `cancel`, `prune`; later duplicates are ignored, which settles the Pool double-ending for capacity). A pending delivery (`timeout`, `reason: delivery-pending`) is abandonment. A request still waiting at the window's end is censored and counts its wait so far.
  - `person` Leases are demand. Capacity does not reuse the ETA's claimant-kind filter.
  - **Pinned** demand names one Resource: every deploy, and every request by Resource name or id. **Flexible** demand is a Pool request (`pool` set). Only flexible demand may move to a new Resource. For a single-Resource target all demand is pinned, so its one-more-Resource saving is 0 with the `no-flexible-demand` flag.
  - **Excluded from arrivals, listed separately with counts:** `hub-job` Claimants; internal locks; smoke runs (a Claimant holder or Resource id matching `smoke-`); administrative holds, meaning `held_ms` or `for_ms` over `capacity.admin_hold_min`. "Administrative" is never judged by `--no-connect` or lock-only, because every page and API Lease is lock-only (AD-36).
  - Excluded Holds still occupy their device: the replay places hub-job, internal and administrative Holds and `idle_while_reserved` (grace) spans as **fixed blocks** at their logged times.
  - A `reclaim` hold time is cut back to `last_alive_at`, as `eta.mjs` does.
  - The members of a Pool are its non-retired, non-smoke members at the window's end; `c` is their count.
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
- **Prevents:** a point number shown on low data, an Erlang C figure for a Pool whose demand is pinned to one member, a number or Infinity for an unstable queue, and an abandonment model with the wrong patience law.
- **Rule:**
  - The modelled point is Erlang C times the Allen-Cunneen factor `(Ca² + Cs²)/2`, on flexible demand only. It appears only when holds ≥ `queue.eta_low_data_min_holds` (one low-data threshold for the ETA and capacity), pinned share < `capacity.model_max_pinned_share` and `E < c`. Otherwise `model` is `null`.
  - `E ≥ c` reports `stable: false` and `c_min = floor(E) + 1`, and marks the replay figures `transient`.
  - No Erlang A number is computed: hub patience is the logged deadline, not exponential. An abandoned share above `capacity.abandon_flag_share` raises `high-abandonment`.
  - `low_data`, `method`, the sample size, the window, utilisation and `pinned_share` are present in every answer. The page shows `low_data` and `pinned_share` beside every figure and never hides them; `no-flexible-demand` is the headline when flexible arrivals are 0.

### AD-55: `GET /capacity` is one additive route of contract 1

- **Binds:** `docs/hub-api-contract.md`, `tools/hub-api/routes.mjs`, `contract.test.mjs`, `contract-freeze.json`, FR-19, FR-21
- **Prevents:** a per-Pool route family, a capacity answer shaped differently on each call, and the Reserved row's wrong meaning surviving into code.
- **Rule:** `GET /capacity?from&to[&pool=<name>|&resource=<id>]` is served by the Hub API only (the Host Agent answers 404 `HUB_NO_ROUTE`). With no filter, it returns every Pool and every non-retired Resource in one answer. `from` and `to` default to the last `capacity.default_window_days`, and a span over `capacity.max_window_days` is `HUB_USAGE` (`bad-window`). The answer is `{format, contract, window: {from, to}, checked_at, partial, synced_through, targets: [...]}`, with `partial` and `synced_through` exactly as `/utilisation`. Each target has:
  - `target: {kind: pool|resource, id, host}`, `members`, `c`;
  - `sample: {arrivals, holds, flexible, pinned, censored, excluded: {hub_job, internal, smoke, admin}}`, `pinned_share`, `low_data`;
  - `method: {name: "btr", warmup_h, traces, scenarios, notes}`;
  - `measured: {arrivals_per_week, hold_mean_ms, hold_var_ms2, wait_mean_ms, wait_p95_ms, utilisation, abandoned_share}`;
  - `replay: {c, c_plus_1}`, each `{wait_mean_ms: {lo, hi}, wait_p95_ms: {lo, hi}, abandoned: {lo, hi}, transient}`;
  - `savings_hours_per_week: {lo, hi}`, `fidelity`, `flags`;
  - `model` (`null` or `{name, offered_erlangs, stable, c_min, ca2, cs2, wq_ms_c, wq_ms_c_plus_1}`);
  - `series: [{start, arrivals, wait_mean_ms, wait_p95_ms, starved}]` with `bucket_ms` (1 h for a window of 1 day, else 1 day), the wait history FR-27 plots;
  - `starved: [...]` and `pending: [...]`, the events in the window that crossed the starvation threshold or went pending.

  The same change moves the row out of `## Reserved`, rewrites its description to FR-19's meaning, replaces the reserved-route test with the route's contract test (GET sample, refusals, `Calls` cell naming `tools/hub-api/capacity-fold.mjs`), and extends `contract-freeze.json`. `contract` stays 1.

### AD-56: The capacity fold advances on request and never walks the log twice

- **Binds:** `tools/hub-api/capacity-fold.mjs`, AD-44, NFR-3, NFR-7
- **Prevents:** a full-log walk per request, a warm-up timer, a fold that misses bytes appended to an earlier month, and a worker spawn costing more than the work.
- **Rule:** The fold sits beside `utilisation.mjs` and copies its mechanics. It keeps a per-host `{month: size}` position for every month file it has read, in the own log and each replica. On a request it reads only the bytes appended since, through `openReader` in 256 KiB chunks with `setImmediate` yields. Every month whose size grew is re-read from its last position, so an append to an earlier month is caught. The fold calls `coverPeers` for the window like `/utilisation`. Results are memoized by `(target, window, positions)`. Nothing recomputes on a timer or at start. It runs on the main thread, because a worker spawn costs about 15 ms; it moves to a worker only if the 30 000-request fixture (AD-51) breaks 200 ms.

### AD-57: Signals ride on `/status` as absolute times

- **Binds:** Hub API snapshot, `tools/registry/signals.mjs`, `/status`, `/stream`, the page, `hub-device status`, FR-20, FR-28, AD-41
- **Prevents:** a page that needs its own fold to know who is starving, a hub timer to flip a flag, and a flag that appears on the CLI but not on the page.
- **Rule:** `/status` gains the additive top-level key `signals`, computed by the pure `signals(views, registry, pendingFold, policy)` whenever the snapshot is rebuilt, so every `status`, `ready` and `reset` frame carries it. Its shape is:
  - `starving: [{host, resource, pool, lock, lease_id, request, claimant, since, starving_at}]`
  - `pending: [{host, event_id, at, lock, resource, repo, run, job, holds}]`
  - `away: [{host, resource, state, since, flag_at}]`
  - `retire: [{host, resource, absent_since, suggest_at}]`
  - `hosts_unreachable: [{host, since}]`

  Entries are listed as soon as their condition starts, carrying the absolute time at which they cross their threshold (`starving_at = since + signals.starvation_wait_min`, and so on). A reader shows the flag when `now ≥` that time; no frame is sent because time passed (AD-41). The page re-evaluates on its 1 s render tick. The `/status` top-level key test grows by `signals`. `contract` stays 1.

### AD-58: Starvation and pending, defined once

- **Binds:** `signals.mjs`, `capacity.mjs`, `lock.mjs` timeout events, `tools/ci/commands` (Android pending), the iOS lane, FR-7, FR-20
- **Prevents:** a catch-up retry flagged as a starved Claimant, a pending delivery that disappears on its own, and a page that cannot say which Holds blocked a delivery.
- **Rule:**
  - **Starving** applies to every waiter on every Queued lock and Pool on both hosts, of kind `deploy`, `agent` or `person`. `hub-job` waiters are never starving: the catch-up's attempts and pending waits are the hub's own retries (FR-7).
  - **Pending** opens at a `timeout` event with `reason: delivery-pending` (Android in the own log; iOS `ios-lane-contention` through the Mac replica). It closes at a later `acquire` on the same lock by a `deploy` or `hub-job` Claimant of the same `repo`. Open pendings are kept by a pending fold advanced like the capacity fold, over `signals.pending_lookback_days`.
  - Both pending events gain the additive field `holds: [{lock, resource, lease_id, holder, claimant_kind, since, expires_at}]`, the same list the receipt carries. It is written through the existing `lock.mjs` event path, so the page names the blocking Holds from the event alone.
  - A Mac pending reaches the board when the Host Agent pushes (AD-49): within 2 s while the Mac is awake, otherwise at its next push, flagged by `stale.mac`.

### AD-59: Away comes from device readings; host silence is not away

- **Binds:** `reachability.mjs` readings, Hub API, Host Agent, `signals.mjs`, FR-5, FR-28, NFR-8, AD-35
- **Prevents:** a nightly away flag on every Mac device while the laptop sleeps, a retire suggestion for a seeded Resource, and an away duration measured from a reading's `checked_at`.
- **Rule:**
  - Every Reachability reading gains the additive `since`: when the Resource entered its current state. It is recorded by the same owner that calls `noteReachability` (the Hub API for `linux`, the Host Agent for `mac`, AD-35). At start it is rebuilt from the last `reachability` event per Resource in that host's own log. A state with no event yet has `since: null` and is never flagged.
  - `away` lists Resources reading `offline` or `absent` from a device source. A reading derived from its host being unreachable (`source: host`) goes to `hosts_unreachable` only.
  - `retire` lists only runtime Resources (`seeded: false`) reading `absent`, with `suggest_at = since + signals.retire_suggest_absent_days`. Seeded Resources cannot be retired (AD-31).

### AD-60: v1c tuning lives in strict policy blocks

- **Binds:** `policy.json`, `policy.mjs`, `capacity.mjs`, `signals.mjs`, AD-11, AD-46
- **Prevents:** a threshold in the page, an env override, and a second low-data threshold.
- **Rule:** `policy.json` gains:
  - `signals: {starvation_wait_min: 15, away_flag_min: 30, retire_suggest_absent_days: 14, pending_lookback_days: 30}`;
  - `capacity: {admin_hold_min: 240, default_window_days: 14, max_window_days: 30, warmup_h: 24, model_max_pinned_share: 0.2, abandon_flag_share: 0.1, fidelity_band: [0.5, 2]}`.

  Both are parsed strictly, with exact key lists and range checks, like AD-46. The low-data threshold is `queue.eta_low_data_min_holds` (20) and no second key exists. Changing a value is a hub release. Holocene reads no threshold.

### AD-61: The Holocene module and page boundary

- **Binds:** `holocene/apps/api/src/mobile-deploy-hub.ts`, `apps/api/src/server.ts`, `apps/web/app/mobile-deploy-hub/`, the System nav group, FR-24 to FR-28, PRD 4.6 [ADOPTED module id and env, 2026-11-28]
- **Prevents:** the browser calling the Hub API, a module id or env var colliding with Holocene's `hub` module and `HUB_*` names, and a page that cannot be tested without the live hub.
- **Rule:**
  - **API module.** It is `registerMobileDeployHubRoutes(app, {fetchImpl, baseUrl, pingMs})`, wired in `server.ts`, serving only `/api/modules/mobile-deploy-hub/*`. Its upstream is `MOBILE_DEPLOY_HUB_API_URL`, default `http://127.0.0.1:8794`, read once at registration. Every Hub API call is made from `apps/api` on big-chungus (`holocene-api.service`); the web container cannot reach host loopback, and the page fetches only the module's routes. The module's reads mirror the hub's GET routes it uses: `status`, `stream`, `discovery`, `resources`, `capacity`, `utilisation`, `history` and `leases/<id>`. The `capacity` and `utilisation` reads take `window` = 1, 7, 14 or 30 and map it to `from`/`to` server-side.
  - **Page.** It is `apps/web/app/mobile-deploy-hub/` at `/mobile-deploy-hub` in the System nav group: a nav icon, the nav test's href list, and the EXPERIENCE.md "System contains…" line. It renders inside `HubShell` with the Ledger tokens in `hub.css`.
  - **Tests.** Every module test injects `fetchImpl` and `baseUrl` and never reaches 127.0.0.1:8794, because CI runs on big-chungus beside the live hub.

### AD-62: The module reads the contract defensively and degrades per source

- **Binds:** the Holocene module, the page, FR-24
- **Prevents:** a page that breaks when the hub adds a field, a page that shows a stale board as live, and writes offered against a hub that is down.
- **Rule:**
  - **Contract check.** The module requires `/health.contract === 1` (any other value is shown as "unsupported contract" and the page offers no write).
  - **Validation.** It validates only the fields it uses, field by field with allowlist projections (the Candybar `isRecord`/`str`/`num`/`stamp` pattern), and ignores every unknown field.
  - **Missing routes and fields.** A 404 `HUB_NO_ROUTE` on `/capacity`, or an absent `signals` or `reachability.since`, makes that panel say the hub predates it; the rest of the page works.
  - **Source state.** Every read carries the Candybar `source` shape: `name`; `value` (`live` or `stale`); `ageSeconds`; `maxSeconds`; `down`; `detail`. A failed read serves the last good payload with `down` set.
  - **Hub down.** When the Hub API is unreachable, the board says so, shows the time of the last good data and offers no write action.
  - **Mac.** Mac data is marked stale from `/status.stale.mac` and `hosts_unreachable`.

### AD-63: One SSE relay helper; the board rides the stream

- **Binds:** `holocene/apps/api/src/sse-relay.ts`, the Candybar and mobile-deploy-hub modules, the page's stream client, Traefik's `holocene-web` router, FR-24, AD-43
- **Prevents:** a second copy of the relay, a board that polls, a stream that Next gzip-buffers, and a page that reconnects every 45 s on an idle hub.
- **Rule:**
  - **One helper.** The relay in `candybar.ts` is extracted into `sse-relay.ts`, and both modules use it.
  - **Headers.** It sends its own headers: `text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform` (the `no-transform` turns off Next's compression) and `X-Accel-Buffering: no`. It never passes the hub's headers through.
  - **Resume.** It takes `Last-Event-ID` from the header, then from `?after`, and forwards it only when it matches `^[\w-]{1,64}$`.
  - **Connections.** It opens one upstream fetch per viewer. The fetch has a 10 s connect timeout and its `AbortController` is aborted on `reply.raw` `close` and in `preClose`. A failed connect answers 502 with the reason.
  - **Liveness.** It pipes the hub's bytes unchanged, except that each upstream `: keepalive` comment is forwarded as an id-less `event: ping`. `withPings` keeps its 15 s ping. Undici's 300 s `bodyTimeout` and Next's 30 s rewrite `proxyTimeout` are both kept alive by the hub's 15 s keepalive (AD-43), which this relay depends on.
  - **Page client.** The page uses the Schedule tab's snapshot-plus-stream pattern, never a poll. The client stream and sync are moved to `apps/web/app/hub/` as shared code and Candybar uses the moved copy. The client buffers frames while the snapshot loads, treats every `status` frame as absolute state, refetches on `reset`, and dedupes `event` frames by event id. The page owns reconnect, with backoff from 1 s to 30 s and `?after=<last id>`, because EventSource gives up for good on a non-200.
  - **Traefik.** The `holocene-web` router never gains Traefik `compress` or `buffering`.

### AD-64: Page writes are an allowlist built server-side

- **Binds:** the Holocene module's POST routes, the page's forms and confirms, FR-25, FR-26, AD-36, AD-38, AD-48
- **Prevents:** a page reaching a hub route it should not, a body field passed through unchecked, a force-release without confirmation, and a refusal reduced to "HTTP 409".
- **Rule:**
  - **The allowlist.** The module forwards exactly these writes. Each body is built from validated fields, never passed through.

    | Page action | Hub route | Fixed fields |
    | --- | --- | --- |
    | Lease | `POST /leases` (word, id or `match`) | no `wait_ms`; `claimant_kind: person`; module-minted `id`; `for_ms` within the hub's bounds |
    | Extend, with override and `why` | `POST /leases/<id>/extend` | |
    | Release own | `POST /leases/<id>/release` | |
    | Force-release a Lease or emulator slot | `POST /leases/<id>/force-release` | |
    | Cancel a Reservation | `POST /reservations/<run_key>/force-release` | |
    | Cancel a queued request | `POST /requests/<id>/cancel` | |
    | Register | `POST /registry/resources` | |
    | Edit | `POST /registry/resources/<id>` | `if_rev` |
    | Retire | `POST /registry/resources/<id>/retire` | |

  - **Actor.** Every forwarded write carries `actor: {holder, via: "control-surface"}` (AD-66).
  - **Confirmation.** Force-release, Reservation cancel and override need a page confirm dialog with a required `why`. The hub still refuses an empty one.
  - **Refusals.** A refusal reaches the page with its problem `code`, `reason`, `exit`, `detail` and any extension (`rev`, `{repo, run, job}`) intact. The page shows the reason and keeps everything typed in the form.
  - **Results.** Every result or refusal is shown, and the board reflects the change from the stream.

### AD-65: A page write's upstream leg is bound by the hub, not the browser

- **Binds:** the Holocene module's lease route, the page, AD-37, AD-48, FR-26
- **Prevents:** Next's 30 s rewrite timeout aborting an emulator boot, and a lost answer leaving the page unsure whether it holds a Lease.
- **Rule:**
  - **Id.** The module mints each Lease id in the contract's client id format (`l-` plus 12 lowercase hex) and returns it to the page before the hub answers (`X-Request-Id`), so a repeat of the same id and holder can never take a second Lease.
  - **Bound.** The upstream call is bound by the hub's own bound: the provision budget plus 30 s for an emulator, 30 s otherwise. It is not aborted when the browser leg closes.
  - **Lost answer.** When the browser leg drops, the page fetches `GET /leases/<id>` through the module, and the board shows the Hold from the stream.
  - **No queueing.** The page never places a queued wait, so AD-37's connection binding never depends on a browser tab.

### AD-66: The actor is the authenticated person, recorded as given

- **Binds:** the Holocene module, page writes, `hub-device status`, NFR-6, FR-26
- **Prevents:** a write with an invented actor, a page Lease that `hub-device status` cannot attribute, and a holder parsed into an agent or pane.
- **Rule:** The module takes `holder` from the `X-Forwarded-User` header that Traefik's google-oidc middleware sets, and records it verbatim. A write with no such header is refused `403` by the module and never forwarded; reads stay open. A Lease is "own" when its `holder` equals the request's `X-Forwarded-User`; any other Lease offers force-release, never release. Holders are shown as given: no mapping to agents, panes or projects. A repo link uses Holocene's existing pjangler read.

### AD-67: Two release trains, hub first

- **Binds:** hub releases, `hosts:install`, the Holocene deploy (push to main), NFR-2
- **Prevents:** a page shipped against fields the running hub does not serve, with no visible degrade, and a hub release that waits on a Holocene push.
- **Rule:** Hub-side v1c ships as hub releases: policy blocks, `/capacity`, `signals`, `reachability.since`, the event `holds` field, `hub-device capacity`, the probe, the contract and freeze update. Each ships with `mise run release -- X.Y.Z` and `hosts:install` on both hosts, as every hub release does. The page ships as a Holocene push to main, after the hub release it reads, and degrades on any older hub (AD-62). Hub epics carry the seam acceptance criteria (shapes, `actor.via`, refusals). The page's stories belong on Holocene's board and loop, and their ship story is a push plus a live check.

### AD-68: Observability without a listener

- **Binds:** `tools/probe/health-probe.mjs`, `.candybars/mobile-deploy-hub-health/`, `33GOD/monitoring` alert rules, AD-19, AD-23, AD-26, NFR-3
- **Prevents:** a non-loopback bind for scraping, a hub timer, a service-written metrics file, an alert every night the Mac sleeps, and high-cardinality labels.
- **Rule:**
  - **The probe.** A Candybar `exec` job runs `health-probe.mjs` every 2 minutes. It reads `/health` from both services through `hub-client.mjs`, and the Hub API's `/status.signals` counts. It writes `mobile-deploy-hub.prom` atomically (tmp plus rename) into the node-exporter textfile directory, passed as an argument (a test passes a temp dir).
  - **Series and labels.** It writes these series:
    - `mobile_deploy_hub_service_up` with label `service` (`hub-api` or `host-agent`);
    - `mobile_deploy_hub_probe_timestamp_seconds`;
    - `mobile_deploy_hub_signals` with labels `host` and `kind` (`starving`, `pending`, `away`, `retire`).

    Labels are bounded. `lease_id`, `holder`, `run`, `request` and event ids never become labels.
  - **Alerts.** Prometheus rules in `33GOD/monitoring` alert `warning` when the Hub API has been down for 10 minutes or the probe timestamp is over 10 minutes old. Nothing alerts on the Host Agent, because a sleeping Mac is normal (NFR-8).
  - **What is not added.** The hub service itself writes no metrics file and opens no port. No Bloodbank Hold or starvation events are added (PRD 7.2) [ADOPTED].

## Consistency Conventions

| Concern | Convention |
| --- | --- |
| New fields | All additive to contract 1, documented in `docs/hub-api-contract.md` with a dated note. The fields are `/status.signals`, `reachability.since` on every reading, `holds` on pending timeout events, and the `/capacity` route. Removing or renaming any of them is a new contract version. |
| Durations and times | Durations end in `_ms`, or `_hours_per_week` for the savings figure. Times are ISO UTC strings. A range is always `{lo, hi}` with `lo ≤ hi`. Threshold crossings are absolute times named `*_at`. No served field is a countdown. |
| Capacity flags | A closed set: `low-data`, `no-flexible-demand`, `high-abandonment`, `model-mismatch`, `transient`, `partial`. The page renders unknown flags as text and never hides one. |
| Holocene module | TypeScript in Holocene (the hub's `.mjs` rule binds hub code only). Upstream payloads go through allowlist projections, and every source carries Candybar's `source` shape. Timeouts: read 4 s, write 10 s (lease per AD-65), stream connect 10 s. |
| Actor | `actor: {holder: <X-Forwarded-User>, via: "control-surface"}` on every page write (`control-surface` is already in `ACTOR_VIA`, `lock.mjs:192`; the contract documents it). |
| Error codes | v1c adds no hub error code. `/capacity` refusals reuse `HUB_USAGE` (`bad-window`, `bad-target`) and `HUB_NO_ROUTE` on the Host Agent. The module adds only HTTP 403 for a write with no identity and 502 for an unreachable hub. |
| Tests | Hub: `node --test`, `hermetic()`, fixtures for every AD Rule, the closed-form vectors, hand traces and the 30 000-request timing fixture. Holocene: `node --import tsx --test`, with injected `fetchImpl` and `baseUrl` in every test, and the new test files added to the API's explicit test list. |
| Log markers | `HUB_CAPACITY` (`key=value`: target, window, `ms`, cached) and `HUB_PROBE` (service, up). |

## Stack

| Name | Version |
| --- | --- |
| Hub runtime | Node.js >= 24.15 (24.15.0 running on both hosts; 24 is Maintenance LTS to 2028-04-30, latest 24.22.3); CI on Node 24 and 26 |
| Hub dependencies | none (`node:` builtins only); actionlint 1.7.12 |
| Holocene API runtime | Node.js 26.13.0 (Active LTS to 2029-04-30) under `holocene-api.service` |
| Holocene API framework | Fastify 5.8.5 (`^5.1.0`); `@fastify/sse` 0.6.0, used only for Holocene-generated streams, never the relay |
| Holocene web | Next.js 15.0.0 (exact pin; inside CVE-2025-66478, fixed in 15.0.5); React 18.3.1 declared, App Router renders Next's vendored React 19 RC; Node 22.22.3 container (`node:22`) |
| Holocene language and tests | TypeScript 5.9.3; pnpm 10.0.0; tsx 4.22.3 with `node:test` |
| Edge | Traefik v3.6.0 with the google-oidc middleware (sets `X-Forwarded-User`) |
| Clock and metrics | Candybar `exec` job (single clock); node-exporter textfile collector; Prometheus and Alertmanager in `33GOD/monitoring` |

## Structural Seed

```text
mobile-deploy-hub/
  tools/registry/capacity.mjs        # pure: BTR replay, Erlang C x Allen-Cunneen, flags (AD-51..AD-54)
  tools/registry/signals.mjs         # pure: starving, pending, away, retire, hosts_unreachable (AD-57..AD-59)
  tools/hub-api/capacity-fold.mjs    # per-host position cache, pending fold, memo (AD-56, AD-58)
  tools/hub-api/routes.mjs           # + GET /capacity row; /status gains signals
  tools/ci/lib/lock.mjs              # + holds field on pending timeout events (AD-58)
  tools/registry/reachability.mjs    # + since on readings (AD-59)
  tools/device/hub-device.mjs        # + capacity verb, Signals section (AD-50)
  tools/probe/health-probe.mjs       # Candybar-run probe, textfile writer (AD-68)
  tools/ci/policy.json               # + signals, capacity blocks (AD-60)
  .candybars/mobile-deploy-hub-health/
  docs/hub-api-contract.md           # /capacity, signals, since, holds, control-surface actor
holocene/
  apps/api/src/sse-relay.ts          # extracted from candybar.ts (AD-63)
  apps/api/src/mobile-deploy-hub.ts  # registerMobileDeployHubRoutes (AD-61, AD-62, AD-64..AD-66)
  apps/web/app/hub/                  # + shared live stream and sync (moved from candybar)
  apps/web/app/mobile-deploy-hub/    # board, forms, capacity panel, signals
33GOD/monitoring/
  prometheus/rules/mobile-deploy-hub.yml
```

```mermaid
flowchart LR
  subgraph browser[Browser]
    P[Control Surface page]
  end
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
  P -->|HTTPS, EventSource| T
  T --> W
  W -->|rewrite /api/modules/*| H
  H -->|loopback HTTP + SSE relay| A
  A -->|ssh + relay, on request| AG
  AG -->|push on change| A
  CB --> PR
  PR -->|/health| A
  PR -->|/health via hub-client| AG
  PR --> NE
  NE --> PM
```

**Roll-out:** one or more hub releases first (AD-67): `mise run release -- X.Y.Z`, the six strict app dry runs, then `hosts:install` on both hosts, then register the Candybar job and read it back. Then the Holocene push to main deploys the module and page. Then the `33GOD/monitoring` rules. Deploy jobs and the catch-ups need nothing from v1c on any pin.

## Capability → Architecture Map

| Capability | Lives in | Governed by |
| --- | --- | --- |
| FR-19 Capacity Estimate | `capacity.mjs`, `capacity-fold.mjs`, `GET /capacity`, `hub-device capacity` | AD-50 to AD-56, AD-60 |
| FR-20 Starvation signal | `signals.mjs`, `/status.signals`, pending event `holds` | AD-57, AD-58, AD-60 |
| FR-24 Resource board | Holocene module and page, `sse-relay.ts` | AD-61, AD-62, AD-63 |
| FR-25 Register and edit | page forms, module registry writes | AD-64, AD-62, AD-27 |
| FR-26 Act on Holds | page actions, module writes, identity | AD-64, AD-65, AD-66, AD-36, AD-38 |
| FR-27 History and capacity panel | page panel over `/capacity` and `/utilisation` | AD-54, AD-55, AD-61 |
| FR-28 Starvation and away alerts | page signals strip over `/status.signals` | AD-57, AD-59 |
| NFR-3 No new clock | every v1c module; the probe as a Candybar job | AD-19, AD-56, AD-57, AD-68 |
| NFR-4 Node only | hub-side v1c modules | Stack, AD-51 |
| NFR-5 Hermetic tests | hub and Holocene tests | Conventions (Tests), AD-51, AD-61 |
| NFR-6 Reach and access | Traefik google-oidc, the module | AD-26, AD-66 |
| NFR-7 Latency | `/capacity`, `/status` | AD-44, AD-56 |
| NFR-8 The Mac is a laptop | signals, probe alerts | AD-58, AD-59, AD-68 |
| Observability (v1b Deferred) | probe, textfile, `33GOD/monitoring` | AD-68 |

## Departures from the addendum and the contract text

Each is deliberate. The source named here is the older text, and the AD decides.

| Source | Spine | AD |
| --- | --- | --- |
| Addendum B.8: Holocene reads `HUB_API_URL` | `MOBILE_DEPLOY_HUB_API_URL`, module id `mobile-deploy-hub` (decided 2026-11-28) | AD-61 |
| Addendum B.9: savings = `(Wq(c) − Wq(c+1)) × arrivals/week` | paired difference of replayed total waiting (the formula double-counts mixed and abandoned demand) | AD-53 |
| Addendum C: use Erlang A once timeouts are frequent | no Erlang A number; `high-abandonment` flag; the replay uses logged deadlines | AD-54 |
| Addendum C sources (arXiv 2504.18705, MMNM_IAO Erlang-B remark) | Wikipedia M/M/c, Erlang (unit), M/G/k, Kingman; Whitt (1993); the MMNM_IAO Erlang-B recursion is misprinted | AD-51 |
| Contract Reserved row: `/capacity` is "how many Leases a Pool can take now" | FR-19's meaning; the row moves to the route table | AD-55 |
| Contract v1c note: module id "a proposal (open question Q3)" | decided; the note is updated with a dated annotation | AD-61 |
| PRD UJ-4 figures (9 to 1.5 min, 4 h/week) | illustration only, never a test oracle | AD-51 |

## Open Questions

1. **Whose Leases are "own" on the page.** The default is the Traefik email (AD-66). Leases Jarad takes from the CLI as `delorenj@big-chungus` therefore read as someone else's on the page, and offer force-release with a confirm instead of release. Should the module map his email to extra holders? The reversal is a module config map. Non-blocking.

## Deferred

- **A `try-busy` event**, so failed no-wait tries count toward arrivals. v1c keeps the log as it is and names the bias (AD-52).
- **Erlang A or any abandonment model.** Revisit only if patience stops being a logged deadline.
- **Bloodbank Hold, starvation or pending events.** Revisit when another 33GOD component needs Hold events (PRD 7.2).
- **Queued waits from the page.** The page leases with no wait (AD-65). A queued page wait needs v2 remote waiting (AD-3).
- **journald to Loki** for every big-chungus user unit (Hub API, holocene-api, candybar-executor). This is a `33GOD/monitoring` ticket at that level, not hub code. The Host Agent's file logs on the Mac stay out of Loki.
- **A Grafana operator dashboard** over the probe's series. It is optional, and Holocene never embeds Grafana.
- **A `features.toml` atom** such as `device.lease` owned by mobile-deploy-hub. That is a catalog decision; v1c needs no feature entry.
- **Holocene chores outside v1c's design:** raise `next` past 15.0.5 (CVE-2025-66478); pin `holocene-api.service` to a resolved Node path instead of mise `latest`; fix the `monitoring-stack` skill's stack path (`~/code/33GOD/monitoring`).
- **DW-17 and DW-18 in the v1b folds:** a Hub API restart shows the Mac unknown until its next push, and `/utilisation` does not look back at earlier months. v1c's own fold does not inherit DW-18 (AD-56). The utilisation fix stays in deferred work.
- **Docs of record:** `docs/features.md` and the `AGENTS.md` design-of-record line gain the Registry, Hub API and Control Surface in the v1c ship story.
- **Release policy:** whether `mise run release` re-runs failed dry-run jobs once before moving `v1` back. This is not v1c scope and is still open with Jarad from 2026-11-25.
