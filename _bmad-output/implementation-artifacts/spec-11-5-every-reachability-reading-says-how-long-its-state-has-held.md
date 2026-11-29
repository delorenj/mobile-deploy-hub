---
title: 'Every Reachability reading says how long its state has held'
type: 'feature'
created: '2026-11-28'
status: 'done'
baseline_revision: 'af4015866726b72215490b01d3e08ab3b6d32743'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** A Reachability reading says what state a Resource is in and how old the reading is, but not how long the state has held. A Hub API restart forgets it, and the Mac's lane readings are probed fresh on every push and never logged. So Story 11.6's away and retire signals have no clock that survives a restart (AD-59, AD-35, AD-49, NFR-8).

**Approach:** Every reading gains the additive `since`. It is the `ts` of the first `reachability` event of the current unbroken run of the same `to` state in the host's own Event Log. A pure fold in `reachability.mjs` computes it. `createReadings` primes the fold from the own log at start, keeps it current from its own writes, and gains an `own(records, hostKey)` seam. The Host Agent keeps a readings cache over its lanes, so the Mac's log holds its `reachability` events and pushes carry `since`.

## Boundaries & Constraints

**Always:**
- The run rule (pure `foldSince(runs, event)` and `sinceOf(runs, id, state)` in `tools/registry/reachability.mjs`). It folds only `event === 'reachability'` lines with a string `resource`, a Reachability `to` and a parseable `ts`. Per Resource it keeps `{state, since, gap}`:
  - `to: unknown` sets `gap` to its `ts` when `gap` is null and leaves `state`/`since` alone.
  - A `to` equal to `state` clears `gap` and keeps `since`. `from` is never read, so a post-start `from: null` reading of the same state continues the run.
  - Any other `to` starts a new run (`state = to`, `since = ts`, `gap = null`).
  - `sinceOf` gives `gap` for state `unknown`, `since` when the state equals the run's `state`, else null. An id with no event gives null.
- `stamp(state, {…, since})` takes an optional `since`: null by default, else a time stored as ISO. `serve` and `receive` carry `since` (`?? null`). `receive` turns a value that is not ISO text into null. `NO_READING` gains `since: null`. `present` and `MISSING` stay unchanged, so `/status` rows keep their fields.
- `createReadings`:
  - New seam `own(records, hostKey)`. The default is `records.filter(r => r.kind === 'phone' && r.host === hostKey)`. `read()` uses it to choose which records are own, and `refresh` passes the own records to `probe`. The default probe calls `phoneReadings(phonesOf(records), …)` itself.
  - New method `prime()`, memoized and never rejecting. It reads the own event dir through `history.mjs` `openReader` (256 KiB chunks, yields) from the oldest month up to the end position fixed when it starts. Events this cache writes while priming are buffered and folded after it, in order. A failure is one `HUB_API_REACHABILITY_FAILED <why>` line and leaves the fold with what it read.
  - New method `ready()`, the prime's promise (resolved when never primed).
  - Each successful own write folds its event, with `ts` the instant passed as the note's clock (`now: () => at`).
  - An own record's served `since` is `sinceOf(id, reading.state)`, null while priming. A pushed (`remote`) reading keeps the `since` it arrived with.
- New `observe(entries, {at})` on the cache: `{id, state}` entries stored as `source: 'probe'` readings, with one event per change. Live ids are skipped. It is the request path's route into the cache.
- Host Agent (`startHostAgent`):
  - It creates the cache with `own` = this host's lanes (`isLane` and `isLocal`) and `probe` = `laneReachability(pushCtx)` mapped to every own lane id. It puts the cache on `pushCtx.readings` and calls `readings.prime()` in `afterBind`.
  - The request-path `onState` observer first calls `readings.observe` for the own lanes, then keeps its existing carried-state poke.
  - `laneReadings(ctx)` with `ctx.readings`: `await ready()`, `read(lanes)`, `await settled()`, `read(lanes)` again, then map to `{resource, ...served}`. Without `ctx.readings` it keeps today's direct probe, with `since: null`.
