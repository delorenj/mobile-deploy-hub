---
title: 'The catch-up writes delivered, and the pending fold keeps the ledger'
type: 'feature'
created: '2026-11-28'
status: 'done'
baseline_revision: '97558d982437eae293dd4b922645ff1d491152c8'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred:
  - summary: >-
      The live fold keeps an opener past pending_lookback_days, while a restart drops it, so a pending older than the lookback disappears at a restart without any closer.
    evidence: |-
      prime() folds only events with ts >= now - pending_lookback_days, while advance() never expires an entry. The lookback bounds the first snapshot by design (spec Boundaries). Story 11.7 should state this where it serves the list, or add an aged-out marker.
    location: >-
      tools/hub-api/pending.mjs:96-118
    severity: low
  - summary: >-
      If follow() throws in the feed's start(), the fold primes to the end of the log, and lines before a later tail ??= follow() in reread() are never folded.
    evidence: |-
      changes.mjs start() passes until: null when tail is null, and reread() creates the tail at the then-current end. The event frames already have the same gap; it predates this story.
    location: >-
      tools/hub-api/changes.mjs:155-168
    severity: low
  - summary: >-
      A corrupt month (HUB_API_HISTORY_SKIPPED in the prime, HUB_EVENT_FOLLOW_SKIPPED in the tail) drops lines from the fold without marking it partial.
    evidence: |-
      Both paths log the skip through log.err and jump to the month's end. The fold still reports primed() true. A corrupt-month replay test would show whether an opener or closer is lost. Revisit with Story 11.6's signals.
    location: >-
      tools/hub-api/pending.mjs:99-109
    severity: low
  - summary: >-
      An iPad confirmed result (by: manual on mac-ios) has no dedicated catch-up test.
    evidence: |-
      settle() shares one branch for installed/confirmed on both platforms. The Android confirmed row and the iPad installed row cover it, so the remaining risk is a platform-specific regression in that branch.
    location: >-
      tools/catchup/catchup.test.mjs
    severity: low
---

<intent-contract>

## Intent

**Problem:** When an Android deploy times out behind a busy S26 it writes a `delivery-pending` `timeout` event, but nothing in the Event Log ever says that delivery was later installed. The catch-up installs every pending build of a platform under one `acquire` that names only one delivery. So no reader can tell from events alone which pending deliveries are still owed, and "pending" can silently mean "forgotten" (AD-58, FR-20, FR-30, AD-22).

**Approach:** `lock.mjs` gains `noteDelivered` beside `noteRefused`. The catch-up writes one additive `delivered` event per build it records as installed. A new `tools/hub-api/pending.mjs` fold keeps the open pending deliveries in memory. It opens an entry at a `delivery-pending` timeout and closes it only at a matching `delivered`, a same-repo `refused` or a same-repo deploy `acquire`. The change feed's re-read advances the fold over the same new own-log lines it sends as `event` frames, before it renders. The fold primes once after start from `signals.pending_lookback_days` of the own log, read in 256 KiB chunks with yields.

## Boundaries & Constraints

