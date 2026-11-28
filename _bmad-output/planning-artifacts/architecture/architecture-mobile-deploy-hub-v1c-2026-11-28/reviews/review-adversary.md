# Review: adversary lens on the v1c spine

Date: 2026-11-28. Target: `ARCHITECTURE-SPINE.md` (draft, feature altitude, build-substrate). Lens: build pairs of units one level down (v1c epics and stories) that each obey every AD to the letter and still build incompatibly: clashing shared-data shapes, two owners of one entity, conflicting mutation paths, clock smuggling, hub/Holocene contract drift, the page's write-recovery path. Read-only on everything but this file.

Not relitigated (Jarad decided): module id `mobile-deploy-hub` and env `MOBILE_DEPLOY_HUB_API_URL`, person Leases outside Lease ETA history, S24 dedicated-QA and first in `phone`, the AD-66 own-Lease map (jaradd@gmail.com to delorenj@big-chungus and delorenj@mommymac.local). Consequences are noted, never reversed. Homelab/LAN security is out of scope by standing instruction (the `X-Forwarded-User` header trust on 0.0.0.0:4000 is not raised).

## Verdict

Not ready as a build substrate. Seven high pairs remain where two builders who each follow the ADs exactly diverge or hit a code fact: the pending close against the catch-up's one-ticket-per-pass, the time-derived `stale` gate on `away`/`retire`, the Reservation forward that the far side refuses as `bad-body`, the shared relay against Candybar's 60 s keepalive and reset shape, `holds` against the 4096-byte event cap, the undefined demand trace between `capacity-fold.mjs` and `capacity.mjs`, and target membership for the emulator Pool and `match:` Pools. Five medium findings follow. Every fix is a wording change; none needs a redesign.

## Findings (ranked)

### H1 (high) AD-58: a pending cannot close correctly against the catch-up's lock use

Units: story "pending.mjs close rule" (hub) and story "catch-up delivered path" (any later catch-up edit).

AD-58 text: "A pending closes at a later `acquire` on the same lock by a `deploy` Claimant whose `claimant.repo` is the pending's repo, or a `hub-job` Claimant whose `delivery.repo` is ... It never expires on time."

Incompatibility. The catch-up takes `adb` once per pass (`tools/catchup/catchup.mjs:537-575`, `androidPass` is one `ctx.lock('adb', ...)`), installs every item in `todo`, and its ticket names one delivery only (`catchupWait`, `catchup.mjs:479-488`: "the contention-pending build, else the first build that is not settled"). Builder A implements the close rule literally: one `hub-job` acquire closes one pending, so the other repos installed in the same pass stay pending forever (starving the `pending` signal with false positives). Builder B, to avoid that, closes every pending whose repo was installed; he now needs data the event does not carry. Worse, when the S26 is away `androidPass` returns with nothing installed (`catchup.mjs:537-575`), yet the acquire has already been written, so the literal rule closes a pending for a build that was never delivered. "Delivered" has two owners: latest.json `device.status` (`catchup.mjs:1058`, `device: {status: 'installed', by}`) and `pending.mjs`. `whoInstalled` (`catchup.mjs:296-325`) reads the first.

Fix. Replace the close sentence of AD-58 with: "A pending closes only at (a) a `delivered` event on the same lock whose `delivery.repo` and `delivery.run` equal the pending's, or (b) a `refused` event (`noteRefused`, `lock.mjs:2122`) with the same `delivery`, or (c) a later `acquire` on the lock by a `deploy` Claimant with `claimant.repo` equal to the pending's repo. A `hub-job` acquire never closes a pending. The catch-up writes one additive `delivered` event per build it installs through `lock.mjs` (`noteDelivered`, beside `noteRefused`), carrying `delivery {repo, run, slug}`; latest.json `device.status` stays the only record of what is installed, and `pending.mjs` reads events only. It never expires on time." Add `delivered` to the AD-50 additive-event list and the contract note.

### H2 (high) AD-57/AD-59: the `stale.<host>` gate makes `away` and `retire` time-derived

Units: story "signals.mjs away/retire" and story "change feed and page Signals panel".

AD-59 text: "A Resource whose host has a `stale.<host>` key ... is omitted from `away` and `retire`."

Incompatibility. The `stale.<host>` key is computed at render against `checkedAt` and `maxAgeS` (`tools/hub-api/routes.mjs:228-259`, `stale: remote.stale`) and appears on elapsed time alone. The change feed emits no frame for a time-only change (`changes.mjs`, steady renders compared at the baseline instant). So `GET /status` (CLI, probe) and the stream (page) disagree about `signals.away`: the CLI renders at its own clock, the page at the last frame. The Mac pushes about every 5 min (`.candybars/mobile-deploy-hub-ios-catchup.candybar.toml`, `*/5 * * * *`) against `reachability_max_age_s` 60 (`policy.json`), so `stale.mac` is present most of every cycle and the iPad is flagged for a fraction of it: the flag flickers in the CLI and never arrives on the page. Both builders obey the AD.

