# Review: rubric walk of the v1c spine

Date: 2026-11-28. Target: `ARCHITECTURE-SPINE.md` (draft, feature altitude, build-substrate). Method: the 9-item good-spine checklist, each item
checked against the spine, the memlog, the contract (`docs/hub-api-contract.md`) and the live code. Read-only on everything except this file.
Jarad's decisions (module id and env name, person Leases out of ETA history, S24 first in `phone`, the AD-66 own-Lease map) are not reopened.
Mermaid CLI is not installed here, so diagram validity is a manual syntax review.

## Verdict

Not yet passing, by one high finding. The spine is strong: every AD has Binds, Prevents and Rule, there are no placeholders, the Stack matches the memlog,
and eight of eight code spot-checks held. The one high finding is a rule that cannot be built as written: AD-58 pins the `timeout` event's new `holds`
field to "exactly `holdsOf(owner, blockers)`", which has no size limit, while the Event Log writes at most 4 KiB per line and cannot shorten a nested
field, so the event is dropped and the FR-20 pending never opens. Seven mediums are ambiguities that would make two builders ship different numbers or
shapes. Nothing needs a redesign.

## Rubric

| # | Item | Result | Evidence |
| --- | --- | --- | --- |
| 1 | Fixes every divergence point for hub and Holocene epics | Partially met | Shapes the builders must agree on are named but not defined: `starving[].claimant`, `/capacity` `starved[]`, `pending[]`, `series[].starved`, `method.*` types, `measured.utilisation` for a Pool (F7). Pool membership as of `to` is a second matcher (F8). The module and CLI memo key (F6). |
| 2 | Every AD Rule is enforceable and prevents what its Prevents line names | Mostly met | Exceptions: AD-58 `holds` cannot be written within 4 KiB (F1); AD-63's shared helper cannot serve Candybar's 60 s keepalive and `{error}` shape (F3); AD-52's arrival definition misses no-wait takes (F4); AD-57 names a "snapshot" the hub does not have (F5); AD-56's memo does not hit for a ms-precision `from` (F6). |
| 3 | Nothing under Deferred lets two units diverge | Met | Deferred holds chores (Node pin, Next bump, Traefik). Only wording nit (F12). |
| 4 | Stack verified-current against the memlog | Met | The Stack rows match memlog entries (lines 50, 76) and the reality review's re-checks. The Reality review's stale items (Traefik EOL, Next target, Node 26 LTS dates) are reflected. |
| 5 | Ratifies the brownfield code (8+ spot checks) | Met, two gaps | See "Spot checks". Gaps: F1 (`holds` size) and F2 (Reservation forward body). |
| 6 | Covers FR-19, FR-20, FR-24..FR-28, NFR-3..NFR-8, SM-3, SM-5 | Met | Capability map (spine line 463) maps each. Shape gaps in F7 touch FR-19, FR-20, FR-27. |
| 7 | No v1c AD weakens AD-1..AD-49 | Mostly met | AD-22, 26, 35, 36, 37, 41, 44, 48, 49 are respected (iOS contention stays red, no timers, loopback only, lock-only Leases, no queued page waits, no flag-by-time frames, reads never block, Reservation not forwarded as force-release, no new protocol owner). Two stress points: F1 weakens AD-9 exactly-once logging when the line is skipped; F8 reads membership from `created_at`, bypassing AD-33's single matcher. |
| 8 | Operational envelope decided | Mostly met | Deployment (two trains, AD-67), infra (Stack, Seed), ops/observability (AD-68), security (AD-66, edge in AD-63) are decided. Gaps: where the probe runs from (F9), rollback of the trains (F11), no promtool test for the rule (F13). |
| 9 | Form: no placeholders, valid mermaid, Binds/Prevents/Rule on AD-50..AD-68 | Met | All 19 ADs have the three fields (headings at lines 135..352). No TBD or placeholders found; Open Questions is empty (line 501). Both flowcharts parse by inspection (subgraph ids with labels, dotted labelled edges, pipe labels). |

## Spot checks (item 5)