**Always:**
- `noteDelivered(name, {delivery, by}, {env, now, hostId, host})` mirrors `noteRefused`. It runs `checkDelivery(delivery)`, and a `null` delivery is a `TypeError` (a delivered event always names its build). `by` is `'catch-up'` or `'manual'`; any other value is a `TypeError`. The Claimant is the caller as a `hub-job` (`jobIdentity`), and the body is `eventOf('delivered', name, …, {delivery, by})`. The write goes through `note()`, so only a Queued name writes. It returns true or false and never throws on a failed write. `lock.mjs` stays the only `appendEvent` caller besides `events.mjs`.
- The catch-up (`settle`, live mode only) writes `delivered` for every result of kind `installed` or `confirmed` on the S26 (`adb`) and the iPad (`mac-ios`). Those are the two kinds `factsOf` maps to `status: installed`, with `by` set to `catch-up` or `manual`. `delivery` is `{repo: result.repo, run: String(block.run.id), version: block.version}`. The event is written after the marker log line and before `ctx.record`, because the device runs the build whatever the recording does. A `false` return, a thrown error or a bad delivery logs one `HUB_CATCHUP_EVENT_FAILED <where>: the delivered event was not written (<why>); the install stands` line and never changes the result. Watch mode writes nothing.
- Pending entry identity is `(lock, claimant.repo, String(claimant.run))` from the `timeout` event, the same keys `deliveryPendingEvent` matches on. An entry opens only when `event === 'timeout'`, `reason === 'delivery-pending'`, the `lock` is a string, `claimant.repo` is a string and `claimant.run` is a digit string. While a key is open, a second opener with the same key keeps the first entry.
- Close rules, judged in log order, for every open entry on the event's `lock`:
  - `delivered` whose `delivery.repo` equals the entry's repo and whose `delivery.run` (digits, compared as BigInt) is at least the entry's run;
  - `refused` whose `delivery.repo` equals the entry's repo;
  - `acquire` whose `claimant.kind === 'deploy'` and whose `claimant.repo` equals the entry's repo.
  
  Nothing else closes an entry: no `hub-job` acquire, no time and no `latest.json` read.
- Entry shape (AD-57; Story 11.7 serves it): `{host, event_id, at, lock, resource, repo, run, job, holds, holds_more, blocked_by}`.
  - `host` is the Hub API's host key, or `null` when it cannot be read.
  - `event_id` is the opener's id (`<host_id>/<month>/<offset>`) and `at` is its `ts`.
  - `resource` is the event's (or `null`), and `job` is `claimant.job` (or `null`).
  - `holds` is the event's array, or `null` when the event has none. `holds_more` is the event's positive integer, else 0. `blocked_by` is the event's string, or `null`.
  
  `list()` returns copies sorted by `at`, then `event_id`.
- Priming reads the own event dir through `history.mjs` `openReader` (256 KiB chunks, `setImmediate` between them) from the month of `now − pending_lookback_days`. It folds only events whose `ts` is at or after that instant, and it stops at the tail's start position (`{month, offset}`), which the feed passes in. Entries handed to `advance()` before priming ends are buffered and folded after it, in order. A prime failure logs one `HUB_API_PENDING_FAILED <why>` line, leaves the fold empty and primed, and never stops the feed.
- `createChangeFeed` gains an optional `fold` seam (`{prime({until}), advance(entries)}`). `start()` creates the tail, then awaits `fold.prime({until: tail.position()})` before it primes the baseline. `reread()` calls `fold.advance(entries)` after it reads the tail and before it renders, and a throw there goes to `fail()`. `followEvents` gains `position()` → `{month, offset}`. Without a `fold` seam the feed behaves exactly as today.
- Use Node 24 ESM with only `node:` builtins. Tests are hermetic: temp `HUB_EVENT_DIR`/`HUB_LOCK_DIR`, an injected clock, and `hermetic()` in each new test file.

