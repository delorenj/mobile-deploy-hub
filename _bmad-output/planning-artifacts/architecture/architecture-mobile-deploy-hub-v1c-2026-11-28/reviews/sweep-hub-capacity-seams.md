# Sweep: hub seams for FR-19 (Capacity Estimate) and FR-20 (starvation signal)

Brownfield read-only sweep of the hub code v1c's capacity and starvation work builds on. Every claim cites `path:line`. Divergences and follow-ups are collected at the end.

## 1. The Event Log as written

`tools/ci/lib/events.mjs`:

- Append-only JSONL, one file per calendar month at `HUB_EVENT_DIR/<YYYY-MM>.jsonl` (default `~/.local/state/mobile-deploy-hub/events`); each event is one `O_APPEND` write capped at 4096 bytes, envelope `{format:1, ts, host, host_id, hub_version}` (`events.mjs:73` `appendEvent`, `EVENT_FORMAT`/`EVENT_MAX_BYTES` near top).
- `appendEvent` never throws; a failure logs `HUB_EVENT_LOG_FAILED` and the operation proceeds — the log is an audit trail, not a transaction (`events.mjs:73-99`).
- Event id is derived, not stored: `<host_id>/<YYYY-MM>/<byte offset>` (`events.mjs` `eventId`).
- Readers: `readEvents` (whole log, generator over month files) at `events.mjs`, `readEventsFrom({month, offset, maxBytes})` at `events.mjs:156` (1 MiB chunk cap `EVENT_READ_MAX_BYTES`), `eventsEnd` at `events.mjs:209`, `followEvents` at `events.mjs:245` (tails this host's event dir only; replica dirs are never followed).
- Only `lock.mjs` calls `appendEvent` (header comment `events.mjs:5`; verified — every call site is in `tools/ci/lib/lock.mjs`).

The envelope as `lock.mjs` writes it (`lock.mjs:160` `eventOf`): `{event, lock, resource: resourceOf(lock), hold_kind: lease|job|null, claimant:{kind: deploy|hub-job|agent|person, holder, repo, run, attempt, job}, lease_id, for_ms (lease only), expires_at (lease only), deadline_at:null, waited_ms:null, held_ms:null, reason:null, last_alive_at:null, ...fields}`. Pool-level events pass `lock:null, resource:null` with `pool` and `request` in `fields` (`lock.mjs:1201` `poolRequest`, `:1210`).

What can be told apart in the written log:

- **hub-job** vs job: `claimant.kind === 'hub-job'` covers the catch-up; live data confirms catch-up probe events carry `claimant {kind:'hub-job', repo:null, run:null, job:null}` and `delivery:null` — they self-identify, and they also cannot collide with any repo+job ETA match because the keys are null. `TICKET_KINDS = ['lease','job','hub-job']` (`lock.mjs:614`).
- **try**: identifiable only by absence. A lock-level try (`timeoutMs <= 0`) writes a lone `acquire` with no preceding `request` (`lock.mjs` `queuedLock` ~1482-1620, `acquireLease` ~1639-1798). A Pool try (`waitMs 0`) still writes a Pool-level `request` — but with no `eta` key and `deadline_at` equal to its own ts (`acquirePool` ~1252-1474). `waited_ms` ~0 corroborates.
- **internal locks** (`s3-*`, `s3-index`, `emulator-reaper`, bare names): never queued (AD-4, `QUEUED` at `lock.mjs:81`, `isQueued` at `:83`), so they write nothing. FR-19's "exclude internal locks" is already satisfied by the log.
- **`--no-connect` leases: NOT identifiable.** `noConnect` and `holderPid:null` are written to the owner record only (`tools/device/claims.mjs:912-955`); `connectPhone` updates the owner via `updateLease` with no event (`claims.mjs:548`). API leases carry `actor {via:'api'}`; CLI leases carry no actor and `claimant.kind 'agent'` (live tally: 86 acquires `none / kind:agent`, 14 `api / kind:agent`). A long admin hold is indistinguishable from a real lease except heuristically by `for_ms`. This is a gap for FR-19's "list long admin holds separately".
- **delivery-pending**: identifiable as `event:'timeout', reason:'delivery-pending', lock:'adb'` in big-chungus's own log. Written by the android lane's `withLock('adb', …, {timeoutReason:'delivery-pending'})` (`tools/ci/commands/android.mjs:168`), which passes no `delivery` tag and releases the reservation with the same reason (`android.mjs:175-178`). Live data: exactly one such event in November, `blocked_by:"an unknown holder"` — note `blocked_by` on the event is the `describe(owner)` STRING of the head holder only; the full holds list exists only in the run receipt (`android.mjs:175-178` writes `contention.blocked_by` to the receipt, not to the event).
- **iOS contention**: `timeoutReason:'ios-lane-contention'` on `mac-ios` (`tools/ci/commands/ios.mjs:234`) lands in the Mac's own log and reaches big-chungus only through the replica (`replicas/mac/`), never as a live stream frame. Live data: zero occurrences in November; the Mac log shows `274 catchup-idle` + `28 deadline` timeouts on `mac-ios`.
- **Pool settle double-ending**: a phone Pool request that probes an away phone writes one Pool-tagged `acquire`+`release` per probe plus its closing `timeout` — a consumer pairing one `acquire`/`timeout` per request id sees two endings (deferred-work.md spec-2-2 entry). Capacity must handle this or tolerate it.
- **Killed waiter leaves an open request**: a job killed while waiting leaves a `request` with no `timeout`/`cancel`; the dead ticket is pruned by the next acquirer, which writes a `prune` event (`lock.mjs:781,785`; deferred-work.md spec-2-3 entry, resolved by Story 6.1). Capacity's request/wait pairing must treat a `prune` as the terminal for that ticket.
- **Job events join to tickets by claimant, not id**: job `request`/`acquire`/`timeout` carry `lease_id:null`; the ticket carries `job:<repo>#<run>.<attempt>/<job>` (`jobLeaseId`, `lock.mjs:648`). Readers join on repo/run/attempt/job (deferred-work.md spec-2-3 entry).

## 2. eta.mjs and the policy queue block

`tools/ci/lib/eta.mjs` (208 lines, pure): `eta(queue, events, policy, now)` returns `{lo_ms, hi_ms, low_data}`.

- Past holds considered: `release`, `reclaim`, `force-release` with `hold_kind` job|lease and finite `held_ms` inside the window (`eta_window_days:30`); a reclaim is trimmed to `last_alive_at`. ENDS list at `eta.mjs:8,22` — includes force-release, so a force-released forgotten lease's up-to-48 h hold counts (DW-12, deferred-work.md:176-182, open low).
- Matching: jobs match by `claimant.repo` + `claimant.job` only (NOT by lock/resource); leases count only `claimant.kind 'agent'` with `for_ms>0`, as a share of `for_ms`. `'person'` leases are excluded — known gap. Reservations add their remaining grace. Unknown kinds give `hi:null`.
- Low data: samples < `eta_low_data_min_holds` (20) widens to the stated duration and sets `low_data:true` (`eta.mjs` `bounds()`).
- Other exports: `percentile`, `expectedEnd`, `formatEta`, `earliest` (AD-33 Pool ETA), `etaMoved`.
- The reporters are per-waiter (`lock.mjs:1131` `ETA_REFRESH_MS=300_000`, `:1134-1159` reporter that recomputes on position change or refresh interval); `etaHistory` (`lock.mjs:1089`) re-reads the window with `readEvents` on each recompute — this is a full-log scan per waiter refresh in the write path, not a reusable service-side cache.

`tools/ci/policy.json:59` queue block:

```json
{"wait_margin_min":2,"hold_allowance_min":{"plan":5,"android":15,"ios":60},"grace_min":10,"reservation_ceiling_min":180,"deploy_target_lease_max_min":60,"catchup_attempt_s":5,"catchup_pending_wait_min":30,"eta_window_days":30,"eta_low_data_min_holds":20}
```

`tools/ci/lib/policy.mjs`:

- Strict parsing: `exact()` at `policy.mjs:13`, `positive()` at `:18`. Top-level keys frozen at `policy.mjs:162`; `queueBlock` at `policy.mjs:293-305`, `registryBlock` `:309`, `apiBlock` `:319`. Each block is "one strict block that each story grows by its own keys and no others".
- Adding a starvation-threshold or capacity key = edit the exact list, add a validator + test, and ship a hub release (policy digest change). No starvation/capacity keys exist today. The PRD says one low-data threshold serves both ETA and Capacity — that key is `eta_low_data_min_holds`, already parsed; reuse it rather than adding a second.

## 3. Utilisation/history fold reuse

`tools/registry/history.mjs` (482 lines, pure): `createTimeline()` yields `{held: Map lock->[[s,e]], open, reserved, claims, readings}`; `foldEvent`/`foldHold`/`foldReservation`/`mergeTimelines`/`classify`/`sharesOf`/`utilisation()`; `UTILISATION_CLASSES = ['held','idle_while_reserved','idle','away','unknown']`; `lockToResource` at `history.mjs:103` handles v1a events without `resource`. **The timeline carries no claimant, wait, request or pool fields** — capacity needs a new parallel fold (arrivals/waits per resource), but can reuse `lockToResource`, the `poolMembers` pattern and the class machinery.

`tools/hub-api/utilisation.mjs` (92 lines): `createUtilisation()` = per-host cached `{position, timeline}` advanced incrementally with `openReader` from the cached position; rebuild on vanished position. DW-18 (deferred-work.md:224-230, open medium): a cached source resumes from `{month, offset}` and never looks back, so bytes appended later to an EARLIER month file than the cached position are never folded — unverified but load-bearing for any incremental capacity fold that reuses this pattern.

`tools/hub-api/history.mjs` (274 lines): `openReader` (`HISTORY_CHUNK_BYTES=256KiB`, yields to the event loop with `setImmediate` between chunks), `replicaLastTs`, `coverPeers` → `{through, partial, spokes}` (own = at; peer = max(replicaLastTs, sync proof); syncs a peer via `POST /agent/sync`), `queryHistory`. The `partial`/`synced_through`/`unreachable_ranges` machinery is directly reusable for `/capacity` — spec-10-2:31 defines `synced_through` as max(sync send time, replica last complete-line ts) and `partial` iff some peer's `synced_through` is null or before the window end.

## 4. Routes: adding `/capacity`

`tools/hub-api/routes.mjs` header (1-4): every route story adds one row to `ROUTES`, one row and one `### <Shape>` section to `docs/hub-api-contract.md`, and nothing else. `ROUTES` at `routes.mjs:620-642`, rows `{method, path, calls:'<module>.<export>', shape, handler, stream?}`; `handle()` at `routes.mjs:675`; GET routes take `{query, signal}`; the WeakMap fallback pattern for service state is `utilisationOf`/`historyOf` (`routes.mjs:277,307`).

The reserved-route rule today (`tools/hub-api/contract.test.mjs:825-852`): `/capacity` may appear only under `## Reserved` in the doc, in no route table, and in no non-test `.mjs` under `tools/` (the test walks sources and asserts `.includes('/capacity')` matches nothing), and both services must answer 404 `HUB_NO_ROUTE`. **v1c must replace this test** and move the doc row from Reserved to the route table.

Other exact sets v1c touches:

- `contract.test.mjs:463` asserts the /status top-level key set exactly `['format','contract','hosts','registry','stale','checked_at']` — a new top-level key (e.g. a starvation block) is additive under the freeze-as-floor but needs this assertion and the doc edited.
- `contract.test.mjs:497`: Hub routes not in the exclusion list `['/resources','/resources/{id}','/pools','/discovery','/stream','/history','/utilisation','/health','/status','/agent/push']` must be served by the Host Agent — a new `/capacity` Hub route must be added to that list.
- Every GET route needs a `GET_SAMPLES` entry (`contract.test.mjs:241`) and a `GET_REFUSALS` entry (`:872-890`; a GET route with no refusal entry fails `:902-903`).
- `CALLS_MODULES` (`:768`) covers five modules: claims, store, events, replica, receipt. A new module (e.g. a `capacity.mjs`) must be added there.
- Shape parsing: `parseContract` reads the route table, `### Shape` bullet lists, Error codes and Problem extensions; field notation via `flatten`/`mapPrefixes`/`openPrefixes`; "each GET route answers with exactly the field list of its shape" (`:369`).
- Freeze floor: `tools/hub-api/contract-freeze.json` (contract 1, frozen 2026-11-26) holds routes/agent_routes/shapes/codes/extensions; `freezeDiff` treats the freeze as a floor — additions pass, removals/renames fail.

**CPU-heavy replay and the 200 ms read budget (NFR-7)**: lock-dir and Event Log data are read from disk per request (the snapshot `tools/hub-api/snapshot.mjs` holds only host observations, gathered in `tools/device/observe-thread.mjs`; it has no lock/event data). A full-window replay per `/capacity` read would blow the budget on multi-MB months. The existing precedents: workers (AD-44: `observe-thread.mjs`, `emulator-thread.mjs`, one gather per worker, plain data across the boundary), or the incremental, yielding `openReader` chunk pattern with a cached position like `createUtilisation`. A capacity replay must use one of those; DW-14 (`snapshot.mjs:45-70`, gather has no deadline; a fix needs a timer decision because tools/clock.test.mjs bans timers outside `CLOCK_FILES`) is the known pitfall of the worker route.

## 5. Stream frames and status diffing

`tools/hub-api/stream.mjs` (201 lines): frame types ready, status, event, reset; `RING_SIZE=1024`; keepalive 15 s (`api.stream_keepalive_s`); `RETRY_MS=3000`; `MAX_BUFFERED_BYTES=8MiB`; `emit(type,key,at,extra)` is generic, so a new frame type is mechanically easy, but the StreamFrame shape in the contract documents only those four — a new frame type is additive under the freeze floor but needs the doc's StreamFrame section and its freeze row updated (StreamFrame fields in the freeze: `type, seq, key, at, reason, status.*, event_id, event.*`).

`tools/hub-api/changes.mjs` (168 lines): `createChangeFeed.reread()` emits new event lines from `followEvents` (this host only) as `event` frames, then one `status` frame only if the steady render differs from the baseline, debounced 250 ms (`CHANGE_DEBOUNCE_MS` in stream.mjs). **Time-only changes are never frames** ("Nothing is emitted for a change that only time causes"; doc StreamFrame section). Consequence for FR-20: a waiter crossing the 15-minute mark produces no frame — a client must derive it from `waiters[].since` + frame `at`, or the hub needs a new mechanism that does not use a timer (clock.test.mjs `CLOCK_FILES` bans self-rescheduling timers outside `lock.mjs`, `stream.mjs`, `hub-client.mjs`).

Replica caveat (`tools/hub-api/server.mjs`): replica writes do not churn the feed (non-recursive watch), so Mac events never become live `event` frames — only big-chungus's own log feeds `event` frames. A starvation signal for `mac-ios` contention cannot arrive as a live event frame; it must come via `/status` (remote host view pushed by the Host Agent) or via `/history`.

## 6. Live data a starvation signal can use

`tools/device/claims.mjs` `statusView` (1704-1799) builds per-waiter rows:

```
{lock, device, position, lease_id, holder, why, since: waiter.enqueued_at, stale, kind, repo, run, job, eta}
```

A Pool request folds to one row with `request`, `pool`, `positions{}` and `eta` = earliest of members' ETAs. Reservations rows: `{lock, device, run_key, repo, run, place, blocking, grace, reserved_at, expires_at, stale}`.

So FR-20's "waiter over 15 min" is derivable today from `/status` `waiters[].since` (enqueue time) + the document's `at`/`checked_at`, and "pending-by-contention delivery" is derivable on big-chungus from the `timeout reason=delivery-pending` event (stream `event` frame within the 250 ms debounce, or `/history`). The blocking Holds for a delivery-pending event are NOT in the event (only the head-holder `describe()` string in `blocked_by`); the full holds list is only in the run receipt — FR-20's "with the blocking Holds" needs either a live `/status` read at signal time or an additive event field.

`etaMoved` (eta.mjs) already exists for "ETA moved materially" signalling on the wire.

## 7. Deferrals and epic-10 context relevant to v1c

- `epic-10-context.md:7` — Epic 10 is explicitly "the substrate for v1c's capacity numbers and the Holocene control-surface page; nothing here computes the Capacity Estimate itself"; `:44` — v1c's `/capacity` and the Holocene page are downstream consumers of `/history` and utilisation.
- `epic-10-context.md:25` + spec-10-4 — the freeze is a floor; `/capacity` reserved and absent from code (spec-10-4:47 Never: "implement `/capacity` or any v1c route").
- spec-10-2:117 — FR-18's raw "partial for any unreachable time" was deliberately narrowed (asleep-but-later-synced counts complete); capacity inherits this semantics via `coverPeers` reuse.
- DW-12 (eta counts force-released abandoned holds), DW-18 (incremental cache never looks back at earlier months), DW-14 (worker gather has no deadline) are the three open deferrals that directly constrain the capacity fold. DW-4/DW-6 (a non-s24 `android_extra` phone sits on a bare, non-Queued lock with no events) mean capacity numbers for a hypothetical extra phone would silently be zero — today only adb/s24/mac-ios/emulator exist.
- `'person'` claimant ETA gap: eta.mjs lease matching counts only `claimant.kind==='agent'`; nothing writes `person` today (live log: 100% agent). FR-19's "how much demand names a single Resource" will see only agent leases until that gap is decided.

## 8. Live log census (read-only, 2026-11-28)

`~/.local/state/mobile-deploy-hub/events/`:

- Own log: `2026-11.jsonl`, 3661 lines, 1.75 MB, first ts 2026-11-24T02:08:10Z (4 days of history — well inside the 30-day window).
- Mac replica: `replicas/mac/2026-11.jsonl`, 3871 lines, 1.93 MB.

Event tallies (own / mac): release 1024/1103, request 956/1294, acquire 892/1015, reachability 428/0, claim 158/101, timeout 90/302, grace 48/43, force-release 14/0, extend 14/0, registry-add 13/0, expiry 11/12, registry-retire 9/0, cancel 3/0, reclaim 1/1. No `refused`, no `prune` in either log. No `delivery-pending` on mac; one on own (`green-in-between` run 45880826158, `blocked_by:"an unknown holder"`).

ETA-eligible holds (release/reclaim/force-release, job|lease, finite held_ms) — per repo+job in 4 days: green-in-between plan 54, android 45; gruvato plan 29, android 28; earshot plan 26, android 26; tower plan 20, android 19; navi plan 17, android 17; shortwave plan 12, android 12; mac-ios (mac log) 1016 total. **Against `eta_low_data_min_holds=20` per repo+job: tower-android (19), navi (17), shortwave (12) are LOW-DATA at launch.** Agent-lease ETA data: s24 57 releases (fine), adb 3 (low data), emulator ~2 (low data). Pool events: 1 request + 1 acquire in a month — Pool wait data is effectively nonexistent; a Pool capacity estimate will be low-data for weeks. hub-job probe holds: 487 release events with repo/job null (catch-up `catchup_attempt_s` 5 + `catchup-idle` timeouts, ~20 s each) — they must be excluded by claimant.kind, and they do not pollute repo+job matching because their keys are null.

## Divergences / contradictions found

1. **Reserved wording contradicts PRD FR-19.** `docs/hub-api-contract.md` Reserved row says `/capacity` is "how many Leases a Pool can take now"; PRD FR-19 defines the estimate as the mean wait now and with one more Resource. The doc row must be rewritten when the row moves out of Reserved.
2. **FR-20's "with the blocking Holds" is not in the event data.** The delivery-pending `timeout` event's `blocked_by` is the head-holder `describe()` string only (live example: "an unknown holder"); the full holds list exists only in the transient run receipt. Needs an additive event field or a live `/status` join at signal time.
3. **`--no-connect` long admin holds are invisible in the log** (item 1). FR-19 says to exclude and list them separately; today they are indistinguishable from ordinary agent leases. Needs an additive event field (e.g. on `acquire`) or acceptance of a heuristic.
4. **FR-20's 15-minute waiter crossing emits no frame** (time-only changes are never frames, changes.mjs) and timers are banned (clock.test.mjs). The signal must be derived client-side from `waiters[].since` + frame `at`, or the hub must push on a waiter-state change that crosses the threshold — which requires evaluating thresholds at reread time, not on a timer.
5. **Mac-side starvation cannot arrive as a live `event` frame** (replica writes do not churn the feed, server.mjs). The iOS lane's contention signal must ride `/status` (Host Agent pushes) or `/history` (partial-tolerant).
6. **Pool settle double-ending** (deferred-work spec-2-2): capacity pairing one terminal per request id will see two endings for probed phone requests; must tolerate or the tag rule must be fixed first.
7. **Low-data reality at launch** (item 8): several repo+job sets are under the 20-hold threshold, Pool data is ~empty, adb lease data is 3 holds. The PRD's "report no modelled point, only a replay range" in low data will be the common case at ship, not the exception — the low-data path is the primary path for v1c's first weeks.
8. **DW-18** makes the incremental fold suspect for late-arriving earlier-month replica bytes; a capacity cache reusing `createUtilisation`'s pattern inherits it.

## Recommendations for the v1c spine

1. Reuse `eta_low_data_min_holds` as the single threshold (PRD says one threshold); add no new policy keys unless a starvation threshold (15 min) or capacity window needs to be tunable — if so, follow `queueBlock` growth rules (edit exact list + validator + test + hub release).
2. Put the capacity replay fold in `tools/registry/history.mjs`-style pure module (a new sibling file), keyed by host key and lock, reusing `lockToResource`, `openReader`, `coverPeers`/`synced_through`/`partial`, and the `createUtilisation` cached-position pattern — with DW-18 either settled or documented.
3. Run the replay off the hot read path: worker thread (AD-44 precedent) or incremental yielding chunks, to hold NFR-7's 200 ms; do not scan month files per request (eta.mjs's per-refresh full-window read is a write-path precedent, not a service precedent).
4. Exclude by `claimant.kind==='hub-job'` for FR-19 (verified self-identifying in live data); exclude try events by the absence rules in item 1; treat `prune` as a ticket terminal; handle the Pool double-ending.
5. For FR-20 blocking Holds: an additive event field (e.g. `holds` on the delivery-pending timeout) is contract-safe (freeze is a floor) but is a writer change in lock.mjs; the cheaper alternative is joining the signal to a live `/status` read. Decide in the spine; do not leave it to the story.
6. Starvation signal delivery: derive from `/status` + `/stream` frames client-side (Holocene API), since crossing 15 min is time-only and Mac events never stream live. If the hub must emit it, it has to be evaluated at change-feed reread time (no timer; clock.test.mjs).
7. Adding `/capacity`: move the doc row out of Reserved (rewrite its wording to the FR-19 definition), add ROUTES row + `### Capacity` shape + GET_SAMPLES/GET_REFUSALS entries + contract.test.mjs:497 exclusion + CALLS_MODULES entry, and replace the reserved test at contract.test.mjs:825-852. New /status top-level key (if used for starvation) edits the `:463` assertion.
8. Do not add a new frame type unless the status-diff path proves insufficient; if added, update the StreamFrame doc section and the freeze row (both additive).
9. Person-claimant ETA gap: decide whether 'person' leases count in capacity demand; currently they are excluded from ETA and none exist in the log.