- Hub API: `startHubApi` calls `readings.prime()` in `afterBind` and never waits for it. `remotes.mjs` `checkReading` accepts a `since` that is absent, null or ISO text.
- `docs/hub-api-contract.md`: a dated 2026-11-28 Story 11.5 note, the `resources[].reachability.since` field bullet, and `since` in the push `readings` shape. `contract` stays 1.
- Node 24 ESM with `node:` builtins only. Tests are hermetic: temp `HUB_EVENT_DIR`, an injected clock, and `hermetic()` in each new test file.

**Never:**
- Never add `signals`, `signals.mjs`, `away` or any flagging (Story 11.6). Never change `present`, `/status` row shapes, `contract`, `contract-freeze.json` or the error codes.
- Never add a timer, a poll, or any read of a replica. A pushed reading never writes a `reachability` event on the Hub API.
- Never change `tools/ci/commands/*.mjs` or `lock.mjs`'s `noteReachability`. Never touch `sprint-status.yaml` or cut a release.

## I/O & Edge-Case Matrix

| Scenario | Own log (`to` per event, in order) | Reading | Expected `since` |
|----------|-------------------------------|---------|------------------|
| Fresh run | `absent@t1` | absent | t1 |
| Restart mid-run | `absent@t1`, then after restart `absent@t2` (`from: null`) | absent | t1 |
| track-lost gap, same state | `reachable@t1`, `unknown@t2` (track-lost), `reachable@t3` | reachable | t1 |
| Gap, other state | `reachable@t1`, `unknown@t2`, `offline@t3` | offline | t3 |
| Current unknown | `reachable@t1`, `unknown@t2`, `unknown@t3` | unknown | t2 |
| No event yet | none (or the write failed) | reachable | null |
| While priming | log holds events, prime not finished | any own | null |
| Primed then written | prime read `absent@t1`; cache writes `reachable@t4` | reachable | t4 |
| Pushed reading | Mac's log `absent@t1`; the Hub API receives it, restarts, receives the next push | absent | t1 on both Hub API caches |
| Old agent push | reading with no `since` | any | accepted; null |

</intent-contract>

## Code Map

- `tools/registry/reachability.mjs:149-203` -- `stamp`, `present`, `NO_READING`, `isReading`, `serve`, `receive`. Add `since` and the pure `foldSince`/`sinceOf`. The deploy path never imports this dir.
- `tools/hub-api/readings.mjs:41-142` -- `createReadings`:
  - `noteChange` (`:55-59`) is the one own write. Fold there on `true`.
  - `refresh` (`:61-76`) currently calls `ask(phonesOf(own))`.
  - `read` (`:78-99`) has an inline own check at `:90`.
  - `track`, `trackLost` and `remote` also live here. Add `own`, `prime`, `ready` and `observe`.
- `tools/hub-api/history.mjs:53-125` -- `openReader({host, root, env, accept, hostId, log, chunkBytes})`, with `peek`/`take` and the entry's `{month, offset, event}`. `tools/hub-api/pending.mjs:96-118` is the prime-with-`until` template to copy.
- `tools/ci/lib/events.mjs` -- `eventDir(env)` and `eventsEnd({env, month})`. Use them for the end position at prime start. Events are appended with `ts = new Date(now()).toISOString()` (`:100-104`).
- `tools/ci/lib/lock.mjs:258-277` -- `noteReachability` (read only).
- `tools/hub-api/server.mjs:226-229,197-212` -- the Hub API probe and `createReadings`. `afterBind` is where `readings.prime()` goes.
- `tools/hub-api/routes.mjs:134-160` -- `readingsFor` and `listResources`. The `source: host` overlay goes through `serve` and gets `since: null` (read only). `:344-375` `agentPush` calls `ctx.readings.remote`.
- `tools/hub-api/remotes.mjs:31-39` -- `checkReading`. It accepts `since`.
- `tools/host-agent/push.mjs:86-98` -- `laneReadings`. It serves from `ctx.readings`.
- `tools/host-agent/server.mjs:36-74` -- `startHostAgent`. It builds the cache, `pushCtx.readings`, the `onState` observe and the `afterBind` prime. `watch.mjs:43-58` `observeDevicectl` stays unchanged.
- `tools/device/claims.mjs:183,234,257` -- `isLocal`, `isLane`, `laneReachability`. `:210` `phonesOf`.
- Tests to extend or adjust:
  - `tools/registry/reachability.test.mjs`: serve and receive deep-equals.
  - `tools/hub-api/reachability-discovery.test.mjs:62,171-346`: the probe fake. `:201,346` assert phone fields, which become record fields (`name`, `identity.serial`).
  - `tools/host-agent/push.test.mjs`: laneReadings, and the Hub round-trip at `:425`.
  - `tools/hub-api/agent-push.test.mjs`, `track.test.mjs`, `unreachable.test.mjs`: deep-equals that gain `since`.
  - `tools/hub-api/contract.test.mjs`: documented fields.