**Never:**
- `pending.mjs` never calls `coverPeers`, `/agent/sync`, `forward` or any transport. It starts no timer (no `setTimeout`/`setInterval`), writes no file and reads no `latest.json`. It reads the own log only, never a replica.
- Never add `signals`, `signals.mjs`, `isStarving`, `pendingOpen`, the `/status.signals` key or any route change (Stories 11.6 and 11.7). Never wire a fold into the Host Agent.
- Never change `tools/ci/commands/*.mjs`, the ticket format, `withLock`'s options or the `timeout` event body (AD-25). The only change under `tools/catchup` is the `delivered` write in `settle`.
- Never add a hub error code, raise `contract` or edit `contract-freeze.json`. Never touch `sprint-status.yaml` or cut a release.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected |
|----------|---------------|----------|
| Open | an `adb` `timeout` with `delivery-pending` by `o/app#100`, with `holds` | one entry `{lock:'adb', repo:'o/app', run:'100', holds:[…], holds_more:0, …}` |
| Close: delivered, same run | then `delivered` on `adb` with `delivery {repo:'o/app', run:'100'}` | the entry is gone |
| Close: delivered, newer run | `delivered` with run `'101'` | gone |
| Not closed: older run, other repo, other lock | `delivered` with run `'99'`; repo `o/other`; a `delivered` on `mac-ios` | still open |
| Close: refused | `refused` on `adb` with `delivery.repo 'o/app'` (any run) | gone |
| Close: deploy acquire | `acquire` on `adb` with `claimant {kind:'deploy', repo:'o/app'}` | gone |
| hub-job acquire | `acquire` on `adb` with `claimant.kind 'hub-job'`, then `release`, with no delivered | still open |
| iOS contention | a `timeout` with `reason: ios-lane-contention` on `mac-ios` | no entry |
| Other timeouts | a `deadline` or `catchup-idle` timeout | no entry |
| Older pin | a `delivery-pending` timeout with no `holds` | entry with `holds: null`, `holds_more: 0`, `blocked_by` the event's string |
| Restart | the log holds 3 openers and 1 closer; a new fold primes | the same 2 entries as the first fold |
| Lookback | an opener 31 days before `now` (lookback 30) | no entry |
| Prime vs tail | an event appended after `start()` | folded once, through `advance`, never by the prime |
| Catch-up installs | S26 pass installs a pending build | one `delivered` on `adb`: `claimant.kind hub-job`, `delivery {repo, run, version}`, `by:'catch-up'` |
| Catch-up confirms | the S26 already runs the bytes | one `delivered` with `by:'manual'` |
| Catch-up write fails | event dir unwritable (a file at its path) | install recorded as before, one `HUB_CATCHUP_EVENT_FAILED` line, no error counted |
| Watch mode / ahead / failure | not live; `ahead`; `failure` | no `delivered` |

</intent-contract>

## Code Map

- `tools/ci/lib/lock.mjs:2145-2164` -- `noteRefused`. This is the template for `noteDelivered`: `checkDelivery`, `jobIdentity({kind:'hub-job'})`, `note(name, eventOf(...))`. Put `noteDelivered` right after it. `:2134-2143` `deliveryPendingEvent` shows the opener keys. `:160-175` `eventOf` builds the `claimant`. `:187-189` `note` (the Queued gate). `:335-346` `checkDelivery`.
- `tools/ci/lib/lock.mjs:1551-1557` -- the `queuedLock` timeout writer (with `holds`, `blocked_by`). Read only.
- `tools/catchup/catchup.mjs:328-362` -- `settle`. Add the `delivered` write after the marker log line (`:345`) and before `ctx.record` (`:348`), for kinds `installed`/`confirmed`. `:300` `lockOf` maps a platform to its lock. `:306-309` builds the delivery the same way. `:44` is the import.
- `tools/ci/lib/events.mjs:270-307` -- `followEvents`. Add `position()` returning `{month, offset}`.
- `tools/hub-api/history.mjs:53-125` -- `openReader` (chunks of `HISTORY_CHUNK_BYTES` = 256 KiB, `turn()` = `setImmediate`, `peek`/`take`, `head.month`/`head.offset`/`head.id`). Reuse it for the prime with `root: eventDir(env)` and `fromMonth`.
- `tools/hub-api/utilisation.mjs:26-47` -- the existing fold-over-`openReader` pattern to mirror.
- `tools/hub-api/changes.mjs:101-168` -- `createChangeFeed`. Add the `fold` seam: in `start()` (`:146-158`), await the prime before the baseline; in `reread()` (`:119-139`), call `fold.advance(entries)` before the render.
- `tools/hub-api/server.mjs:228-266` -- create the fold (`createPending({env, policy: resolved, now, hostId, host: () => keyOf({env}) guarded, log: log.err})`), put it on `ctx.pending` (Story 11.7 reads it), and pass `fold: pending` to `createChangeFeed`.
- `tools/ci/lib/policy.mjs:321-325` -- `signals.pending_lookback_days`, already strict (Story 11.1).
- `tools/ci/event-vocabulary.test.mjs:49-65` -- the conformance test. Extend it: `noteDelivered` is exported, and the `appendEvent` scan stays `['tools/ci/lib/events.mjs','tools/ci/lib/lock.mjs']`.
- `tools/catchup/catchup.test.mjs:153-200,314-372,1453-1500` -- `linuxHost` (event dir under `XDG_STATE_HOME`), the INSTALLED/CONFIRMED tests and the `refusedOf`/`deployPends` helpers to copy for the delivered tests. `macHost` at `:758` is for the iPad case.
- `tools/hub-api/changes.test.mjs:1-110` -- `scratchDir`, `put`, `flush`, the fake timers and the `createChangeFeed` setup to copy for the feed+fold tests.
- `docs/hub-api-contract.md:3-9` (dated notes) and `### History` (`:312-346`) -- add the 2026-11-28 Story 11.4 note and a History prose paragraph for the `delivered` event. Write it as prose, not a `- \`field\`` bullet.
- `README.md:100` -- the refused paragraph. Add one sentence on `delivered`.

