# Review: confirm pass on the v1c spine (gate pass 2 fixes)

Date: 2026-11-28. Target: `ARCHITECTURE-SPINE.md` at commit 9281a9a. Inputs: `review-rubric.md`, `review-reality-r2.md`,
`review-adversary.md` and `review-reconcile-r2.md`, plus the memlog's last ~17 entries (lines 80 to 96). Code claims were checked
against the hub at HEAD and `~/code/33GOD/holocene`. Read-only on everything except this file.

**Verdict: FAIL.** Every high and medium finding from the four reviews is resolved, or its suggested wording was rejected with a
reason in the memlog. Four new medium issues come from the amended text itself. Three are contradictions inside the capacity and
signals rules, and one rests on a false claim about the registry events. Each one is a one-sentence fix, and none needs a redesign.

## 1. Status of every high and medium finding

### review-rubric.md

| Id | Sev | Status | Where the spine resolves it |
| --- | --- | --- | --- |
| F1 `holds` unbounded in a 4 KiB event | high | Resolved | AD-58 `holds`: cut to 8 entries, each `why` cut to 120 code points, plus `holds_more`. A new `fit()` holds step and a test with 20 blockers of 2 KiB. The Inherited AD-9 row agrees. |
| F2 Reservation forward against the body check | medium | Resolved | AD-64 hub half: "`forwardHold` sends the body as received (`why`, `holder`, `actor`, `name`) and carries no `resource`". The key set and refusals are unchanged, and a test covers the fake transport. |
| F3 one relay helper against Candybar's wire | medium | Resolved | AD-63 options table (`upstreamKeepaliveMs`, `pingFromKeepalive`, `renderError`, `onReset`). Candybar's stream tests run unchanged against the helper. |
| F4 no-wait takes have no `request` | medium | Resolved | AD-52 "A no-wait take" (verified: `lock.mjs:1694` writes `request` only `if (!tryOnly)`). |
| F5 signals computed on a snapshot | medium | Resolved | AD-57: "inside the status-document render, the function that derives `stale`, at the same `at` … never cached across renders". The Binds line has a leftover word, see low L7. |
| F6 memo never hits | medium | Resolved | AD-55 floors a supplied `from` and `to`, and AD-56 keys the memo on the floored values. |
| F7 shapes named, not defined | medium | Resolved, but the amendment adds new issues | AD-55 now pins `members`, the integer counts, `notes`, `starved`, `pending`, `series[].starved` and Pool `utilisation`, and AD-57 pins `claimant`. Two of the amended sentences start new mediums: N2 (`claimant` source) and N4 (Pool `utilisation`). |
| F8 membership as of `to` | medium | Resolved, but the mechanism is new and false | AD-52 Membership now uses `match()` over "the Registry as it stood at `to`". The way it rebuilds that Registry cannot work, see N1. |

### review-adversary.md

| Id | Sev | Status | Where the spine resolves it |
| --- | --- | --- | --- |
| H1 pending close against the catch-up's one ticket per pass | high | Resolved | AD-58 Close adds a new `delivered` event through `noteDelivered`, a `refused` event of the same repo, or a later deploy acquire. A `hub-job` acquire alone never closes a pending. The choice is recorded in memlog line 84. |
| H2 the time-derived `stale` gate on away and retire | high | Resolved | AD-59 gates only on `stale.<host>.unreachable` non-null, and `view_at` was added to the AD-57 `away` and `retire` shapes. AD-68 follows the same gate. |
| H3 Reservation forward refused as `bad-body` | high | Resolved | AD-64 hub half: `hold()` wraps the route, the forward carries no `resource`, and `NAMED` stays `forward: false`. |
| H4 shared relay breaks Candybar | high | Resolved | AD-63 options table, including `onReset` for the moved client. |
| H5 `holds` against the 4096-byte cap | high | Resolved | AD-58 `holds` and `fit()` step. The censored-wait cap at `deadline_at` is in AD-52. |
| H6 demand trace undefined between the two modules | high | Resolved, but the amendment adds a new issue | AD-52 adds the trace record, the job-wait join key and the lone-acquire rule. The rule that `capacity.mjs` reads only that record contradicts AD-55, see N3. |
| H7 emulator and `match:` Pool membership | high | Resolved, but the mechanism is false | AD-52: emulator `c` is `hostPool` at `to`, `match:` requests are handled and `excluded.match` exists, and a Resource target counts both pinned and flexible demand. The rebuild from `registry-*` events is N1. |
| M1 two status-document shapes reach the page | medium | Resolved | AD-61 `{source, status}` with the document verbatim and one `parseStatus`. AD-62 Validation names it as the one exception. |
| M2 two owners of starvation and pending | medium | Resolved, but the amendment adds a new issue | AD-55 "One predicate". Where the predicates are used conflicts with AD-51 and AD-52, see N3. |
| M3 window handling | medium | Resolved | AD-50, AD-55 and AD-61: `to` floored to the minute, `from = to − window`, a span equal to the maximum passes, `bucket_ms` 1 h when the span is 1 day or less. |
| M4 write recovery, id lifecycle | medium | Resolved | AD-65 Id (a fresh id per submit, deleted once resolved) and Lost answer (any answer that is not a 2xx module body or problem+json is unknown; a force-release resolves from the board). |
| M5 4 s read against `coverPeers` | medium | Resolved | AD-65 timeout table and Conventions: history reads take 10 s, and the capacity panel reads only on open, window change and explicit refresh. |

