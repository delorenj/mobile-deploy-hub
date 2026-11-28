# Review: v1c spine against its inputs (reconcile lens)

Reviewed: `ARCHITECTURE-SPINE.md` (draft, 2026-11-28), against PRD `prd.md` (FR-19, FR-20, FR-24 to FR-28, NFR-3 to NFR-8, sections 4.6, 7.1, 7.2, 10, SM-3, SM-5, glossary), `addendum.md` (B.8, B.9, C), the v1a and v1b spines (AD-1 to AD-49), `docs/hub-api-contract.md`, and the hub code at HEAD (`320f42f`, v1.2.62). Read-only; this file is the only write.

## Verdict

**Needs revision before build.** Most of the inputs landed, and several landed better than the inputs had them: the BTR replay replaces B.9's double-counting formula, `no-flexible-demand` replaces a misleading Erlang C figure, and the relay fixes the keepalive/watchdog flap. But four places contradict an adopted parent decision, the contract, or the code. Each would make two builders diverge, or ship a page that quietly does the wrong thing:

1. AD-58 calls iOS contention a pending delivery. AD-22 [ADOPTED] says iOS contention fails red.
2. AD-64 drops AD-48's `resource` rule, so page writes on Mac Holds silently do nothing. The Mac's Reservation can't be reached at all.
3. AD-65's id handoff can't work through the Next rewrite, and undici's 300 s headers timeout cuts emulator boots short.
4. AD-59's `since` names an owner (the Host Agent's `noteReachability`) that does not exist. Its "last event" rule also resets at every Hub API restart, so FR-28's 14-day retire suggestion never fires.

## What landed (no action)

| Input | Where it landed |
| --- | --- |
| FR-19 every figure (arrivals, hold mean and variance, mean and p95 wait, c+1 range, hours per week, pinned share; sample size, window, utilisation, method always) | AD-53, AD-54, AD-55 |
| FR-19 low data: no point number, replayed range | AD-54, glossary single threshold (AD-60 reuses `queue.eta_low_data_min_holds`, verified 20 in `policy.json`) |
| FR-20 15 min, hub-job never starving (FR-7) | AD-58, AD-60 |
| FR-24 2 s updates, hub-down board with last-good time and no writes | AD-62, AD-63 |
| FR-25 "the form keeps what Jarad typed", every refusal with its reason | AD-64 (Refusals) |
| FR-27 windows 1/7/14/30, "never hides the flag" | AD-61, AD-54, Conventions (flags rendered as text, never hidden) |
| FR-28 30 min and 14 days | AD-60 |
| PRD 4.6 "built like Candybar", meaning the Schedule half, not the polling Definitions half | AD-63 |
| PRD 7.2 no Bloodbank Hold events | AD-68, Deferred |
| Addendum B.8 module wiring; `HUB_API_URL` departure recorded | AD-61, Departures |
| Addendum B.9 / C departures (savings formula, Erlang A, sources) | AD-53, AD-54, Departures |
| Contract additive rules, `contract` stays 1, Reserved row moves, `control-surface` in `ACTOR_VIA` (verified `lock.mjs:192`) | AD-55, AD-57, Conventions |
| AD-19 / NFR-3: no hub timer, one Candybar job | AD-56, AD-57, AD-68 |
| AD-23: no v1c service writes a file | Inherited row, AD-68 (the probe is a Candybar job, not a service) |
| AD-36 / AD-37: page Leases are lock-only and expiry-bound, and the page never waits | AD-64, AD-65 |
| AD-38: confirm step is the page's, `why` required | AD-64 |
| AD-41: absolute times, no frame on time alone | AD-57 |

## Findings

### F1 (high): AD-58 makes iOS contention a "pending delivery", against AD-22 [ADOPTED] and FR-30's iOS deviation