## Tasks & Acceptance

**Execution:**
- `tools/ci/lib/lock.mjs` -- add the exported `noteDelivered` and `DELIVERED_BY = Object.freeze(['catch-up','manual'])` after `noteRefused`, with a comment that cites AD-58.
- `tools/catchup/catchup.mjs` -- import `noteDelivered`. In `settle`, live mode, for `installed`/`confirmed`: build the delivery and call `noteDelivered(lockOf[platform], {delivery, by}, {env: ctx.env})` inside a try block. On `false` or a throw, log `HUB_CATCHUP_EVENT_FAILED`. Update the header comment.
- `tools/ci/lib/events.mjs` -- add `position()` to `followEvents`.
- `tools/hub-api/pending.mjs` (new) -- write the header comment (AD-58, no `coverPeers`, no timer). Pure exports: `opensPending(event)`, `closesPending(entry, event)`, `foldPending(open, {id, event}, {host})` (mutates a `Map`). Plus `createPending({env, policy, now, hostId, host, log, chunkBytes})` → `{prime({until}), advance(entries), list(), primed()}`.
- `tools/hub-api/changes.mjs` -- add the optional `fold` seam as specified, and update the header comment.
- `tools/hub-api/server.mjs` -- create the fold, add it to `ctx.pending` and the feed, and add a comment line.
- `tools/hub-api/pending.test.mjs` (new) -- one test per pending row of the matrix. This includes the restart (two folds over one log), the lookback cut, a chunked prime (`chunkBytes` = `EVENT_MAX_BYTES` over many lines) that proves it yields, the prime/tail boundary through `createChangeFeed` with the fold, and a source scan that the file names no `coverPeers`, `agent/sync`, `setTimeout` or `setInterval`.
- `tools/catchup/catchup.test.mjs` -- add tests for the catch-up rows: installed, confirmed, a failed write, watch, ahead, failure, and one iPad installed on `mac-ios`.
- `tools/ci/event-vocabulary.test.mjs` -- add a `noteDelivered` export assertion, a body shape test, and `TypeError` cases (null delivery, bad `by`).
- `docs/hub-api-contract.md`, `README.md` -- the dated note and History paragraph for `delivered` (shape, when the catch-up writes it, `contract` stays 1, old readers ignore it) and the close rules. Add one README sentence.