1. `events.mjs:14` `EVENT_MAX_BYTES = 4096`; `fit()` (lines 50-68) truncates only top-level `why`/`reason`, else returns null and the write is skipped. Held, and it drives F1.
2. `lock.mjs:192` `ACTOR_VIA` includes `control-surface`. Held (AD-66, AD-64 rely on it).
3. `lock.mjs:488-506` `holdsOf` returns `{role, kind, holder, lease_id, why, since, until, place}`, each blocker's `why` unbounded. Held, drives F1.
4. `lock.mjs:1482-1529` `queuedLock` tags request, acquire and leave with `delivery` and writes the `timeout` leave with `blocked_by` and `.holds`. Held.
5. `lock.mjs:1694` an `acquireLease` writes `request` only `if (!tryOnly)`. Drives F4. The spine's "no-wait try writes no event" (AD-52 last bullet) is correct for a busy try; a successful no-wait take writes only `acquire`.
6. `forward.mjs:97-105` NAMED: Reservation entry `names: input => wordNamed(input.name), forward: false`; `GET /leases/{id}` names nothing. Held (AD-48 and AD-65).
7. `forward.mjs:214-226` `forwardHold` sets `body.resource = carried(...)`, boot default 360 000 ms (line 223). Held, drives F2.
8. `claims.mjs:1579` `RESERVATION_FORCE_RELEASE_BODY_KEYS = ['why','holder','actor','name']`, other keys refused `bad-body`. Drives F2.
9. `remotes.mjs:94-112` `stale` derived per call; `checkReading` (31-39) tolerates extra keys, so `since` is additive. Held.
10. `changes.mjs` re-read after 250 ms debounce, `stale` derived per render; `utilisation.mjs`/`history.mjs` `openReader` 256 KiB chunks and `coverPeers` (history.mjs:192). Held (AD-56, AD-58).
11. `contract.test.mjs` Hub-only exclusion list (line 497), `CALLS_CELL`/`CALLS_MODULES` (767-774), reserved `/capacity` test (833-842). Held (AD-55).
12. Holocene `candybar.ts` relay (1362-1406: 502 `{error}`, 10 s connect, Last-Event-ID regex), `STREAM_PING_MS` 15 s (878), `schedule-stream.ts` `SILENCE_MS` 45 s. Held, drives F3.

## Findings

### F1 (high) AD-58 `holds`: an unbounded field in a 4 KiB event

Where: AD-58 "`holds`" bullet (spine line ~238). Evidence: `tools/ci/lib/events.mjs:14,15,50-68` (`EVENT_MAX_BYTES = 4096`, `TRUNCATABLE = ['why','reason']`,
`fit()` returns null when the line still does not fit, and the write is skipped); `tools/ci/lib/lock.mjs:488-506` (`holdsOf` copies each blocker's `why`,
unbounded) and `1525-1529` (`timedOut` writes `leave('timeout', {reason, blocked_by})`). The precedent for a capped list is the `refused` event (lock.mjs:2067).