- `docs/hub-api-contract.md:3-9` (dated notes), `:96-104` (`ResourceList` reachability bullets and prose) and `:629` (push readings).

## Tasks & Acceptance

**Execution:**
- `tools/registry/reachability.mjs` -- add `since` to `stamp`/`serve`/`receive`/`NO_READING`. Add `foldSince` and `sinceOf` with a header comment that cites AD-59.
- `tools/hub-api/readings.mjs` -- add the `own` seam, records to the probe (the default probe does `phonesOf`), the since fold (prime, buffer, fold on write) and `observe`. Serve own `since` from the fold and pushed `since` as received. Update the header comment.
- `tools/hub-api/server.mjs` -- call `readings.prime()` in `afterBind`.
- `tools/hub-api/remotes.mjs` -- `checkReading` accepts an optional `since`.
- `tools/host-agent/push.mjs` -- `laneReadings` serves from `ctx.readings` when present. Update the comment.
- `tools/host-agent/server.mjs` -- create the lane readings cache, wire `pushCtx.readings`, observe on `onState`, and prime in `afterBind`. Update the header comment.
- `tools/registry/reachability.test.mjs`, `tools/hub-api/readings-since.test.mjs` (new), `tools/host-agent/push.test.mjs` -- add a row for each matrix scenario:
  - the pure fold;
  - prime over a temp log, including chunked and multi-month reads;
  - writes during priming are buffered;
  - a second cache over the same log (restart);
  - observe;
  - the Host Agent's cache writes `reachability` events to the Mac's own log;
  - a pushed reading keeps its `since` across a Hub API restart.
  Adjust the existing deep-equals and the two probe-argument assertions.
- `docs/hub-api-contract.md`, `README.md` -- the dated note, the field bullet and the push shape. In `README.md:362`, add `since` to the `GET /resources` reading fields list, with one clause on what it means.

**Acceptance Criteria:**
- Given a Hub API whose own log holds an `absent` run that began before a restart, when the restarted service has primed and `GET /resources` is read, then that Resource's `reachability.since` is the first event's `ts`, not the restart time.
- Given the Mac's Host Agent, when a lane's Reachability changes (by its probe or on the request path), then the Mac's own Event Log gets one `reachability` event, and the next push's `readings` carry `since` from that log.
- Given a pushed reading with `since`, when the Hub API receives it, restarts, and receives the next push, then `GET /resources` serves the same `since` both times. A push without `since` is still accepted.
- Given the contract doc, when `node --test tools/hub-api/contract.test.mjs` runs, then it passes, `contract` is still 1, and the doc has the dated 2026-11-28 Story 11.5 note.

## Spec Change Log

## Review Triage Log