**Acceptance Criteria:**
- Given `lock.mjs`, when the conformance test runs, then `noteDelivered` is exported beside `noteRefused`, and only `events.mjs` and `lock.mjs` name `appendEvent`.
- Given a live catch-up pass that installs or confirms pending builds, when it settles them, then the own Event Log has one `delivered` event per build on the platform's lock, each with the build's `delivery.repo`, `delivery.run` and `delivery.version`. A failed write never fails the install.
- Given an Event Log with pending openers and closers, when a fresh `createPending` primes and the feed then advances, then `list()` holds exactly the openers no rule has closed. A `hub-job` acquire alone, an older run and time never close one, and an `ios-lane-contention` timeout never opens one.
- Given the Hub API's change feed with the fold, when a new own-log line is appended, then the fold has folded it before the `status` render of that re-read, and the prime never folds a line the tail also returns.
- Given the contract doc, when `node --test tools/hub-api/contract.test.mjs` runs, then it passes, `contract` is still 1, and the doc carries the dated 2026-11-28 Story 11.4 note.

## Spec Change Log

## Review Triage Log

### 2026-11-28 — Review pass
- verdicts: 27 findings — high 0, medium 5, low 15, false 5, maybe-false 2
- findings:
  - `[low]` `[reject]` Blind: a same-repo deploy `acquire` closes the entry without comparing runs. Not worth fixing: AD-58 and the spec's Close rules name a same-repo deploy acquire as a closer. An `acquire` means that deploy holds the device and installs its own build, and a second timeout writes a new opener.
  - `[low]` `[reject]` Blind: `refused` closes the entry at any run. Not worth fixing: AD-58's `refused` rule names only the repo, and the I/O row "Close: refused … (any run)" pins it.
  - `[low]` `[defer]` Blind: the live fold keeps an opener past `pending_lookback_days`, while a restart drops it. The lookback bounds the first snapshot by design. Deferred to Story 11.7, which should state this where it serves the list.
  - `[low]` `[reject]` Blind: a failed `ctx.record` after the `delivered` write leads to a second `delivered` on the next pass. Not worth fixing: the spec puts the write before the record on purpose (the device runs the build regardless), and a duplicate closer does nothing to the fold.
  - `[low]` `[defer]` Blind: when `follow()` throws at start, the fold primes to the end of the log, and lines before a later `tail ??= follow()` are never folded. The `event` frames already have the same gap; it predates the fold. Deferred.
  - `[medium]` `[patch]` Blind: the chunked prime is not tested across month files or with `until` in another month. Added a `pending.test.mjs` row with openers in 2026-10 and 2026-11 and `until` at three positions: the end of the log, the start of November, and inside October.
  - `[medium]` `[patch]` Blind: no test checks the server wiring (`ctx.pending`, `fold: pending`). Added a `server.test.mjs` row: a probe route captures the real ctx, the fold primes an opener, and a `delivered` closes it after a poke. A mutation check confirmed it: the row fails with `fold: null`.
  - `[false]` `[reject]` Blind: an iPad `delivered` lands only in the Mac's log, but the fold reads only the own log. Refuted: only the Android lane writes `delivery-pending` (iOS writes `ios-lane-contention`, which never opens one), so no own-log `mac-ios` pending exists for it to close. Merging logs is Story 11.7.
  - `[low]` `[reject]` Blind: the prime drops an event whose `ts` does not parse. Not worth fixing: `appendEvent` always stamps `ts`, so only a hand-edited line can lack one.
  - `[false]` `[reject]` Blind: the `flush` change reshapes the timing of `changes.test.mjs`. Refuted: it is test-only and fixed a real flake under full-suite load. The full suite is green (2103/2103).
  - `[low]` `[defer]` Blind: no dedicated test for an iPad `confirmed` (`by: manual`). The Android `confirmed` row and the iPad `installed` row cover the shared branch. Deferred.
  - `[low]` `[reject]` Edge: a failed `ctx.record` leads to a second `delivered`. Grouped with the Blind finding above and rejected for the same reason.
  - `[low]` `[defer]` Edge: when `follow()` throws, the tail created later leaves a gap. Grouped with the Blind finding above and deferred.
  - `[low]` `[defer]` Edge: `openReader`'s `HUB_API_HISTORY_SKIPPED` drops the rest of a corrupt month without marking the fold partial. It is logged through `log.err`. Deferred to Story 11.6's signals.
  - `[maybe-false]` `[defer]` Edge: the lookback `ts` filter on closers makes an old pending vanish without closing. A closer after an in-window opener is itself in window, so only the opener half stands. Grouped with the lookback-divergence row and deferred. A log with a closer whose `ts` precedes its opener's would settle it.
  - `[low]` `[reject]` Edge: an older run's `refused` or `acquire` closes a newer pending. Grouped with the AD-58 close-rule rows and rejected.
  - `[low]` `[reject]` Edge: the pending deploy's own later acquire closes its entry. Grouped with the AD-58 close-rule rows and rejected: that acquire means the deploy got the device and installs the build.
  - `[low]` `[patch]` Edge: `list()`'s comparator is not total for a null `at`. Both keys now sort a null as `''`, and the new row "list() keeps a total order when an entry has no at" covers it.
  - `[maybe-false]` `[defer]` Edge: the tail's `HUB_EVENT_FOLLOW_SKIPPED` jumps past lines the fold never sees. This behaviour predates this story and is logged. Grouped with the openReader-skip row and deferred. A corrupt-month replay test would settle it.
  - `[medium]` `[patch]` Verification gap: the service wiring of the fold has no test. Grouped with the Blind server-wiring row; the same `server.test.mjs` row was added.
  - `[low]` `[defer]` Verification gap: the `delivered` write for an iPad confirmed build is untested. Grouped with the Blind iPad-confirmed row and deferred.
  - `[low]` `[defer]` Verification gap: a failing `follow()` with a fold leaves a gap. Grouped with the follow-gap row and deferred.
  - `[medium]` `[patch]` Verification gap: the month boundary of the prime/tail split is untested. Grouped with the Blind multi-month row; the same row was added.
  - `[false]` `[reject]` Intent: no status document or route reflects the fold (R2). Refuted as a defect: the spec's Never list defers serving to Stories 11.6/11.7, and the docs say "not served until Story 11.7".
  - `[medium]` `[patch]` Intent: the real `startHubApi` composition is not exercised. Grouped with the server-wiring rows and patched.
  - `[false]` `[reject]` Intent: writing `delivered` for `confirmed` and on `mac-ios` goes beyond "per build it installs". Refuted: the spec's Always rules and Design Notes chose this, so a confirmed delivery never stays pending while the device runs it.
  - `[false]` `[reject]` Intent: no test covers several pending builds in one pass. Refuted as a gap: `settle` runs once per result, so the per-build rows cover it.