- **Source:** v1a AD-22 says "FR-30 does not apply to iOS in v1: `mac-ios` wraps the build, so a wait that runs out leaves nothing to deliver. The iOS job fails with `HUB_LOCK_TIMEOUT`." The FR-30 iOS deviation (Jarad, 2026-11-24) says the same. FR-20 flags "any deploy delivery that went pending because of a Hold".
- **Spine:** AD-58 opens a pending at "a `timeout` event with `reason: delivery-pending` (Android in the own log; iOS `ios-lane-contention` through the Mac replica)". Its close rule is a later same-repo `acquire` of the lock.
- **Effect:** the board and the probe's `kind="pending"` series would show a red iOS job as "pending, the catch-up will install it". Nothing will install it: there is no build. The entry also closes on an unrelated later iPad catch-up acquire for the same repo, as if the delivery had happened. A builder following AD-22 leaves iOS out; a builder following AD-58 puts it in.
- **Fix:** replace the iOS clause. Suggested wording for AD-58's Pending bullet:
  > **Pending** opens at a `timeout` event with `reason: delivery-pending` (Android, in the own log). iOS contention is red, not pending (AD-22): an `ios-lane-contention` timeout from the Mac replica is listed as `signals.contention: [{host, event_id, at, lock, repo, run, job, holds}]`, which closes never and leaves the list after `signals.pending_lookback_days`. `/capacity` flags `ios-contention-revisit` when 2 or more fall in any 14 days (AD-22's revisit trigger).

  Also add `contention` to AD-57's shape and the probe's `kind` label set, and add a Departures row if Jarad wants iOS shown as pending anyway.

### F2 (high): AD-64 drops AD-48's `resource` rule, so page writes on Mac Holds are silent no-ops, and the Mac Reservation is unreachable

- **Source:** v1b AD-48: "Release, cancel and extend bodies carry `resource`, and a Pool cancel carries `pool` and the host key, so no receiver searches the fleet by id." The contract says "`GET /leases/{id}` and a bare release, extend or force-release name nothing and run here", and "The Reservation force-release is not forwarded". Verified in code: `NAMED` in `tools/device/forward.mjs:97-104` (`'GET /leases/{id}'` names nothing; Reservation force-release has `forward: false`), and `hubHold` in `tools/hub-api/routes.mjs:568` ("A request that names nothing … is answered here"). FR-11 and FR-26: "Jarad can force-release any Lease or Reservation from the Control Surface".
- **Spine:** the AD-64 table gives extend, release, force-release and cancel no fixed fields. AD-65 recovers a lost answer with `GET /leases/<id>`.
- **Effect, for an `ios-lane` (Mac) Hold:**
  - A page release with no `resource` runs on big-chungus, finds nothing, and answers 200 `outcome: none`. The page reports success and the Mac Lease stays.
  - Extend and force-release answer 404 `unknown`.
  - Lost-answer recovery for an iPad Lease answers 404 `unknown` while the Mac holds it.
  - A dead run's `mac-ios` Reservation, from `preflight-ios`, cannot be cancelled from the page at all. That is FR-26 "cancel Reservations" for the one Reservation that can sit 3 h.
- **Fix:**
  1. Add a fixed field to every AD-64 row except Register and Edit: `resource: <the board row's Resource id>`. Add `pool: <row.pool>` on a Pool-request cancel. Never send `host`: the Hub API sets it when forwarding (`forward.mjs:220`), and a `host: linux` on a Mac request is `HUB_WRONG_HOST`.
  2. For AD-65, add: "A lost answer for a Lease on another host is recovered from the board (`hosts.<host>.locks[].lease_id`), because `GET /leases/<id>` never forwards."
  3. Decide the Mac Reservation explicitly. Either add a hub story so `/reservations/{run_key}/force-release` with `name: mac-ios` forwards like the other Hold routes (an additive behaviour; the refusal set is unchanged), or list "force-release of the Mac's `mac-ios` Reservation from the page" under Deferred with the CLI workaround (`hub-device force-release --reservation <key>` on the Mac).
  4. The "Fixed fields" column also omits fields the contract requires on `POST /leases`: `holder` (required even with `actor`) and a non-empty `why`. The Lease form needs a `why` field.

### F3 (high): AD-65's id handoff can't work through the Next rewrite, and undici cuts emulator boots at 300 s

- **Source:** the contract on waits and emulator takes: "the server writes nothing, no status line and no header, until the outcome", and an emulator take "answers when the emulator has booted, which takes minutes". The boot budget is `HUB_EMULATOR_BOOT_TIMEOUT_MS`, default 360 000 (`forward.mjs:223`), and is not served in the contract. The holocene sweep, headline 2: Next 15 `proxyTimeout` is 30 s for POSTs too.
- **Spine:** AD-65 says the module "mints each Lease id … and returns it to the page before the hub answers (`X-Request-Id`)", and "The upstream call is bound by … the provision budget plus 30 s".
- **Effect:**
  - `X-Request-Id` is a header on the hub's answer, so the module only has it to pass on after the hub answers. Returning it earlier means flushing a 200 status before the outcome. That breaks AD-64's "refusal reaches the page with its problem `code`" as an HTTP status, and Next still cuts the leg at 30 s.
  - One builder flushes headers early. Another waits, and then the page never learns the id it needs for `GET /leases/<id>`.
  - Separately, Node's global `fetch` (undici) has `headersTimeout` 300 s by default. A boot that runs past 300 s makes the module's fetch fail, the hub sees its client vanish, and per the contract "aborts the boot: what was made is torn down". That is the exact case AD-65 exists for.
  - The module also cannot read the hub's boot budget.
- **Fix:** suggested wording for AD-65 Id and Bound:
  > **Id.** The page mints the Lease id (`l-` plus 12 lowercase hex for a phone or lane, `e-` plus 12 for an emulator take, the claims convention, `claims.mjs:268`) and sends it in the body. The module refuses any other shape 400 and forwards it unchanged, so the page holds its id before any answer and a repeat of the same id and holder never takes a second Lease.
  >
  > **Bound.** The module calls the hub with an undici dispatcher whose `headersTimeout` and `bodyTimeout` are at least the bound: 390 s for an emulator take (the hub's 360 s default boot budget plus 30 s, a literal in the module, with a test that pins it to the hub's default), 30 s otherwise.

  The wording "the contract's client id format" should go: the contract's `id` rule is only "lowercase letters, digits and dashes, at most 64".

### F4 (high): AD-59's `since` has no Mac owner and resets at every Hub API restart, so FR-28 can't fire as written

- **Source:** FR-28: "offline or absent for more than 30 minutes is flagged; after 14 days `absent` the Control Surface suggests retiring it."
- **Code facts:**
  - Only `tools/hub-api/{readings,peers,track}.mjs` call `noteReachability`. No file under `tools/host-agent/` does, and the live Mac log has 0 `reachability` events (capacity-seams sweep tally `428/0`).
  - The contract says "the first reading after a service start is logged with `from: null`", and a closed track socket logs `to: unknown, reason: track-lost` for every tracked phone.
  - The Hub API restarts at every `hosts:install`, which happened three times in the last few days (v1.2.60 to v1.2.62).
- **Spine:** AD-59 says `since` "is recorded by the same owner that calls `noteReachability` (… the Host Agent for `mac`). At start it is rebuilt from the last `reachability` event per Resource in that host's own log."
- **Effect:**
  - The iPad, the one Mac device, always has `since: null` and is never flagged away.
  - For a big-chungus phone, "the last event" after a restart is the `from: null` first reading, or a `track-lost` → `unknown` → probe sequence. That restarts the clock, so a phone absent for weeks never reaches 14 days.
  - Separately, a quiet Mac that is not marked unreachable keeps its last pushed iPad reading indefinitely (the iPad is read only on request), so an old `offline` can flag "away" overnight. That is the very case AD-59's Prevents line names.
- **Fix:** suggested wording:
  > `since` is the `ts` of the first event in the current unbroken run of the same `to` state in that host's own log, where a `from: null` restart reading or a `track-lost` → `unknown` gap followed by the same state does not break the run.

  Add a hub story: "the Host Agent keeps a readings cache through `createReadings` and calls `noteReachability` on change (as `readings.mjs:1-3` already intends), and its pushed readings carry `since`". Add to AD-59: "`away` omits a Resource whose host is in `stale.*` (view older than `reachability_max_age_s` or marked unreachable). The page shows 'Mac quiet since <stale.mac.since>' instead."

### F5 (medium): AD-58 leaves open when the pending fold advances and how a pending closes, and the `holds` field isn't "the same list the receipt carries"

- **When it advances.** "Advanced like the capacity fold" means on request (AD-56). But FR-20 needs a pending "on the Control Surface within 2 seconds", and the capacity fold also calls `coverPeers`, which reaches `/agent/sync` over ssh. A builder who copies it puts ssh on the `/status` path, against NFR-7 and AD-44. **Fix:** "The pending fold advances in the change feed's re-read, over the same new own-log lines the re-read sends as `event` frames, and on each applied `/agent/push` replica append, before the status document is rendered. It never calls `coverPeers` or `/agent/sync`."
- **The close match.** The catch-up runs outside GitHub. `buildTicket` takes `repo` from `GITHUB_REPOSITORY`, so a hub-job acquire has `claimant.repo: null`, and the repo is in `delivery.repo` (`lock.mjs:660`, `:1483`). "A … `hub-job` Claimant of the same `repo`" matched on `claimant.repo` therefore never closes an Android pending. **Fix:** "of the same repo: `claimant.repo` for a deploy, `delivery.repo` for a hub-job."
- **The `holds` field.** The receipt's list is `holdsOf(owner, blockers)` (`lock.mjs:488`): `{role, kind, holder, lease_id, why, since, until, place}`. AD-58 lists `{lock, resource, lease_id, holder, claimant_kind, since, expires_at}`. **Fix:** "`holds` is exactly `holdsOf(owner, blockers)`, the list the `HUB_LOCK_TIMEOUT` error already carries as `.holds`." Add to AD-62: "A pending event with no `holds` (written by an older pin) shows its `blocked_by` string."

### F6 (medium): AD-68's probe ssh-es the Mac every 2 minutes, and leaves open what "signals counts" means

- **Source:** NFR-8 ("never a periodic stream"). v1b AD-26: "the Hub API calls a Host Agent only to serve a request".
- **Spine:** the probe "reads `/health` from both services through `hub-client.mjs`". For the Mac, that is one ssh relay every 2 minutes, around 720 a day, mostly 5 s connect timeouts while the laptop sleeps. It feeds a series that AD-68 says nothing alerts on.
- **"Counts":** AD-57 lists entries before their threshold. One builder counts every entry; another counts only entries with `*_at ≤ now`. The first reports every waiter as starving.
- **Fix:** suggested wording:
  > The probe reads only the Hub API (`/health`, `/status`). Mac liveness is `mobile_deploy_hub_peer_view_age_seconds{host}` from `stale.<host>.since` and `mobile_deploy_hub_peer_unreachable{host}` from `stale.<host>.unreachable`. No ssh. `mobile_deploy_hub_signals{host,kind}` counts entries whose `starving_at`, `flag_at` or `suggest_at` is at or before the probe's own clock, and every `pending` entry.

### F7 (medium): AD-62 marks the Mac stale whenever its view is over 60 s old, which is nearly always

- **Source:** FR-24 says "Mac data is marked stale while the Mac is unreachable". The contract puts a host under `stale` when its pushed view is over 60 s old or it is marked unreachable. NFR-8 has the agent push only on change, so a quiet, awake Mac has `stale.mac` almost all day.
- **Spine:** AD-62: "Mac data is marked stale from `/status.stale.mac` and `hosts_unreachable`".
- **Effect:** one builder shows the whole Mac section stale all day. Another reads `stale.mac.unreachable` and shows it only when unreachable.
- **Fix:** suggested wording:
  > The Mac section always shows its view's age (from `stale.mac.since`, else fresh). It is marked unreachable only when `stale.mac.unreachable` is non-null. An old view on a reachable Mac reads "last change <age> ago", never "down".

  Also define `signals.hosts_unreachable` from the same in-memory marks (`peers.mjs`) that fill `stale.<host>.unreachable`, or drop it. As written there are two sources for one fact, which AD-50 forbids.

### F8 (medium): the module's 10 s write timeout is shorter than the hub's own bound

- **Source:** the contract and AD-48 bind a non-wait call at 30 s (`hub-client` `CALL_MARGIN_MS`). An emulator slot force-release can wait up to 2 min for the `emulator-reaper` lock. A forwarded iPad take reads `devicectl` for up to 10 s on top of a 5 s ssh connect.
- **Spine:** Conventions: "write 10 s (lease per AD-65)". AD-65: "30 s otherwise". These two contradict each other.
- **Effect:** with a 10 s timeout the page reports a failure for a force-release that applied.
- **Fix:** Conventions should read:
  > Timeouts: read 4 s; write 30 s (an emulator slot force-release 150 s; an emulator take per AD-65). A write that times out is shown as "may have applied" (the `HUB_API_UNKNOWN` meaning) and the page re-reads the board. It is never shown as a refusal.

### F9 (medium-low): AD-61's read list has no `/pools`, so FR-24's Pools have no source

FR-24 is "every Resource and Pool". `/status` has no Pool list (only `registry.resources`), and `/capacity` targets exist only per window. **Fix:** add `pools` and `health` to AD-61's mirrored GET list: "`health`, `status`, `stream`, `discovery`, `resources`, `pools`, `capacity`, `utilisation`, `history` and `leases/<id>`". Re-read `pools` when a `status` frame's `registry.rev` changes.

### F10 (low): AD-55 refusals and contract-test details are incomplete

- **Refusal reasons.** AD-55 names only `bad-window` and `bad-target`. Add "an unknown, repeated or empty key is `bad-query`; a bad time or `from` not before `to` is `bad-range` (as `/utilisation`); both `pool` and `resource`, or an unknown name, is `bad-target`". List them in the `HUB_USAGE` row of the contract's error table.
- **`Calls` cell.** The contract's format is `<module>.<export>` over a fixed module list, so "naming `tools/hub-api/capacity-fold.mjs`" isn't a valid cell. Name the export (for example `events.readEventsFrom`, as `/utilisation` does, or add `capacity` to the module list).
- **Host Agent exclusion list.** `contract.test.mjs:497` makes every Hub route not on an exclusion list a Host Agent route, so `/capacity` must be added there too.

### F11 (low): rows missing from the Departures table

- **FR-19's example.** FR-19 gives "(for example `--no-connect` holds)" as administrative holds. AD-52 says administrative "is never judged by `--no-connect`". Add a row so a builder reading the PRD doesn't reinstate it.
- **v1b Deferred.** It promised "down alerts for the two services". AD-68 alerts on the Hub API only (NFR-8). Add a row.

### F12 (low): Open Question 1 can close as "no map"

The CLI default holder `${USER}@${hostname()}` (`hub-device.mjs:362`) is `delorenj@big-chungus` for every agent pane on big-chungus, not only Jarad. A module map treating it as Jarad's own would offer plain release, with no confirm, on agents' Leases. FR-26 "shows as Jarad's on `hub-device status`" is already met by the Google email holder and `actor.via: control-surface`. **Fix:** close Open Question 1 as "no map". If Jarad wants his CLI Leases to read as his own on the page, he sets `HUB_DEVICE_HOLDER=<his Google email>` in his own shell; that variable already exists.

### F13 (low): smaller ambiguities

- **AD-63 "refetches on `reset`".** The contract's refetch after `reset` is `GET /history`. The page's snapshot is `/status`, and the `reset` frame already carries it. Say: "on `reset`, take its `status` as the snapshot and refetch `/history` for the events panel."
- **AD-56, main-thread compute.** `capacity()` runs synchronously on the main thread. Only its reads yield, but the inherited AD-44 says reads never block the event loop. Say: "the replay yields (`setImmediate`) between traces".
- **SM-5.** "Members at the window's end" should say "as of `to`, from `created_at` and `retired_at` in `registry.json`, not the current `/pools`". Then `GET /capacity?to=<registered_at>` reproduces the estimate Jarad saw when the Resource was added, which is how SM-5 is checked. SM-3 is not addressed: say the register form re-reads `/discovery` when it opens.
- **The module's own errors.** The module's 403 and 502 should be problem+json with a `code` (for example `MDH_NO_IDENTITY`, `MDH_HUB_DOWN`) and a `reason`, so the page has one refusal renderer. The Candybar shape is `{error}`, and the hub's own forwarding 502 is `HUB_API_UNKNOWN`.