### review-reality-r2.md

| Id | Sev | Status | Where the spine resolves it |
| --- | --- | --- | --- |
| 1 Reservation forward | high | Resolved | AD-64 hub half; the Seed lines for `hub-api/routes.mjs`, `host-agent/routes.mjs` and `forward.mjs`. |
| 2 away against `stale.<host>` | high | Resolved | AD-59 gates on unreachable only, and AD-68 follows the gate. |
| 3 45 s `bodyTimeout` against Candybar | high | Resolved | AD-63 table (45 s and 180 s); the Conventions Module timeouts row. |
| 4 Next's 500 and the 30 s race | high | Resolved | AD-65 Lost answer; writes 25 s in AD-65 and in Conventions. |
| 5 undici seam does not typecheck | medium | Resolved | AD-65 Transport (`typeof import("undici").fetch`, `Agent` as `init.dispatcher`, the Candybar alias moves); Stack row. |
| 6 test cannot see the dispatcher | medium | Resolved, with a leftover phrase | AD-65 Timeout table test (silent upstream on an ephemeral loopback port, scaled table). The Conventions Tests row still says "a fake clock for the AD-65 bound", see low L4. |
| 7 `createReadings` is phone-only | medium | Resolved | AD-59 "The Mac's owner": an `own(records, hostKey)` seam, and the Host Agent passes its lanes and `laneReachability`. |
| 8 catch-up `delivery` tag is one per pass | medium | Resolved with a different fix (memlog line 84) | AD-58 Close (`delivered` per installed build). r2's wording, a `hub-job` acquire whose delivery matches, was rejected because it leaves other repos' pendings open. |
| 9 Cloudflare Tunnel hop | medium | Resolved | Stack "Public edge" row, the diagram's `CT` node, and the AD-67 re-run trigger. |
| 10 stale Next upgrade target | medium | Resolved | Stack "Holocene web" row (15.5.29 backport, 16.4.6); Deferred chore. |
| 11 ship check cannot authenticate | medium | Resolved | AD-67 Ship check (Kapture session, or its OIDC cookie with `curl --resolve`). |

### review-reconcile-r2.md

| Id | Sev | Status | Where the spine resolves it |
| --- | --- | --- | --- |
| N1 iPad unflaggable | high | Resolved | AD-57 adds a `readings` input ("the one source for `away` and `retire`"); AD-59 gates on unreachable only. |
| N2 Reservation forward not buildable | high | Resolved; the suggested fix was rejected with a reason (memlog line 81) | AD-64 hub half. The suggested `forward: true` plus a forward-only `resource` was rejected because it flips the Host Agent to forwarding `adb`-named calls and widens the body check. |
| N3 pending close misses one delivery per pass | medium | Resolved; the suggested fix was rejected with a reason (memlog line 84) | AD-58 `delivered` event. "Any `hub-job` acquire closes" was rejected because it closes a pending while the S26 is away and nothing was installed. |
| N4 45 s `bodyTimeout` on Candybar | medium | Resolved | AD-63 options table. |
| N5 the module's own `from` defeats the memo and trips `bad-window` | medium | Resolved | AD-61 Reads, AD-55, AD-50 `--days`. |