Note: the verdict tally counts grouped rows at each member's own verdict. Patched entries by verdict: medium 2 (server wiring, month boundary), low 1 (comparator). A pre-review self-check also fixed the `keyOf` concatenation, which could collide. It now uses `JSON.stringify([lock, repo, run])`, with a regression row.

## Design Notes

- **Why `confirmed` writes `delivered` too.** AD-58 says "one per build it installs". A `confirmed` result means the S26 or iPad already runs the exact bytes, and `latest.json` records it as installed (`by: manual`). If no event followed, that delivery's pending would stay open forever while the device runs it, which is the "forgotten" state this story exists to prevent. `by` keeps the two cases apart. `repaired` (an iPad reinstall of a build already settled) has no pending to close, so it writes nothing.
- **Why `refused` also needs the same lock.** AD-58's `refused` rule names only the repo. A `refused` is always written on the device's own lock, and an `adb` pending is only superseded by a newer build on the S26. Requiring the same lock changes nothing for any event this hub writes today: on big-chungus only the S26 pass writes `refused`. It also keeps a future cross-device refusal from closing a pending "while nothing was installed".
- **Story 11.6's `pendingOpen`.** `opensPending` and `closesPending` are the one statement of the rule. Story 11.6's `signals.mjs` `pendingOpen` must import them (or move them and re-export them here). It must never restate them.
- Priming order: the tail exists before the prime starts, so the prime reads `[lookback, tail start)` and the tail reads `[tail start, …)`. No line is folded twice and none is skipped.

## Verification

