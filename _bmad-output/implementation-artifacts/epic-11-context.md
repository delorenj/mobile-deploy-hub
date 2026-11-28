# Epic 11 Context: See who is starving, what went pending, and what has been away too long

<!-- Generated from planning artifacts. Regenerate with compile-epic-context if planning docs change. -->

## Goal

The hub computes every v1c judgement except capacity, once, and serves it as figures and absolute times: `/status` gains an additive `signals` key listing starving waiters, pending deliveries, away Resources and retire suggestions; every `timeout` event names the Holds that blocked it; every Reachability reading carries how long its state has held; and `hub-device status` shows the same Signals section the page will later render. Everything lives in the `mobile-deploy-hub` repo and ships as its own hub release (Story 11.10) with `hosts:install` on both hosts. The governing idea is one owner for every judgement: the hub decides, consumers only compare a served absolute time with their own `now`.

## Stories

- Story 11.1: v1c tuning lives in two strict policy blocks
- Story 11.2: Waiter rows carry their Claimant kind
- Story 11.3: A timeout event names the Holds that blocked it
- Story 11.4: The catch-up writes delivered, and the pending fold keeps the ledger
- Story 11.5: Every Reachability reading says how long its state has held
- Story 11.6: One pure function decides starving, away and retire
- Story 11.7: /status carries signals, computed once per render
- Story 11.8: hub-device status shows the Signals section
- Story 11.9: The Reservation force-release forwards by name
- Story 11.10: Ship the signals release

## Requirements & Constraints

- Every signal entry is listed as soon as its condition starts and carries the absolute time it crosses its threshold (`starving_at`, `flag_at`, `suggest_at`); a reader flags when its own `now >=` that time. No hub timer flips a flag and no frame is sent for a time-only change (no new clock).
- Starving covers every waiter of kind `deploy`, `agent` or `person` on every Queued lock and Pool on both hosts — `hub-job` waiters are never starving (the catch-up's retries are the hub's own). An iOS deploy waiting on `mac-ios` counts like any other waiter; a stale Mac view's waiters stay listed under their host.
- A pending delivery opens at an Android `delivery-pending` timeout in the own log and closes only at a matching `delivered`, a same-repo `refused`, or a same-repo deploy `acquire` — never on time, never on a `hub-job` acquire alone. An `ios-lane-contention` timeout is never pending (iOS contention is red).
- Away comes from device readings only; host silence is not away. Resources of a host marked unreachable are omitted from away and retire; time-only staleness omits nothing. Retire suggestions name runtime (`seeded: false`) Resources reading `absent` only. The Mac is a laptop: nothing flags on its sleep.
- Only the Hub API computes `signals`; a Host Agent view carries none. The pending fold never calls `coverPeers` or `/agent/sync` and starts no timer.
- All new fields (`signals`, `claimant_kind`, `holds`/`holds_more`, `since`, the `delivered` event) are additive to contract 1: pinned readers ignore them, `contract` stays 1, and each is documented in the contract doc with a dated note. v1c adds no hub error code.
- The deploy path's only touches go through `lock.mjs`'s own event path: the additive `holds` field on timeout events and the catch-up's `delivered` events through `noteDelivered`. No deploy command imports a v1c module.
- All new hub code is Node 24 ESM with `node:` builtins and no dependencies; tests are `node --test` hermetic fixtures, one per rule. The ship story runs `mise run check` green on Node 24 and 26, then `mise run release -- X.Y.Z` with strict dry runs, `v1` moved, and `hosts:install` from a clean checkout at the tag on both hosts.
- Changing any threshold is a hub release; Holocene reads no threshold (conformance-tested).

## Technical Decisions