The reconcile-r2 lows were also handled. L1 to L2 and L4 to L7 are resolved in AD-64, AD-66, AD-68, AD-50, AD-53 and AD-51. L3 (a 45 s write timeout) was rejected with a reason in memlog line 87: Next cuts the browser leg at 30 s whatever the module's timeout is.

## 2. New issues introduced by the amendments

### N1 (medium): AD-52 Membership rebuilds the Registry from events that carry no values

- **Spine.** AD-52 Membership: "`match()` … applied to the Registry as it stood at `to`: the rev 0 seed plus the `registry-add`, `registry-edit` and `registry-retire` events before `to`".
- **Code.**
  - `noteRegistry` (`tools/ci/lib/lock.mjs:218-240`) writes an allowlist: `resource`, `lock`, `changed` (the changed key *names* only), `rev`, `reason`, `actor`, `why`. Its comment says "Anything else passed in … is dropped, never written".
  - `derive` (`tools/registry/store.mjs:139-155`) builds every event from `changedKeys`, as key names only. A Pool-list change is one `edit` of `registry` with `changed: ['pools.<name>']`.
- **Effect.**
  - No event says what an added Resource's `kind` or `host` is, what `dedicated_qa` changed to, or what a Pool list became.
  - So the Registry at `to` cannot be rebuilt as written. One builder widens the `registry-*` event body, which changes an AD-39 allowlist and the contract. Another falls back to `registry.json` with `created_at` and `retired_at`.
  - The two report different `members` and `c`.
- **Replace the bullet's first sentence with:** "**Membership.** The members of a Pool as of the window's `to` are `match()` (AD-33, the one matcher) applied to the current `registry.json` records that were registered and not retired at `to` (`created_at` ≤ `to`, and `retired_at` null or after `to`), with their current attributes and the current Pool list, never the current `/pools`. A `registry-*` event names only the keys that changed, never their values (`noteRegistry`), so earlier attribute values are not rebuilt, and the method notes say membership uses current attributes."

### N2 (medium): AD-57's `claimant` comes from an input `signals()` does not take

- **Spine.**
  - AD-57 says `signals(views, readings, registry, pending, stale, policy)` is pure.
  - In the same AD: "`claimant` is the Claimant object `{kind, holder, repo, run}` from the waiter's `request` event". The inherited AD-6 row also says "Signals read `queueView`/`statusView` output".
- **Code.**
  - The status waiter row (`tools/device/claims.mjs:1751-1754`) carries `lease_id, holder, why, since, stale, kind (lease|job|hub-job), repo, run, job, eta`, but no `claimant_kind`.
  - The ticket does carry it (`lock.mjs:656-678` `buildTicket`, `:1306`, `:1687`).
  - No event is an input of `signals()`.
- **Effect.**
  - A builder cannot fill `claimant.kind` (`agent` or `person`) as specified.
  - One builder reads request events inside the status render, which adds a log read to the `/status` path. Another adds the field to the waiter row, which is a contract-visible field the Conventions do not list. A third sends `kind: 'lease'`.
  - The Mac's pushed rows have the same gap.
- **Replace the `starving` shape line with:** "`starving: [{host, resource, pool, lock, lease_id, request, claimant, since, starving_at}]`, where `claimant` is the Claimant object `{kind, holder, repo, run}` built from the waiter's row in its host's view by `eventOf`'s rule: a Lease's `claimant_kind`, which the `statusView` waiter row gains as an additive field from its ticket, else `hub-job` or `deploy` from the row's `kind`. It is never a string, and a row from an older pin with no `claimant_kind` gives `kind: null`."
- **Companion edits.** Add "`claimant_kind` on waiter rows" to the Conventions "New fields" row. Add the Seed line `tools/device/claims.mjs  # + claimant_kind on statusView waiter rows (AD-57)`.

### N3 (medium): `capacity.mjs` "reads only the trace records" but must return fields the record does not hold

- **Spine.**
  - AD-51 Input: "`estimate` reads only the trace records `capacity-fold.mjs` builds (AD-52) and never an event".
  - AD-52: "`capacity.mjs` reads only these records". The record is `{host, key, class, member, arrival_ms, deadline_ms, start_ms, end_ms, outcome, hold_ms}`.
  - AD-55 "One predicate": "`capacity.mjs` imports [`isStarving`, `pendingOpen`]".
  - AD-55 asks the answer for:
    - `starved` entries `{host, resource, pool, lock, lease_id, request, claimant, since, starving_at, ended_at}`;
    - `pending` entries `{host, event_id, at, lock, resource, repo, run, job, holds, holds_more, closed_at}`;
    - `sample.excluded.{smoke, match, …}` counts, for requests that never become records;
    - `ios-contention-revisit`, which needs each timeout's `reason`.