**Commands:**
- `node --test tools/hub-api/pending.test.mjs tools/hub-api/changes.test.mjs tools/ci/event-vocabulary.test.mjs tools/catchup/catchup.test.mjs tools/hub-api/contract.test.mjs tools/clock.test.mjs` -- expected: all pass
- `mise run check` -- expected: actionlint is clean and the full suite is green

## Auto Run Result

**Status: done.** No acceptance criterion needs a human outside the repo. The release ships in Story 11.10.

**Summary.**
- The catch-up now writes one additive `delivered` event per build it installs (`by: catch-up`) or confirms (`by: manual`). It writes on the platform's lock (`adb` / `mac-ios`), through the new `lock.mjs` `noteDelivered`.
- A new in-memory pending fold (`tools/hub-api/pending.mjs`) implements AD-58:
  - An entry opens at a `delivery-pending` timeout.
  - It closes at a same-lock `delivered` whose run is at least the entry's, at a same-repo `refused`, or at a same-repo deploy `acquire`.
  - Nothing else closes an entry.
- The fold primes once from `signals.pending_lookback_days` of the own log (256 KiB chunks with yields) up to the change feed's tail position. The feed's re-read then advances it before each render. The Hub API puts it on `ctx.pending` for Story 11.7.

**Files changed.**
- `tools/ci/lib/lock.mjs`: adds `noteDelivered` and `DELIVERED_BY`.
- `tools/catchup/catchup.mjs`: the `delivered` write in `settle` (live, installed/confirmed). A failed write logs `HUB_CATCHUP_EVENT_FAILED` and leaves the install standing.
- `tools/ci/lib/events.mjs`: `followEvents().position()`.
- `tools/hub-api/pending.mjs` (new): `opensPending`, `closesPending`, `foldPending`, `createPending`.
- `tools/hub-api/changes.mjs`: the optional `fold` seam (prime before the baseline, advance before the render).
- `tools/hub-api/server.mjs`: creates the fold and wires it into `ctx.pending` and the feed.
- `tools/hub-api/pending.test.mjs` (new): the matrix rows, restart, lookback, chunked prime, multi-month boundary, comparator, key collision, feed seam and source scan.
- `tools/hub-api/server.test.mjs`: the `startHubApi` wiring row.
- `tools/catchup/catchup.test.mjs`: the delivered rows.
- `tools/ci/event-vocabulary.test.mjs`: the export, shape and TypeError rows.
- `tools/hub-api/changes.test.mjs`: a `flush` that no longer flakes under load.
- `docs/hub-api-contract.md`: the dated 2026-11-28 note and a History paragraph.
- `README.md`: one sentence on `delivered`.

**Review findings.** There were 27 findings across 4 layers. Every row and its reason is in the Review Triage Log.
- 3 patches:
  - the server wiring test (medium);
  - the multi-month prime/tail boundary test (medium);
  - the total `list()` comparator (low).
  - The pre-review `keyOf` collision fix is not counted in the 3.
- 4 deferred items, in the frontmatter `deferred`: the lookback divergence, the follow-failure gap, corrupt-month skips, and the iPad confirmed test.
- Rejected:
  - the AD-58 close rules (acquire and refused at any run);
  - the duplicate `delivered` after a failed record;
  - the iPad log location;
  - unparsable `ts`;
  - the `flush` change;
  - serving the fold (Story 11.7);
  - `confirmed`/iPad being out of scope;
  - several builds in one pass.

**Follow-up review: false.** Two medium entries were patched (counts: high 0, medium 2, low 1), but both are test additions that pass. The server-wiring row was mutation-checked: it fails when `fold: null` is set. The comparator change is covered by its own row. No unverified risk remains to name.

**Verification.**
- The targeted suites pass: `node --test` over pending, changes, event-vocabulary, catchup, contract, clock and server.
- `heavy mise run check` exited 0: actionlint is clean and the full suite passed 2103/2103.

**Residual risks.** These are the four deferred items. The fold is not yet served or consumed, so Story 11.7 is where its output first meets a reader.