### 2026-11-28 — Review pass
- verdicts: 26 findings — high 0, medium 5, low 12, false 9, maybe-false 0
- findings:
  - `[low]` `[reject]` Blind: a Host Agent push now serves the cached lane reading. It is up to 60 s old, so an iPad change no request saw can reach the Hub up to 60 s late. Rejected: the Design Notes chose this, the age the push serves is honest, and the same push's `status` view still probes devicectl directly. A request-path change feeds the cache through `observe` before its poke. Keeping fresh pushes would change the specified `laneReadings` sequence.
  - `[low]` `[reject]` Blind: a prime that fails partway keeps a partial fold. Rejected: the intent-contract specifies "leaves the fold with what it read". It happens only on a filesystem error the reader cannot skip, such as a directory or unreadable file in the own event dir, because `HUB_EVENT_*` codes skip a month and do not throw. The failure is logged.
  - `[medium]` `[patch]` Blind: probe events could be written with a `ts` earlier than lines already in the log, because the `ts` was pinned to the instant the reading was taken. Patched: `noteChange` takes `written = now()` at the write, passes `now: () => written` and folds with that `ts`. `checked_at` stays the reading's instant.
  - `[low]` `[reject]` Blind: the prime reads the whole own log on every start. Rejected: the Design Notes chose this, because a run can be arbitrarily old. It is chunked with yields, like Story 10.3's utilisation fold, and bounding it would change the semantics.
  - `[low]` `[reject]` Blind: `since` is null while priming, and `/health` reports no prime status. Rejected: the intent-contract specifies null while priming, and null is never flagged. A status field would be new surface.
  - `[low]` `[patch]` Blind: `isIsoTime` accepts offset forms, and `receive` passed the text through unnormalised. Patched: `receive` returns a valid `since` as canonical `toISOString()`, with an assertion for `+05:00`.
  - `[low]` `[patch]` Blind: the contract note described the gap rule only for `track-lost`. Patched: it now says any run of `to: unknown` events, whatever their reason.
  - `[false]` `[reject]` Blind: docs under-describe the Mac's new log lines and say they reach `GET /stream`. Refuted: the contract note says the Mac's log now holds its lanes' events. The change feed watches only the own event dir, so replica lines are never `event` frames. The pending fold reads the own log only and ignores `reachability`.
  - `[false]` `[reject]` Blind: `since` is listed only for `resources[]`, and no route test checks it. Refuted: `reachability-discovery.test.mjs` asserts `since` through `GET /resources`, and the new wiring test does too. `/status` rows are `present` forms, which the AC does not name and the spec leaves unchanged on purpose.
  - `[false]` `[reject]` Blind: the `probe` seam changed type, and an injected probe fails silently. Refuted: a throwing probe is logged by `failed` as `HUB_API_REACHABILITY_FAILED`. The header comment documents `probe(records)`, and every in-repo injector was updated.
  - `[low]` `[reject]` Blind: the agent's `onState` observer swallows errors, and the host id is resolved twice. Rejected: only `keyOf()` can throw, on a host with no key, and every push then fails visibly with `HUB_AGENT_PUSH_FAILED`. The injected host id is a test seam, and production uses `machineId()` in both places.
  - `[low]` `[reject]` Blind: some tests are timing-based or miss cases. Rejected: the yield count is deterministic, because each chunk awaits `setImmediate`. The Hub-restart wiring part is covered by the verification-gap patch below.
  - `[low]` `[reject]` Edge: grouped with the first Blind row (pushes served from the cache). The claim holds, but the served age is honest and this is the Design Notes' chosen trade-off. Rejected for the same reason.
  - `[low]` `[patch]` Edge: an own row with no stored reading (after `trackLost`) was served `since: null`, although the log holds the gap's start. Patched: `read` sets `since` for every own row. A new test covers `trackLost` and a restart.
  - `[medium]` `[patch]` Edge: a slow probe that finished after `observe` stored a newer reading overwrote it and wrote a bogus event. Patched: `refresh` skips a record whose stored `received_at` is later than the probe's `at`, with a new hermetic test.
  - `[medium]` `[patch]` Edge: grouped with the Blind out-of-order `ts` row, which shares its root cause. The same patch applies (`ts` is the write instant).
  - `[low]` `[reject]` Edge: a pushed `since` is not clamped against clock skew. Rejected: the architecture sets `since` from the owning host's own log, and both hosts are NTP-synced. A clamp would be a new branch for a skew nobody meets in everyday use.
  - `[false]` `[reject]` Edge: the `source: host` offline overlay serves `since: null`. Refuted as a defect: the spec chose this, a host-derived reading is never away (AD-62), and the host's unreachability carries its own `since` in `stale.<host>.unreachable`.
  - `[low]` `[reject]` Edge: a prime failure leaves the fold partial, with no retry. Grouped with the Blind partial-fold row and rejected for the same reason.
  - `[medium]` `[patch]` Verification gap: nothing tests the `readings.prime()` calls in either server's `afterBind`. Patched with two tests:
    - `agent-push.test.mjs` seeds an old `absent` for `s26`, starts `startHubApi`, and checks that `GET /resources` serves the seeded `ts`.
    - `push.test.mjs` seeds an old `ios-lane` event and checks that `pushes[0].readings` carries it.
    Each test was mutation-checked: it fails when its `prime()` call is removed.
  - `[false]` `[reject]` Intent: the Host Agent does not call `noteReachability` itself. Refuted: `createReadings`' default `note` is `noteReachability`, and the test reads the Mac's log.
  - `[false]` `[reject]` Intent: an own reading's `since` is set after `serve`, not through `stamp`. Refuted as a defect: `stamp`, `serve` and `receive` all carry `since` as the AC requires. Own rows take theirs from the fold, as the spec says.
  - `[medium]` `[patch]` Intent: no HTTP-level Hub API restart test. Grouped with the verification-gap row, and the same `agent-push.test.mjs` test was added.
  - `[false]` `[reject]` Intent: `since` is briefly null while priming. Refuted as a defect: the spec intends it, and null is never flagged.
  - `[false]` `[reject]` Intent: the `track-lost` gap is not tested on the Mac. Refuted: the Mac has no track socket, so it never writes `track-lost`. The rule is tested on the fold and the cache.
  - `[false]` `[reject]` Intent: `observe()` is unrequested surface. Refuted: the spec's Always list requires it, to keep request-path observations in the cache.