- **Effect.**
  - None of those fields is in a trace record.
  - One builder widens the record, which reopens adversary H6's pinned seam. Another builds the lists in the fold. A third reads events inside `capacity.mjs`, against AD-51.
  - The shapes then disagree, or the purity rule breaks.
- **Replace AD-55's "One predicate" bullet with:** "**One predicate.** `signals.mjs` exports `isStarving` and `pendingOpen`. `capacity-fold.mjs` imports them and, from the events it reads, builds each target's `starved` and `pending` entries, the `sample.excluded` counts and the `ios-lane-contention` timeout times beside the trace records. `capacity.mjs` takes those as arguments and never restates either predicate. `hub-job` waiters are never in `starved`."
- **Companion edits.**
  - AD-51 Input: "`estimate` reads only what `capacity-fold.mjs` builds (AD-52, AD-55): the trace records plus the window's `starved` and `pending` entries, excluded counts and contention timeout times. It never reads an event."
  - In the Invariants diagram, replace `cap --> sig` with `cfold --> sig`.

### N4 (medium): a Pool's `measured.utilisation` comes from the replay, against AD-53

- **Spine.**
  - AD-53: "**Measured figures** are always reported from the logged outcomes: … utilisation …".
  - AD-55: "a Pool's `utilisation` is the mean over its members of busy time over window time, from the replay's held spans and fixed blocks".
- **Effect.**
  - The replay's held spans depend on the scenario, which is unnamed: imputed holds at p25, p50 or p75, and abandoners who wait or leave. They also move flexible requests to the earliest-free member.
  - So the "measured" Pool utilisation is a modelled number, and which one is undefined. Two builders serve different figures in the panel row FR-27 shows beside the replay range.
- **Replace the sentence with:** "a Pool's `utilisation` is the mean over its members of logged busy time over window time: the trace records' `start_ms` to `end_ms` spans plus the fixed blocks, never a replayed span (AD-53: measured figures come from logged outcomes);"

## 3. Low findings (do not fail the gate)

- **L1. Emulator slot force-release carries no `resource`.**
  - AD-64 says "Every Hold write carries `resource` … except the Reservation cancel", and the Inherited AD-48 row says the same. But the AD-64 row "Force-release an emulator slot" sends `why` only. `checkForceReleaseBody` makes `resource` optional, and `NAMED` names the slot from its path.
  - Fix: "Every Hold write carries `resource`, the board row's Resource id, except the Reservation cancel, which names its lock, and the emulator slot force-release, whose path names its slot."
- **L2. The Layer table misses an import.** The pure-functions row says "nothing; data comes in as arguments (`capacity.mjs` imports `percentile` from `eta.mjs`)", which leaves out the AD-55 import of `isStarving` and `pendingOpen`. The diagram also draws `cap --> policy` and `sig --> policy`, but policy is an argument.
  - Fix, if N3's fix is taken: "nothing; data and policy come in as arguments (`capacity.mjs` imports `percentile` from `eta.mjs`)". Also drop the two `--> policy` arrows from the pure nodes.
- **L3. The Seed misses `tools/registry/reachability.mjs`.** That file holds `stamp`, `serve` and `receive` (`:160`, `:191`, `:200`), which AD-59 says carry `since`. The `push.mjs` Seed line attributes them to `push.mjs`.
  - Fix: add `tools/registry/reachability.mjs  # + since through stamp, serve and receive (AD-59)`, and change the `push.mjs` comment to `# + laneReadings from the cache (AD-59)`.
- **L4. The Conventions Tests row keeps the dropped test.** "a fake clock for the AD-65 bound" survives, although memlog line 88 drops the fake-clock test and AD-65 specifies the loopback dispatcher test.
  - Fix: "Holocene: `node --import tsx --test`, with injected `fetchImpl` and `baseUrl` in every test, the AD-65 timeout-table test against a silent upstream on an ephemeral loopback port, and the new test files added to the API's explicit test list."