Fix. Replace the AD-59 sentence with: "`away` and `retire` are gated only on `stale.<host>.unreachable` being non-null, the event-driven mark kept by `peers.mjs`, which pokes the feed. Time-only staleness never gates. Each `away` and `retire` entry for a pushed host carries `view_at`, the ISO time of the host reading it was judged from; readers print its age and the server never renders a countdown from it." Add `view_at` to the AD-57 `away` and `retire` shapes.

### H3 (high) AD-64: the Reservation force-release forward is refused by the far side as `bad-body`

Units: story "hub forwards Reservation force-release" and story "Host Agent route table".

AD-64 text: "forwards `POST /reservations/{run_key}/force-release` when its `name` is a reservable lock of another host ... through `forward.mjs` like every other Hold route: its `NAMED` entry forwards by `name`." The Conventions call it "a behaviour note, with no new field".

Incompatibility. `forwardHold` sets `body.resource = carried(place.single, rev)` when one Resource is named (`forward.mjs:214-226`). The Host Agent derives every handler from `NAMED[key].forward ? forwarding(route) : gated(route)` (`tools/host-agent/routes.mjs:164-169`), and both `forwarding` (89+, after `unwrapCarried`) and `gated` (127+) run the body check. `RESERVATION_FORCE_RELEASE_BODY_KEYS = ['why','holder','actor','name']` (`claims.mjs:1579`) and `checkReservationForceReleaseBody` (`claims.mjs:1584`) refuse any other key as `bad-body`. The builder who wraps the route in `hold()` as AD-64 says sends a carried `resource` and the far side answers `HUB_USAGE bad-body`. Flipping `NAMED.forward` (`forward.mjs:97-105`, currently `forward: false`) also flips the Host Agent route from `gated` to `forwarding`. Unit tests on each side pass; the join fails on the Mac.

Fix. Add to AD-64: "The Reservation forward sends no `resource`: `forwardHold` omits it for this key, the far side resolves by `name`, and `RESERVATION_FORCE_RELEASE_BODY_KEYS` is unchanged. The Host Agent keeps this route `gated`; the Hub-side forward is a `forwardReservation` gate, not a flip of `NAMED.forward`. A test forwards `name: mac-ios` through a fake transport and asserts the far-side `checkReservationForceReleaseBody` passes." Drop "with no new field" from the Conventions or state "no new body field".

### H4 (high) AD-63: the shared `sse-relay.ts` and moved client break Candybar's own stream

Units: story "extract sse-relay.ts, move client to `apps/web/app/hub/`" and the existing Candybar page (unchanged tests).

AD-63 text: "The relay in `candybar.ts` is extracted into `sse-relay.ts`, and both modules use it." "upstream `bodyTimeout` is 45 s". "The client stream and sync move to `apps/web/app/hub/` ... Candybar uses the moved copy ... takes a `reset` frame's `status` as its new snapshot".

Incompatibility. Three clashes. (1) Candybar's own keepalive is once a minute, on its tick (`candybar/src/candybar/api/stream.py:300-305, 500-501`; `candybar.ts:874-879`), while the hub's is 15 s (`policy.json api.stream_keepalive_s`). A shared 45 s `bodyTimeout` ends every quiet Candybar stream at 45 s. (2) A Candybar `reset` is `_notice(EVENT_RESET, seq, reason="unresumable")` with no document; the page refetches (`schedule-sync.ts`: "`reset` clears what was buffered, and asks for a fresh snapshot"). The hub's reset carries `status`. One shared sync cannot both take the frame's `status` and refetch. (3) Candybar's 502 is `{error: ...}` (`candybar.ts:1362-1406`), the hub's is problem+json `MDH_HUB_DOWN`.

Fix. Add to AD-63: "`sse-relay.ts` takes per-upstream parameters: `upstreamKeepaliveMs` (hub 15 000, Candybar 60 000) with `bodyTimeout` = 3 x that (45 s, 180 s); `onReset` of `snapshot-from-frame` (hub) or `refetch` (Candybar); and an error renderer. The moved client takes the same `onReset`. Candybar's wire behaviour, its 45 s client silence watchdog (`SILENCE_MS`) and its tests are unchanged; a conformance test runs the existing Candybar suite against the shared relay."

### H5 (high) AD-58: `holds` can push the `request`/`timeout` event past the 4096-byte cap and the event is silently dropped

Units: story "queuedLock writes pending-opening event with holds" and story "capacity fold reads open requests".