Failure scenario: a delivery times out behind several Holds whose `why` strings are long (a person Lease `why`, a deploy claimant's run line). The `timeout` event with
`holds` exceeds 4096 bytes; `fit()` can shorten only the top-level `why`/`reason`, so it returns null and the line is never written. The `delivery-pending`
timeout is the only thing that opens the FR-20 pending (AD-58 "Pending opens at a `timeout` event"), so the pending never opens, and AD-9's exactly-once rule
for the Hold's terminal event is broken. Today's event has only `blocked_by` (a short string), so the new field is what introduces the failure.

Fix, replace the `holds` bullet with: "**`holds`.** Every `timeout` event `queuedLock` writes gains the additive field `holds`: `holdsOf(owner, blockers)` cut to the first 5
entries, each entry's `why` cut to 200 characters, plus `holds_more` (the count left out, omitted when 0). `fit()` in `events.mjs` is extended to drop `holds` entries
from the end (then `holds` itself) before it ever skips a line, and a test writes a `timeout` with 20 blockers of 2 KiB `why` and asserts the line is written under
4096 bytes with `holds_more` set. The `HUB_LOCK_TIMEOUT` error's `.holds` and the receipt's `contention.blocked_by` stay uncut. The page names the blocking Holds from
the event alone; an event from an older pin with no `holds` shows its `blocked_by` string."

### F2 (medium) AD-64/AD-67 Reservation forward versus the Reservation body check

Where: AD-64 Reservation row, AD-67 hub train ("the Reservation forward"). Evidence: `forward.mjs:214-226` (`forwardHold` adds `body.resource`),
`claims.mjs:1579` (the Reservation force-release body accepts only `why, holder, actor, name`; any other key is `bad-body`), `forward.mjs:97-105` (the Reservation
entry is `forward: false`), contract line 722 ("Reservation force-release not forwarded").

Failure scenario: a builder implements the new Reservation forward by reusing `forwardHold`; the carried `resource` makes the Mac Host Agent's body check refuse every
forwarded Reservation call with `bad-body`. A second builder widens the check and changes the public refusal set. The two ship different contracts.

Fix, add to AD-64's Reservation row: "The Reservation forward sends the body as received (`why`, `holder`, `actor`, `name`) and no carried `resource`: the Host Agent
gates by `name` through the Registry it already holds. `RESERVATION_FORCE_RELEASE_BODY_KEYS` and the public refusal set do not change. The forward test asserts
the forwarded body has exactly those keys."

### F3 (medium) AD-63 one helper versus Candybar's wire

Where: AD-63 "One helper" and "Liveness" bullets. Evidence: Candybar's own stream emits `: keepalive` once per minute tick
(`~/code/33GOD/candybar/src/candybar/api/stream.py` lines 141, 305, 501), Holocene's Candybar relay answers `{error}` on failure (`candybar.ts:1362-1406`), and
AD-63 gives the helper a 45 s `bodyTimeout` ("three keepalives") and a 502 `MDH_HUB_DOWN`.

Failure scenario: the helper is shared "and both modules use it". With a 45 s `bodyTimeout`, a quiet Candybar stream (60 s keepalive) is ended every 45 s and the Schedule tab
reconnects forever; with `MDH_HUB_DOWN`, Candybar's page, which reads `{error}`, shows a blank failure. The builder either breaks Candybar or forks the helper.

Fix, append to AD-63 "One helper": "The helper takes per-module options: `bodyTimeoutMs` (the hub module 45 s; Candybar at least 180 s, three of its 60 s keepalives), `pingFromKeepalive`
(the hub module true; Candybar false, it keeps `withPings` as today) and `renderError(reason)` (the hub module answers `{code: 'MDH_HUB_DOWN', ...}`, Candybar keeps `{error}`).
The extraction's first acceptance test replays Candybar's current stream tests unchanged against the helper."

### F4 (medium) AD-52 arrival defined by an event no-wait takes do not write

Where: AD-52 first bullet. Evidence: `lock.mjs:1694` (`acquireLease` writes `request` only when `!tryOnly`); the hub's own log has 30 acquire-only takes; AD-36 says every page
and API Lease is lock-only and no-wait.

Failure scenario: "its arrival time is the `request` event's `ts`" has no referent for a no-wait take. One builder drops those takes (undercounting exactly the page and API
Leases AD-52 says are demand), another reads the `acquire`. SM-3's numbers differ.

Fix, add to AD-52's first bullet: "A Hold with an `acquire` and no earlier `request` for its id or `lease_id` (a no-wait take, which writes only `acquire`) is an arrival at the
`acquire`'s `ts` with wait 0 and patience 0; it counts as demand and as served."

### F5 (medium) AD-57 computes signals on a snapshot the hub does not have

Where: AD-57 Rule, "whenever the snapshot is rebuilt". Evidence: `tools/hub-api/snapshot.mjs` holds host observations gathered off-thread; the `/status` document is built per request
(`remotes.mjs:94-112` derives `stale` at render time), and the change feed re-renders the document as of `at` (`contract` line 294).

Failure scenario: a builder hangs `signals()` on the observation snapshot, so `signals` is cached and lags the `stale.<host>` it is computed with and the frame's `at`; another
computes it in the render. A `ready` and a `status` frame then disagree.

Fix, replace "whenever the snapshot is rebuilt" with: "in the status document render (the function that derives `stale`), at the same `at`, so every `status`, `ready` and `reset` frame
and every `/status` answer carries a `signals` consistent with its `stale` and its instant; it is never cached across renders".

### F6 (medium) AD-56 memo key never hits for a ms-precision `from`

Where: AD-55 ("`to` defaults to the receipt time floored to the minute, `from` to `to` minus the window") and AD-56 memo bullet. Evidence: the module and `hub-device capacity` compute
`from` themselves (`window=1|7|14|30` and the CLI's flags) with ms precision, so `(target, from, to, positions)` differs on every call even though the defaults are floored.

Fix, add to AD-55: "A supplied `from` or `to` is floored to the minute before anything is read, and the answer's `window` shows the floored values", and to AD-56: "the memo key uses
the floored `from` and `to`."

### F7 (medium) Served shapes named, not defined

Where: AD-57 (`starving[].claimant`), AD-55 (`starved[]`, `pending[]`, `series[].starved`, `method.*`, `measured.utilisation` for a Pool). Evidence: the waiter rows in `/status`
(`claims.mjs` status waiter rows) carry `kind: lease|job|hub-job`, with no claimant kind; the contract has no `utilisation` for a Pool.

Failure scenario: the hub contract story and the page story are built by different units. Each invents `claimant` (string? the Claimant object?), whether `series[].starved` is a count or a
boolean, and how a Pool's `utilisation` is averaged. The seam tests then pass on each side and fail together.

Fix, add to AD-55: "`starved[]` is the AD-57 `starving` entry shape plus `ended_at`; `pending[]` is the AD-57 `pending` entry; `series[].starved` is a count of starving entries that began in the
bucket; `method.name` is the string `btr`, `warmup_h`, `traces` and `scenarios` are integers, `notes` is an array of strings; `measured.utilisation` for a Pool is the mean over its
members of busy time over window time, from the same fixed-block spans the replay uses." Add to AD-57: "`claimant` is the Claimant object `{kind, holder, repo, run}` from the
waiter's request event, never a string."

### F8 (medium) AD-52 membership as of `to` is a second matcher, and seeded Resources postdate the log

Where: AD-52 membership bullet. Evidence: the registry's seeded `created_at` is 2026-11-25T17:38:25.902Z (`registry.json`), but the event log starts 2026-11-24 and 1414 of its 3669 lines (38 %)
precede the seed. AD-33 says one matcher, `match()`, decides Pool membership.

Failure scenario: a window before 2026-11-25 reports `c = 0` members for the phone Pool (every seeded Resource "not yet registered"), so FR-19 returns nothing for the first week, and a
builder who "fixes" it adds a membership predicate beside `match()`.

Fix, replace the bullet with: "Pool membership as of `to` is `match()` (AD-33) applied to the Resources registered and not retired as of `to`. A Resource whose `created_at` is the registry's
seed time counts as registered from the start of the log. `GET /capacity?to=<a Resource's created_at>` still reproduces the estimate shown before it was added (SM-5) for Resources added after the seed."

### F9 (low) AD-68 does not say where the probe runs from

Where: AD-68 "The manifest". Evidence: `.candybars/mobile-deploy-hub-ios-catchup.candybar.toml` runs argv node/24 plus a repo-relative `kick.mjs`; a hub release installs a `current` tree
via `hosts:install`.

Fix, add: "`argv` names `tools/probe/health-probe.mjs` in the installed release (`hosts:install`'s `current` tree on big-chungus), never a working checkout, so a probe change ships only with
a hub release."

### F10 (low) The 200 ms claim is per target

Where: AD-51 / AD-56 timing. An unfiltered `/capacity` answers every Pool and Resource, so one call can run many targets.
Fix: "The 200 ms budget is per target; an unfiltered answer yields between targets (AD-56) and is bounded by the target count, not by the budget."

### F11 (low) Rollback is stated for no train

Where: AD-67. Evidence: the memlog's release facts (rollback target is the release tag's `Roll back:` line; Epic 9 needs `launchctl bootout` first).
Fix, add to AD-67: "**Rollback.** Hub train: the release tag's `Roll back:` line, with the probe's Candybar manifest disabled first (`candybar` API) and the Prometheus rule left in place
(it alerts on a silent probe, which is the right answer). Holocene train: revert the push to main, which redeploys. The page degrades on an older hub (AD-62), so neither rollback needs the other."

### F12 (low) Deferred wording "now"

Where: Deferred, Next bump. "Now" is undated. Fix: "raise `next` to at least 15.0.8 before the page's ship story, and re-run AD-63's `proxyTimeout` and `no-transform` checks on whatever lands".

### F13 (low) No promtool test for the new rule

Where: AD-68 Alerts. Evidence: `33GOD/monitoring/prometheus/tests` holds promtool tests for existing rules; Prometheus `rule_files` is an explicit list.
Fix, add: "`rules/mobile-deploy-hub.yml` ships with a promtool test in `monitoring/prometheus/tests` covering hub-down 10 minutes and a stale probe timestamp."

### F14 (low) Polish, one line each

- AD-52: the smoke exclusion says "matching `smoke-`"; the live ids are `res-smoke-*` (holder `hosts:smoke`). Write "an id containing `smoke-`".
- AD-52: a Pool request's `since` is an in-memory tag in `lock.mjs` (poolRequest lines 1201-1212), not an event field; the `request` event's `ts` is the arrival unless the new `since` reading is carried. Say which.
- AD-65: "that route never forwards (AD-48)" should cite the contract line 718 ("`GET /leases/{id}` ... name nothing and run here").
- AD-60: state the range check per key (integer or number, min, max) in one table, or refuse with the existing `bad-policy` code.
- AD-57: `hub-device status --json` gains a `signals` key; say so, so the CLI and page share one shape.
- AD-50/AD-55: when the Hub API is down, `hub-device capacity` exits with the existing `HUB_UNREACHABLE` code, not an empty answer.
- AD-66: the module reads `X-Forwarded-User` through Next's rewrite; the accepted boundary is the Traefik path (not HOLOC-70's signed hop). One clause so no builder copies the signed hop.

## What I did not find

No placeholder, no TODO, no second lock, queue or device store, no hub timer, no non-loopback bind, no Python, no new copy of an owner's building block, and no v1c AD that contradicts
AD-22, 26, 35, 36, 37, 41, 44, 48 or 49. The reality and reconcile-inputs findings (page-minted id, undici Agent, 400k property test, `resource` on writes, iOS not pending, `since` run rule,
pending fold in `changes.mjs`, Mac stale handling, `/pools`, refusals, `Calls` cell, exclusion list) are resolved in this spine and are not repeated here.