- **L5. AD-58 `fit()` holds step leaves `holds_more` wrong.** It drops trailing entries and then `holds` without saying what happens to `holds_more`.
  - Fix: "drop every `why` inside `holds`, then trailing entries, adding each to `holds_more`, then `holds` and `holds_more` together".
- **L6. The Host Agent's `gated()` would run the `hold()` wrapper.** `gated()` (`tools/host-agent/routes.mjs:127-138`) calls `route.handler`. That becomes `hubHold` once the Hub API's route table wraps the Reservation route in `hold()`; `forwarding()` already uses `route.local ?? route.handler`.
  - Fix (Seed comment for `tools/host-agent/routes.mjs`): "`gated` calls `route.local ?? route.handler`, so the Reservation route stays gated and a forwarded call naming its own lock acts there".
- **L7. AD-57 Binds still says "Hub API snapshot"**, after F5 moved the computation into the status render.
  - Fix: "**Binds:** the Hub API status-document render (`routes.mjs`), `tools/registry/signals.mjs`, `/status`, `/stream`, the page, `hub-device status`, FR-20, FR-28, AD-41".
- **L8. AD-52 classes a Resource target's demand two ways.** It says "For a single-Resource target all demand is pinned" and also "A Resource target counts every arrival whose outcome was on its lock, pinned and flexible". That leaves `sample.flexible` and `pinned_share` for a Resource target ambiguous.
  - Fix: "A Resource target counts every arrival whose outcome was on its lock, Pool requests included, and classes them all as pinned, so its `sample.flexible` is 0."
- **L9. The Inherited AD-9 row is now incomplete.** It says "v1c services read the log and never write it", but AD-59 now has the Host Agent append `reachability` events.
  - Fix: "Only `lock.mjs` appends; the v1c folds and the probe read the log and never write it, and the Host Agent's new `reachability` events go through `noteReachability` (AD-59)."

## 4. Code claims verified (held)

- **Hub, `lock.mjs`:**
  - `ACTOR_VIA` at `lock.mjs:192` includes `control-surface`.
  - `holdsOf(owner, blockers)` is at `lock.mjs:488`. `queuedLock`'s `timedOut` writes `timeout` with `blocked_by` (`:1525-1529`).
  - `noteRefused` is at `lock.mjs:2122` and carries `delivery` `{repo, run, version}` (`checkDelivery`).
  - `acquireLease` writes `request` only `if (!tryOnly)` (`:1694`).
- **Hub, other modules:**
  - `events.mjs` has `EVENT_MAX_BYTES = 4096`, and `fit()` truncates only top-level `why` and `reason`. `readEventsFrom` is exported.
  - `percentile` is exported from `eta.mjs`. `openReader` and `coverPeers` are in `tools/hub-api/history.mjs`. `match()` is in `tools/registry/match.mjs`, and `hostPool` in `emulator.mjs`.
  - `createReadings` is in `readings.mjs` and refreshes only phones today. `isLane` and `laneReachability` are in `claims.mjs`, and `laneReadings` in `push.mjs`.
  - `forwardHold` adds a carried `resource` (`forward.mjs:217`). The Reservation entry in `NAMED` is `forward: false`. The Hub API's Reservation route is not wrapped in `hold()` today. `RESERVATION_FORCE_RELEASE_BODY_KEYS` is `why, holder, actor, name`.
  - Catch-up items carry `app.repo`, `block.run.id` and `block.version`, so a per-build `delivered` with `checkDelivery` can be built.
  - A peer mark change pokes the change feed (contract line 720).
- **Hub, policy and tests:**
  - `policy.json` has `queue.eta_low_data_min_holds: 20`, `api.hub_api_port: 8794` and six apps (the "six strict app dry runs").
  - `contract.test.mjs` has `CALLS_CELL` and `CALLS_MODULES` (`:767-774`) and the reserved-route test (`:833`).
- **Holocene:**
  - `candybar.ts:163` has `type Fetch = typeof fetch`. `withPings` is at `:885`. `registerCandybarRoutes` takes `{fetchImpl, baseUrl, pingMs}`. The `isRecord` and `stamp` helpers exist.
  - `schedule-stream.ts` has `SILENCE_MS` 45 s.
  - `apps/web/app/hub/` holds `hub-shell.tsx` and `hub.css`. The nav test has an href list. EXPERIENCE.md line 16 has "System contains Candybar, …".

## Counts

Unresolved high or medium: 0. New high: 0. New medium: 4 (N1 to N4). Lows: 9.