AD-58 text: the pending's `holds` is "exactly `holdsOf(owner, blockers)`".

Incompatibility. `holdsOf` (`lock.mjs:488-506`) returns `{role, kind, holder, lease_id, why, since, until, place}` per blocker, unbounded; `describe` already puts the Lease `why` into `blocked_by` (`lock.mjs:114-118`). `fit()` (`events.mjs`) truncates only top-level `why` and `reason` (`TRUNCATABLE`), then returns null; `appendEvent` throws E2BIG internally, logs `HUB_EVENT_LOG_FAILED` and returns false, so the event is dropped (`EVENT_MAX_BYTES = 4096`). A busy queue with long `why` strings loses the event that opens the pending: no pending appears, and `capacity` sees an open request with no outcome. Each builder obeys "exactly `holdsOf`".

Fix. Replace the AD-58 `holds` rule with: "`holds` is `holdsOf(owner, blockers)` cut to 8 entries with each `why` cut to 120 code points, plus `holds_more: n` for the rest. `fit()` gains a `holds` step: drop every `why` inside `holds`, then drop trailing entries, before it gives up. The censored wait of an open request is capped at its `deadline_at`." Add a test with 20 blockers carrying 2 KB `why` strings that still writes the event.

### H6 (high) AD-51/AD-52: the demand trace is undefined between the two capacity modules

Units: story "capacity-fold.mjs (replay inputs)" and story "capacity.mjs (BTR, models)".

AD-52 text: "Its arrival time is the `request` event's `ts` ... outcome is the first terminal event for its request id or `lease_id` ... later duplicates are ignored".

Incompatibility. A successful no-wait try, which is every page Lease, writes only an `acquire` and no `request` (`lock.mjs:1694`, `if (!tryOnly) note(... 'request' ...)`; `acquireLease` 1639+ records "nothing at all when it fails"). Job waits carry neither request id nor `lease_id`: `eventOf` (`lock.mjs:160-175`) sets `lease_id` only for lease subjects, and a job has `claimant {kind, holder null, repo, run, attempt, job}`. Pool-level requests exist separately (`poolRequest`, `lock.mjs:1201`, `request: id` even for a try). The fold author joins by id and misses every job wait; the capacity author counts lone `acquire`s as arrivals or not. The trace record is never shaped, so the two modules cannot meet.

Fix. Add to AD-52: "A lone `acquire` with no `request` is an arrival at its `ts` with zero wait. A job wait joins its terminal events by `(host, lock, claimant.repo, claimant.run, claimant.attempt, claimant.job)`. `capacity-fold.mjs` alone builds the trace, one record per arrival: `{host, key, class: 'pinned'|'flexible'|'fixed', member, arrival_ms, deadline_ms, start_ms|null, end_ms|null, outcome, hold_ms}`; `capacity.mjs` reads only that record."

### H7 (high) AD-52/AD-55: target membership for the emulator Pool and `match:` Pools is undefined

Units: story "capacity targets and members" and story "emulator Pool capacity".

AD-52 text: members are "registered and not retired as of the window's `to`, from `created_at` and `retired_at`".

Incompatibility. The emulator Pool is one Registry Resource, but its size `c` is `hostPool` (`tools/device/emulator.mjs:63-81`): `$HUB_EMULATOR_POOL` (CLI only), else `<lock dir>/emulator-pool`, else Registry `pools.emulator.size`, else 2, with `MAX_POOL` 8. `created_at` cannot give it. A named Pool is its seeded members plus runtime linux phones that are not `dedicated_qa` (`tools/registry/match.mjs:92-157`), and a `match:` Pool request names `match:<canonical query>` (`claims.mjs:386`) with no target of its own. Builder A counts a `match:` request toward every Pool whose members it could be served from; builder B drops it. A Resource target either includes Pool requests served on it or not. Pool-list and `dedicated_qa` edits are registry events, not in a `created_at` derivation.

Fix. Add to AD-52/AD-55: "The emulator Pool's `c` is `hostPool` at `to`, and the method note says so. A `match:` request is flexible demand of the named Pool whose member set equals the set it was served from; otherwise it is listed in `sample.excluded.match`. A Resource target counts every arrival whose outcome was on its lock, pinned and flexible. Membership as of `to` replays the `registry-*` events before `to`; `created_at`/`retired_at` is the fallback only for a `rev 0` seed."

### M1 (medium) AD-62/AD-63: two status-document shapes reach the page

Units: story "module `status` read" and story "page sync".

AD-62 says the module "validates only the fields it uses, field by field with allowlist projections" and wraps reads in the Candybar `source` shape; AD-63 relays raw frames. The page then holds a projected snapshot and applies raw `ready`/`status`/`reset` frames on top (the Candybar sync does `fromSnapshot`, `applyEvent`), so a field the projection drops is present after the first frame and missing before it.