- **Policy (AD-60):** `policy.json` gains `signals: {starvation_wait_min: 15, away_flag_min: 30, retire_suggest_absent_days: 14, pending_lookback_days: 30}` and `capacity: {admin_hold_min, default_window_days: 14, max_window_days: 30, warmup_h, model_max_pinned_share, abandon_flag_share, fidelity_band, contention_revisit_count, contention_revisit_days}` (capacity values inert until Epic 12). Both parsed with exact key lists and range checks like every other strict block; the one low-data threshold stays `queue.eta_low_data_min_holds` (20) — no second key may exist.
- **One pure signals module:** `tools/registry/signals.mjs` exports `signals(views, readings, registry, pending, stale, policy)` plus `isStarving` and `pendingOpen` — pure, no I/O, no clock beyond the `at` given, no thresholds beyond the `policy` argument. Epic 12's capacity fold will import these predicates rather than restate them.
- **Status render:** `signals` is computed inside the existing status-document render at the same `at` as `stale`, never cached, so every `/status` answer and every `status`/`ready`/`reset` frame is self-consistent. Signal shapes: `starving: [{host, resource, pool, lock, lease_id, request, claimant, since, starving_at}]` with `claimant` an object `{kind, holder, repo, run}` (never a string); `pending`, `away`, `retire` entries each carry their threshold time plus `view_at` (the time of the host reading judged from).
- **Claimant kind (11.2):** `statusView` waiter rows gain additive `claimant_kind` from the ticket; rows from older pins fall back to `hub-job`/`deploy` from the row's `kind`, and yield `kind: null` when nothing is known.
- **Timeout holds (11.3):** `queuedLock` timeout events gain `holds` (first 8 blockers, each `why` cut to 120 code points) and `holds_more`; `events.mjs` `fit()` shortens `holds` before ever skipping a line. The `HUB_LOCK_TIMEOUT` error and receipt `contention.blocked_by` stay uncut.
- **Pending fold (11.4):** lives in `tools/hub-api/pending.mjs`, advanced inside the change feed's re-read before the status render; first snapshot after start reads back `pending_lookback_days` of the own log in 256 KiB chunks with `setImmediate` yields. `lock.mjs` exports `noteDelivered` beside `noteRefused` and stays the only `appendEvent` caller.
- **Reading `since` (11.5):** every Reachability reading carries `since` = the `ts` of the first event of the current unbroken run of the same `to` state in that host's own log (a post-start `from: null` and `to: unknown` gaps do not break a run); a state with no event has `since: null` and is never flagged. `createReadings` gains an `own(records, hostKey)` seam; the Host Agent becomes the Mac's reachability appender (its lanes, `noteReachability` on change) and pushed readings carry `since` through `stamp`/`serve`/`receive`.
- **Reservation forward (11.9):** the Hub API wraps `POST /reservations/{run_key}/force-release` in `hold()` and forwards by `name` — body as received (`why`, `holder`, `actor`, `name`), no carried `resource` — when the name is another host's reservable lock; the Host Agent's public route stays gated, body keys and refusals unchanged, contract doc gets a dated behaviour note.
- **CLI (11.8):** `hub-device status` adds a Signals section from `/status.signals` (entries whose `*_at` is at or before its clock), says `unavailable` when the API is down while the rest of status works, and `status --json` gains the additive `signals` key.

## Cross-Story Dependencies

- 11.2 (claimant kind) feeds 11.6's starving predicate and 11.7's entries; 11.3's `holds` feeds 11.4's pending entries and 11.8's CLI display; 11.5's `since` feeds 11.6's away/retire gates. 11.6 and 11.7 depend on all of 11.1–11.5; 11.8 depends on 11.7; 11.10 ships everything.
- Epic 12 depends on this epic's `signals.mjs` predicates (`isStarving`, `pendingOpen`) and its strict `capacity` policy block — one predicate, never restated.
- Epic 13's probe reads this epic's `/status.signals` and tolerates Epic 12's absence.
- The Holocene module (Epic 15) and page (Epic 16) consume this contract but ship only after every hub epic's release; this epic must therefore land its full additive contract with dated doc notes so the module's defensive reads have stable shapes to degrade against.
- Ship order binding: this epic's release (with `hosts:install` on both hosts) precedes any Holocene push that reads `signals`.