## Design Notes

- **Why fold from own writes rather than the change feed.** On each host the readings cache is the only writer of Resource `reachability` events (`peers.mjs` writes `host-reachability`, which is skipped). So after the prime, folding each successful own write keeps the fold exact without another log reader. The prime's end position is fixed when it starts, and writes made during the prime are buffered, so no event is folded twice.
- **Why the whole own log.** A run can be arbitrarily old: a retire suggestion needs 14 days of `absent`. One chunked read at start is the cost. Story 10.3's utilisation fold already reads all months the same way.
- **Host Agent pushes stay current.** Before this story, each push probed devicectl. Now a push serves the cache, which refreshes when its reading is stale and is awaited (`settled`). A request-path observation feeds the cache through `observe` before the poke, so a fresh cached reading never hides a change the agent has seen.
- Example: `foldSince` over `reachable@t1, unknown@t2(track-lost), reachable@t3(from:null)` → `{state:'reachable', since:t1, gap:null}`.

## Verification

**Commands:**
- `node --test tools/registry/reachability.test.mjs tools/hub-api/readings-since.test.mjs tools/hub-api/reachability-discovery.test.mjs tools/hub-api/track.test.mjs tools/hub-api/agent-push.test.mjs tools/hub-api/unreachable.test.mjs tools/host-agent/push.test.mjs tools/host-agent/server.test.mjs tools/hub-api/contract.test.mjs tools/clock.test.mjs` -- expected: all pass
- `heavy mise run check` -- expected: actionlint is clean and the full suite is green

## Auto Run Result

**Status: done.** No acceptance criterion needs a human outside the repo. The release ships in Story 11.10.

**Summary.**
- Every Reachability reading (`stamp`, `serve`, `receive`, `NO_READING`) carries the additive `since`. It is the `ts` of the first `reachability` event of the current unbroken run of its state in the owning host's own Event Log.
- The pure `foldSince`/`sinceOf` (`tools/registry/reachability.mjs`) state the run rule:
  - `from` is never read, so a post-start `from: null` reading continues the run.
  - Any `to: unknown` is a gap that keeps the run.
  - A different state starts a new run.
  - An `unknown` reading reads the gap's start.
  - A state with no event reads null.