Fix. AD-62: "The module's `status` read is `{source, status}` with `status` the hub document verbatim apart from the `contract` check and a top-level key check. The page has one parser, `parseStatus`, applied to the snapshot and to every `ready`, `status` and `reset` frame."

### M2 (medium) AD-50/AD-55 against AD-57/AD-58: two owners of starvation and pending

Units: story "signals.mjs" and story "capacity.mjs `starved`/`pending`".

AD-55 lists `starved: [...]`, `pending: [...]` and `series[].starved` with no shape and no tie to the AD-57 predicates, so `capacity.mjs` re-derives them and the two disagree on edges (hub-job waiters, the `starving_at` boundary).

Fix. AD-55: "`signals.mjs` exports `isStarving` and `pendingOpen`; `capacity.mjs` imports them and never restates the predicate. `starved` and `pending` use the AD-57 entry shapes. Hub-job waiters are excluded from `starved` everywhere."

### M3 (medium) AD-61/AD-56/AD-55: window handling defeats the memo and can be refused

Units: story "module capacity/utilisation read" and story "hub window validation".

AD-61 maps `window` to `from` server-side and leaves `to` to the hub; AD-56 memoizes by `(target, from, to, positions)`; AD-55 floors `to` to the minute. The module's unfloored `from = now - window` never repeats, so the memo never hits; a 30-day window straddling a minute can exceed `max_window_days` and answer `bad-window`; "1 h for a window of 1 day" is ambiguous at 24 h plus a minute.

Fix. AD-61: "The module and the CLI send `to` (their own now floored to the minute) and `from = to - window`. The hub floors both; the span check allows <= `max_window_days`. `bucket_ms` is 1 h when `to - from <= 86 400 000`, else 1 day, UTC-aligned."

### M4 (medium) AD-65/Conventions: write recovery is unreachable for long writes and the id lifecycle is open

Units: story "page Lease take" and story "page emulator force-release".

Next's rewrite has a 30 s `proxyTimeout` (`next/dist/server/lib/router-utils/proxy-request.js`: `proxyTimeout || 30000`) and on error answers `res.statusCode = 500` with the plain body "Internal Server Error". Writes longer than 30 s (emulator slot force-release 150 s, emulator take 900 s) reach the page as that 500, never as `MDH_UNKNOWN` 504, so recovery keyed on `MDH_UNKNOWN` never fires. Separately, a reused id that is no longer held is taken again by the hub (`createLeaseWaits` comments, `claims.mjs:995-1006`), so capacity's "later duplicates are ignored" (AD-52) drops the second Lease and the board resolves the wrong one.

Fix. AD-65: "A network error or any 5xx that is not problem+json on a write is treated as `MDH_UNKNOWN`. A fresh id is minted per submit, deleted from `sessionStorage` once the outcome is resolved, and never sent twice. Recovery covers every write class; a lost force-release is resolved by re-reading the board."

### M5 (medium) Conventions: the 4 s read timeout against `coverPeers`

Units: story "module capacity/utilisation/history reads" and story "capacity panel".

`coverPeers` (`tools/hub-api/history.mjs:192-212`) runs `syncPeer` over ssh (`peer_connect_timeout_s` 5) whenever `through[host] < windowEnd`, so `/capacity`, `/utilisation` and `/history` exceed the module's 4 s read timeout about once per 5-minute mark window while the Mac sleeps. The panel's refresh cadence is undefined, so a builder may refetch on every frame.

Fix. Conventions: "Reads of `capacity`, `utilisation` and `history` use 10 s. The capacity panel reads on open, on a window change and on explicit refresh, never on a frame."

## Lower notes (not counted as pairs)

- AD-59 `since` rebuild lookback is unbounded. Read back months until the run breaks or `retire_suggest_absent_days`; say whether any `unknown` or only `track-lost` leaves a run unbroken.
- The module holds hub bounds: a 900 s ceiling against `HUB_EMULATOR_BOOT_TIMEOUT_MS` (360 s default, `forward.mjs`), and "for_ms within the hub's bounds" needs policy caps, against AD-60's "Holocene reads no threshold".
- On the Mac, `hub-device status` never asks the API (`hub-device.mjs:474-487`, "only the Linux host asks"), so Signals reads `unavailable` there. Say so in AD-57.
- `source.ageSeconds` (Candybar shape) is a relative duration, against "No served field is a countdown". Add an absolute `at`.
- The events panel gets no Mac events live (replica writes do not churn the feed). Refetch `/history` when a status frame changes `hosts.mac`.
- Email case: `apps/web/app/api/projects/review-proxy.ts:34` lowercases `x-forwarded-user`, while AD-66 records it verbatim. Compare the own-Lease match case-insensitively.