- `createReadings` gained:
  - an `own(records, hostKey)` seam (default: the host's phones), with records passed to `probe`;
  - a memoized `prime()` over the whole own log (chunked `openReader`, end position fixed at start, writes during the prime buffered);
  - `ready()`;
  - folding of each successful own write;
  - `observe()` for request-path readings.
  An own reading's `since` comes from the fold and is null while priming. A pushed reading keeps the `since` it arrived with.
- Both services prime in `afterBind`.
- The Mac's Host Agent:
  - keeps a lane readings cache (`isLane`/`isLocal` lanes, `laneReachability` probe), so the Mac's own log now holds its lanes' `reachability` events (AD-35);
  - feeds request-path observations into it;
  - serves pushes from it, so pushed readings carry `since` (AD-49).

**Files changed.**
- `tools/registry/reachability.mjs`: `since` on `stamp`/`serve`/`receive`/`NO_READING` (with `receive` normalising to canonical ISO), plus `isIsoTime`, `foldSince` and `sinceOf`.
- `tools/hub-api/readings.mjs`:
  - the `own` seam, `prime`/`ready`, the run fold and `observe`;
  - the write-instant `ts`;
  - the refresh skips a reading stored after the probe began;
  - `since` on every own row.
- `tools/hub-api/server.mjs`: the probe takes records (maps `phonesOf` itself), and `readings.prime()` runs in `afterBind`.
- `tools/hub-api/remotes.mjs`: a push reading's `since` may be absent, null or ISO text.
- `tools/host-agent/server.mjs`: the lane readings cache, `pushCtx.readings`, observe on `onState`, and the prime in `afterBind`.
- `tools/host-agent/push.mjs`: `laneReadings` serves from `ctx.readings` when present, and keeps the direct probe otherwise (`since: null`).
- `tools/hub-api/readings-since.test.mjs` (new): the matrix rows, the prime (multi-month, chunked, yields, failure), buffering, restart, observe, the `own` seam, pushed `since` across a restart, the stale-probe race, and `trackLost` `since`.
- `tools/registry/reachability.test.mjs`: the fold rule, filtering, `since` through `stamp`/`serve`/`receive`, and normalisation.
- `tools/host-agent/push.test.mjs`: the Mac's own log events, `since` in pushes, the prime wiring on a seeded Mac log, and the end-to-end `since` on the Hub.
- `tools/hub-api/agent-push.test.mjs`: the Hub API prime wiring (a seeded log, `GET /resources` `since`).
- `tools/hub-api/reachability-discovery.test.mjs`, `tools/host-agent/server.test.mjs`: expectations adjusted for `since` and the probe arguments now being records, and the replica size now counts the lane's event.
- `docs/hub-api-contract.md`: the dated 2026-11-28 Story 11.5 note, the `resources[].reachability.since` bullet, and `since` in the push `readings` shape.
- `README.md`: `since` in the `GET /resources` reading fields.

**Review findings.** There were 26 findings across 4 layers; each row and its reason is in the Review Triage Log.
- 6 patched entries: medium 3, low 3.
  - Medium: the event `ts` is the write instant; the refresh never overwrites a newer observed reading; server-level prime wiring tests for both services (mutation-checked).
  - Low: `receive` normalises `since`; the contract wording on `unknown` gaps; `since` on own rows with no stored reading.
- 0 deferred.
- Rejected:
  - pushes served from the cache (honest age, the Design Notes' trade-off);
  - a partial fold after a prime failure (specified, and needs an unskippable fs error);
  - the whole-log prime (by design);
  - null while priming (specified);
  - the observer swallowing errors (the push path reports a missing host key);
  - test timing (deterministic);
  - pushed-`since` clock skew (NTP, by architecture);
  - plus the 9 false findings.

**Follow-up review: false.** Three medium entries were patched (counts: high 0, medium 3, low 3), but no unverified risk remains to name:
- the write-instant `ts` is covered by the existing and new suites;
- the refresh guard has its own race test;
- both wiring tests were mutation-checked against removing `readings.prime()`.

**Verification.**
- The targeted suites pass: `node --test` over reachability, readings-since, reachability-discovery, track, agent-push, unreachable, host-agent push and server, contract and clock (183/183).
- `heavy mise run check` exited 0: actionlint is clean, and the full suite passed 2122/2122.

**Residual risks.**
- The Mac's own log now carries `ios-lane` `reachability` probe events. They replicate to the Hub. `/utilisation` (Story 10.3) will therefore start the iPad's time at its first reading and count time past a probe reading's 60 s max age as `unknown`, the same as a probed Linux phone.
- A Host Agent push serves a cached lane reading up to 60 s old, with its honest age.
- A prime that hits an unskippable filesystem error keeps a partial fold until restart. It is logged as `HUB_API_REACHABILITY_FAILED`.
