# Deferred Work

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-exactly-once-release-reclaim-tombstones.md`
  summary: `hub-device status` still reaps dead emulator leases, and since Story 1.2 that reap's `releaseLease` writes a `release` event, so status is not yet read-only for the Event Log.
  evidence: `hub-device.mjs` `main()` calls the emulator `reap()` before `status`; `reap()` calls `releaseLease` on `emulator-<n>` (Queued). Story 1.3 (MOBI-26) moves the reap to the emulator acquire paths; no release ships between 1.2 and 1.5.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-1-ticket-format-v1-machine-identity.md`
  summary: Owner liveness in `staleness` (`owner.holder_pid`, `owner.pid`) still takes any safe integer as a pid, so an `owner.json` with pid 0 or -1 reads as alive (`kill(0, 0)` succeeds). Tickets were fixed in the independent review; owners are untouched.
  evidence: Pre-existing before Story 2.1 (the old owner check was the same); an owner is written only by `lock.mjs` from `process.pid`/a real holder pid, so only a hand-edited or corrupt `owner.json` hits it. Fold into Story 2.2/2.3 owner parsing if it recurs.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-2-one-queue-view-and-tries.md`
  summary: A queued Lease's ticket (the emulator gate's included) still carries `pool: null, request: null`, and `queueView` entries therefore cannot yet tell a Pool request's waiters from a plain Lease's.
  evidence: Story 2.2 writes the Pool-level events and tags the slot try, but a gate ticket is a lock-level wait. Position and ETA (FR-15/16) are the first readers that need the ticket tag; add it there with the AD-3 keys that already exist.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-2-one-queue-view-and-tries.md`
  summary: A phone Pool request that probes an away phone writes one Pool-tagged `acquire` (plus its `release`) per probe and then its closing `timeout`; a phone request that fails after a take (`HUB_LEASE_CANCELLED`, an abort) writes a `cancel` after its tagged `acquire`. A consumer pairing `request` with one `acquire` or `timeout` per request id sees two endings for those requests.
  evidence: Story 2.2 tags the successful try's own lock-level `acquire` (so a hold is never counted twice) and `takeAnyPhone` settles on every error; `provision` settles only while no slot is taken. Pinned by the away sequence in `hub-device.test.mjs`. Fix when Holocene or ETA (FR-15/16) first reads Pool outcomes: either settle the phone request only when no probe was taken, or tag only the acquire of the probe that is kept.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-3-deploy-jobs-and-catchup-join-the-queue.md`
  summary: `CLAUDE.md` and `AGENTS.md` (Known pitfalls) still say deploy jobs' `withLock` does not join the FIFO lease queue; the line is true of the released hub until Story 2.8 ships this epic, then it must go.
  evidence: Story 2.3 makes `withLock` on a Queued name join the Queue on main, but nothing is released before 2.8 (AD-20), so rewriting the pitfall now would describe a hub nobody runs.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-3-deploy-jobs-and-catchup-join-the-queue.md`
  summary: The catch-up's idle branches in `catchup.mjs` (`:469`, `:591`) still read `error.message` with a regex; AD-5 says new code branches on `.code`. The `delivery` block (AD-15) is not written on the catch-up's ticket or events yet.
  evidence: Story 2.3 keeps the regexes on purpose (an AC: they must still match) and codes the timeout beside them. `withLock` already accepts the catch-up's `kind: 'hub-job'`; the `catchup_pending_wait` policy, `delivery {repo, run, version}` and the `refused` event belong to the Epic 3 catch-up work.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-3-deploy-jobs-and-catchup-join-the-queue.md`
  summary: A job's `request`, `acquire` and `timeout` events carry `lease_id: null` (as before); the ticket carries the job id `job:<repo>#<run>.<attempt>/<job>`, so an event reader cannot join a job's events to its ticket by id.
  evidence: Story 1.4's sequence tests pin `lease_id: null` for job events, and `eventOf` sets it only for Leases. Position and ETA (FR-15/16) are the first readers that join them; they can use repo, run, attempt and job from the claimant.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-3-deploy-jobs-and-catchup-join-the-queue.md`
  summary: A job or catch-up killed while it waits (a cancelled run, SIGKILL, SIGTERM) leaves a `request` event with no `timeout` or `cancel`: its ticket is pruned by the next acquirer with a forced `rmSync` and no event, and `withLock` has no signal handling. AD-9 lists `prune` among the unlink-decided events, but no epic story writes it.
  evidence: Independent review of Story 2.3 (killed a waiting `withLock` child: events read `request:a`, `request:b`, `acquire:b`). The Queue is not stranded (the dead pid is pruned); only the history has an open request. Story 2.4's deadline (the wait ends before GitHub kills the job) removes the common case; the `prune` event and its exactly-once unlink belong with the Event Log reader work (FR-15/16, FR-17).
  resolved_by: Story 6.1 (`spec-6-1-event-log-vocabulary-for-registry-reachability-and-prune.md`): an acquirer's prune of a dead ticket is now unlink-decided (`unlinkSync`; only the winner writes) and writes a `prune` event, capped at 20 per call with the rest folded into one (`count`, `reason: folded`); an unreadable Reservation set-aside writes one too.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-4-wait-deadlines-that-beat-githubs-timeout.md`
  summary: A job has one absolute wait deadline (`job_start + timeout - margin - allowance`), so `ios`'s second `mac-ios` take (the store IPA, `ios.mjs:390`) that starts after that time can only succeed at once: with a busy Mac it times out immediately, though the job still has its allowance left.
  evidence: AD-12 gives one allowance per job covering both takes, and Story 2.4's AC computes one deadline from it. Epic 3 (the second take's timeout leaves the iPad delivery `installed` and only the store step reports contention) is the first reader that needs a per-take deadline; if the first take is slow in practice, compute the second take's deadline as `job_start + timeout - margin` minus the remaining hold only.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-4-wait-deadlines-that-beat-githubs-timeout.md`
  summary: `deliver-android` and `deliver-ios` (timeout 45) wait on the internal `s3-<slug>` lock (`deliver.mjs:249`, 30 min) and have no `hold_allowance_min` entry, so their waits are not cut at a job deadline.
  evidence: The story names plan, android and ios only (AD-12), and an `s3-*` name is the bare path with no Queue (AD-4), so the deadline never applied there; a 30 min wait inside a 45 min job leaves 15 min, so it ends first. Add `deliver-*` to the queue block (and `HUB_JOB_TIMEOUT_MINUTES` to the workflow) only if a deliver wait ever lengthens.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-5-reservations-keep-a-runs-place.md`
  summary: Nothing ends a Reservation yet: until Story 2.6 a run's Reservation lives to its 180 min ceiling, and `hub-device status` neither lists it nor shows its grace.
  evidence: Story 2.5 only creates, reuses, prunes at expiry and honours Reservations (AD-7); the release rules, `announce`, the Mac's `reservation release` verb and the status Reservations section are Stories 2.6 and 4.3. Nothing is released before 2.8 (AD-20), so no hub runs with a Reservation that cannot end.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-5-reservations-keep-a-runs-place.md`
  summary: A Lease taken inside a run (a `hub-device lease` from a job with the runner's `GITHUB_*` variables) gets no same-run passthrough: it waits behind the run's own Reservation like any Claimant. Only Job Holds (`withLock`) are served at the Reservation's place.
  evidence: AD-7 and the Story 2.5 AC name Job Hold requests; no deploy job takes a Lease. Revisit if a job ever leases `adb` or `mac-ios` through `hub-device`.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-5-reservations-keep-a-runs-place.md`
  summary: A job ticket and a Reservation with the same millisecond sort ticket first (a digit sorts before `r` in `<ms15>-reservation-<key>`), and a pinned hub orders only tickets, so a Claimant that asks in the very millisecond a Reservation is made can stand ahead of it.
  evidence: AD-6 breaks ties on the full name string; the tie is a one-in-a-million coincidence for a human-paced queue and harmless (the ticket really did ask first). Not worth a rule.

## From the independent review of Story 2.5 (MOBI-34)

- A grace stamp that fails for a reason other than ENOENT or EEXIST (a directory the caller cannot write) is swallowed, so the head Reservation would block until its ceiling. Every lock directory belongs to one user today; when that stops being true, make an unwritable Reservation count as grace over.
- A grace stamp can land in a re-reserved directory of the same key if an expiry and an immediate rerun fall between the view and the stamp; the stamp only starts that Reservation's grace early.

## From Story 2.6 (MOBI-35)

- source_spec: `_bmad-output/implementation-artifacts/spec-2-6-reservations-end-when-the-run-is-done.md`
  summary: A lane releases its Reservation inside its last hold, when that hold ends well, so a step that fails after the hold (the android job's Play or Release step, the ios lane's IPA send or TestFlight upload) leaves the run's Reservation already gone: `gh run rerun --failed` then asks like any Claimant, at the back of the queue.
  evidence: AD-7 wants release on lane success and the rename before the lock is freed; those two only meet inside the hold, and the ios lane's steps after its last take run for minutes while a Reservation would block the next Claimant for its grace. The android lane's own steps after the hold are seconds; Play and Release are separate steps. Revisit if reruns of a post-hold failure turn out to matter; the fix is a lane-end release (outside the hold) for that case.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-6-reservations-end-when-the-run-is-done.md`
  summary: The Android contention-pending release has no call site: nothing produces a "contention-pending" outcome yet (a `HUB_LOCK_TIMEOUT` of the android hold is still a red job), and an iOS Reservation of a run whose plan turns the iPad lane into `skip-lost` is left to the ceiling (the Mac is offline anyway).
  evidence: FR-30 pending-not-red is Epic 3 (the spine's `HUB_LOCK_TIMEOUT --> PEND` edge); when it adds that outcome it calls `releaseFor('adb', ...)` there. `announce` already releases a successful android job, which a pending S26 is.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-6-reservations-end-when-the-run-is-done.md`
  summary: The Mac release over ssh uses `~/.local/bin/hub-device`, the wrapper `install.sh` writes, so it works only once `hosts:install` (Story 2.8) has put a hub with the verb on the Mac; until then `announce` logs `HUB_RESERVATION_RELEASE_SKIPPED` and the Mac's own ios lane release (inside the `mac-ios` hold, local to the Mac) is what ends it.
  evidence: AD-7 ("a Mac release without the verb is logged and left to the ceiling"). The pinned `actions/hub@vX` runs `announce` on big-chungus with the new code, but the Mac's installed `hub-device` is whatever `hosts:install` last put there.

## From Story 2.7 (MOBI-36)

- source_spec: `_bmad-output/implementation-artifacts/spec-2-7-no-extension-while-others-wait-deploy-target-leases-capped.md`
  summary: Nothing calls `extendLease` yet (the `hub-device extend` verb and Jarad's override are v1b/v1c), so no live Lease is extended on any host; and `hub-device lease s26|phone --for` over 60 min is now a usage error, so an adapter that holds the S26 for hours (the README's green-in-between loop-ship hold took `--for 12h`) must move to `s24`, an emulator, or re-lease within the cap.
  evidence: AD-16 fixes the rule v1b's verb will call; the cap is the story's explicit AC and is policy, so a longer deploy-target hold is a hub release. Nothing is released before Story 2.8 (AD-20), so no adapter has hit the refusal yet; the adapter's own repo is outside this one.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-7-no-extension-while-others-wait-deploy-target-leases-capped.md`
  summary: An owner rewrite is checked twice (before the temp file is written and right before its rename into place), but a window of one `rename` remains in which the lock can be reclaimed and re-taken between the last check and the rename, so a rewrite could land in the new holder's directory.
  evidence: `rename` of a file into a directory cannot be made conditional on the directory's identity in `node:fs`. The window is microseconds, the rewrites are the phone-connect update and v1b's extension, and the new holder's next read-back (`updateLease`'s final `lease_id` check) reports it. A lock-level mutex would be a second protocol (AD-1).
- source_spec: `_bmad-output/implementation-artifacts/spec-2-7-no-extension-while-others-wait-deploy-target-leases-capped.md`
  summary: Two extensions racing each other both read the same expiry and both write it plus their own `forMs`, so one extension is lost and two `extend` events exist. A Lease older than this story records no `lock_ino`, so for it the lease id alone guards a rewrite.
  evidence: v1a has no caller of `extendLease`; v1b's verb is one person at a shell. Serialising extenders would need a lock beside the lock, which AD-1 forbids; the cap and the waiter check are re-evaluated by each call from its own read.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-7-no-extension-while-others-wait-deploy-target-leases-capped.md`
  summary: A refused acquire on a deploy target is `HUB_LEASE_TOO_LONG`, a code the spine does not list (AD-5 names `HUB_LEASE_EXTEND_REFUSED` for extensions and says nothing of acquire).
  evidence: The AC says the acquire is "refused" without a code; reusing `HUB_LEASE_EXTEND_REFUSED` would name an extension that never happened. Additive and branched on by `hub-device` only; fold into AD-5's list at the next spine edit.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-7-no-extension-while-others-wait-deploy-target-leases-capped.md`
  summary: The emulator's ready-time rewrite can no longer move `expires_at` later (AD-16), so when AVD creation plus boot overran the slot Lease's 2-minute allowance, the Lease the maker prints lasts less than `--for` from ready.
  evidence: The slot is taken for boot + `--for` + 2 min and the rewrite sets `now + --for`, which is earlier unless prep + boot exceed boot timeout + 2 min; the clamp keeps the slot's own expiry. Widening the slot allowance is a tuning decision for the emulator story; the fake-emulator suite cannot reach the branch.

## From Story 2.8 (MOBI-37)

- source_spec: `_bmad-output/implementation-artifacts/spec-2-8-ship-the-freeze-set.md`
  summary: `AGENTS.md` (and `CLAUDE.md`, its symlink) still say deploy jobs' `withLock` does not join the FIFO lease queue; after v1.2.46 is released and `hosts:install` has run on both hosts the line is false and must go (Known pitfalls, the starvation line). 2.8 leaves the instruction file unedited.
  evidence: `docs/hub-releases.md` v1.2.46 now says the Queue serves every Claimant. The same note was filed under Story 2.3; nothing is released until the parent runs the release.
- source_spec: `_bmad-output/implementation-artifacts/spec-2-8-ship-the-freeze-set.md`
  summary: The emulator fixture's boots are real child processes and a hosted runner needs ~5 s per lease (probably the boot loop's 5 s adb re-registration; not proven), so `tools/device/emulator.test.mjs` takes minutes there; other tests in it still take a short real `--for` or wait on wall-clock expiry (the reaper and `run emulator reaps` tests use 1 s leases).
  evidence: Only `status is read-only` (3 s lease) and `dies while booting` (wording race) failed on the runner; the others have one lease each, so a slow take cannot expire a neighbour. A suite-wide fake clock for the emulator tests would remove the class.

### DW-1: A lock-timeout failure in a lane that records no `contention` (plan's `adb` Peek wait, gate, preflight-ios) still puts the holder-naming `host lock <name> is held by …` message into public copies.
origin: spec-deferred 3d11c5a8124e
location: tools/ci/lib/receipt.mjs publicReason; tools/ci/commands/plan.mjs:250
source_spec: `spec-3-5-ios-contention-is-red-and-says-who.md`
severity: low
reason: publicReason (tools/ci/lib/receipt.mjs) redacts only when the receipt carries `contention`, which only the android and ios lanes write. This behaviour predates story 3.5: those lanes' raw lock messages already reached the bucket receipts and announce. One level up would be to have every Queued withLock caller record `contention` on its timeout, or to key publicReason on the AD-5 prefix alone.
status: done 2026-12-10

### DW-2: The repo's agent rules ("Where things are" in AGENTS.md, read through the CLAUDE.md symlink) still name hub-device.mjs as the place to extend device checkout and do not mention
origin: spec-deferred c104e71be151
location: AGENTS.md (Where things are)
source_spec: `spec-5-1-one-claims-library-under-an-unchanged-cli.md`
severity: low
reason: After this story every action and rule lives in claims.mjs (AD-24); an agent that follows the "Where things are" line would add new take/release logic to hub-device.mjs, the front door that must stay parsing and output only. The fix edits an agent-context file, so it is out of this build's reach.
status: open

### DW-3: The emulator reaper-failure warning now reaches stderr through the new ctx.warn seam, and no test makes reap throw and pins the text or the silent default.
origin: spec-deferred a52b30589b5f
location: tools/device/claims.mjs reapBeforeAcquire
source_spec: `spec-5-1-one-claims-library-under-an-unchanged-cli.md`
severity: low
reason: claims.reapBeforeAcquire calls ctx.warn?.(...); main supplies warn => stderr('hub-device: warning: ' + message). No test in tools/ has the reaper fail (grep "reaper failed" hits only claims.mjs). The gap predates the move (the old stderr call was untested too), and the path is warning-only.
status: done 2026-12-10

### DW-4: An android_extra phone other than s24 (for example "Pixel") passes the name rule but sits on a bare, non-Queued lock whose events are dropped and whose resource is null.
origin: spec-deferred 953763633f12
location: tools/ci/lib/devices.mjs android_extra; tools/ci/lib/lock.mjs isQueued
source_spec: `spec-5-2-one-reserved-word-list-one-slug-rule-res-locks-queue.md`
severity: medium
reason: isQueued covers only the frozen v1a QUEUED set, emulator-<n> and res-<slug>, and SEED_RESOURCES maps only adb, s24 and mac-ios, so a lock named "pixel" gets no queue ticket and no events. This predates Story 5.2 (any extra phone but s24 was already bare). names.test.mjs fails when the committed devices.json gains such a phone, but a HUB_DEVICES override file does not run that test. Settling it means choosing whether devices.json may still declare new phones (then seed and queue them) or new phones must be registered as res-<slug> (then refuse unseeded android_extra names).
status: open

### DW-5: A phone listed twice by the adb server (a stale USB or offline entry plus a live host:port id) takes the first listed entry's state, so it can read offline or absent while it is usable.
origin: spec-deferred c0614269caff
location: tools/device/claims.mjs:readWire
source_spec: `spec-5-4-status-through-one-builder-with-reachability.md`
severity: low
reason: readWire matches with listed.find(...), first match wins; the v1a phonePresence had the same find-first semantics over `adb devices`, so this predates Story 5.4 (status now also derives reachability from it). Fix would prefer a `device` entry among the matches.
status: done 2026-12-10

### DW-6: An android_extra phone other than the S24 gets resource null, and so deploy_target null, on every status row, because resourceOf's seed map is the fixed {adb, s24, mac-ios}.
origin: spec-deferred eb1821317a63
location: tools/ci/lib/lock.mjs:57 (resourceOf); tools/device/claims.mjs statusView rowsOf loop
source_spec: `spec-5-5-deploy-targets-are-marked-from-the-committed-declarations.md`
severity: low
reason: resourceOf (lock.mjs, Story 5.2) maps only the committed seed's locks, and an extra phone such as `Pixel` (lock `pixel`) already read resource null under Story 5.4. Story 5.5 only derives deploy_target from that resource. This is the known pre-existing gap where a non-S24 devices.json phone sits on a bare lock, and fixing it needs the decision on whether new phones are added in devices.json or through the Registry. seed.test.mjs and names.test.mjs fail the moment devices.json changes, so it cannot ship silently.
status: open

### DW-7: No in-suite test runs the real `heavy` / `systemd-run --user --scope`, so pid preservation and batch.slice placement are proven only by the exec-ing shim and one manual check.
origin: spec-deferred 7704764bfb94
location: tools/device/emulator.mjs bootCommand / tools/ci/lib/heavy.mjs inHeavy
source_spec: `spec-6-11-the-service-runs-from-a-release-and-a-stop-never-kills-an-emulator.md`
severity: medium
reason: tools/ci/test-fixtures.mjs heavyShim encodes the exec assumption; no test reads /proc/<pid>/cgroup. A suite test would need a live user manager, which the hermetic rule (CLAUDE.md "Running and verifying") forbids. Settled live by a 6.12 operator check: lease an emulator, `systemctl --user restart mobile-deploy-hub-api`, and confirm the emulator pid survives in a batch.slice scope.
status: open

### DW-8: The release() call that feeds stopUnitsOf into rollbackLine (and so the stop into every tag annotation) is run by no test.
origin: spec-deferred 357cb0232230
location: tools/release.mjs:153-154
source_spec: `spec-6-12-ship-the-registry-and-the-hub-api.md`
severity: medium
reason: release() has no seams (git, gh, mise run for real), as recorded at Story 5.10; unitsIn, stopUnitsOf and rollbackLine are tested directly, and the wiring at tools/release.mjs:153-154 was read at review. Dropping stopUnits from that call would pass the suite. Settled live by the operator action that reads `git show v1.2.53` for the systemctl stop, or by extracting a rollbackFor(major, previous, run) helper with a fake run.
status: done 2026-12-10

### DW-9: An emulator release through the API drops the request's actor: neither the slot `release` nor the gate `cancel` records who released it.
origin: spec-deferred cf4ccce223c1
location: tools/device/claims.mjs serviceRelease; tools/device/emulator.mjs releaseEmulator
source_spec: `spec-7-4-lease-an-emulator-through-the-api.md`
severity: low
reason: serviceRelease passes only {id, graceMs} to the worker, and releaseEmulator takes no actor. This matches the CLI, whose emulator release records no actor either (the 7.3 README already says "an emulator release records no actor yet"), so it is parity with pre-existing behaviour, not a regression. The fix threads `actor` through releaseEmulator to both releaseLease calls, for the CLI and the API at once.
status: done 2026-12-10

### DW-10: An emulator take with wait_ms > 0 through the service's wait registry (open waits, supersede, a stop ending a queued emulator request) has no test.
origin: spec-deferred a715d94dfb05
location: tools/device/claims.mjs createLeaseWaits
source_spec: `spec-7-4-lease-an-emulator-through-the-api.md`
severity: medium
reason: Only no-wait emulator takes run through createLeaseWaits in tools/hub-api/emulator-lease.test.mjs. The open-wait path is the same serviceLease call with the registry's controller signal, so it probably works. To settle it, fill the pool, then POST an emulator with wait_ms through createLeaseWaits(). Assert a grant once a slot frees, a supersede by the same id, and that shutdown() leaves a Pool `cancel` (reason aborted). (declared severity: medium (unverified))
status: open

### DW-11: An emulator take ignores a retired or seed-missing emulator Pool Resource: the word `emulator` (CLI and API) and the API's `profile=` match lease it anyway; only a `match` that runs the matcher
origin: spec-deferred d01e2dc3e6e7
location: tools/device/claims.mjs withoutRetired, matchTarget
source_spec: `spec-7-4-lease-an-emulator-through-the-api.md`
severity: low
reason: `withoutRetired` in claims.take checks only a `phone` target or a word Pool, never the `emulator` kind, so `hub-device lease emulator` has never honoured a retired emulator Pool (pre-existing). The 7.4 `profile=` branch of `matchTarget` with no other clause returns the emulator target without consulting the Registry, inheriting the same gap. The fix belongs in `take`: refuse HUB_RESOURCE_RETIRED for the emulator Pool's Resource when the Registry file marks it retired or seed_missing, so every front door gets it at once.
status: open

### DW-12: A force-released forgotten Lease's held_ms (up to its 48 h expiry) counts as a past Lease hold in the enqueue ETA, which can widen later waiters' ETAs.
origin: spec-deferred 596d296365c6
location: tools/ci/lib/eta.mjs:22
source_spec: `spec-7-6-force-release-a-lease.md`
severity: low
reason: eta.mjs ENDS already includes force-release (tools/ci/lib/eta.mjs:8, :22; README "The enqueue ETA"), a design that predates Story 7.6; this story is the first writer of lease force-release events, so the data now reaches it. Whether abandoned holds should count is an ETA design decision (the hold did block waiters that long), not a force-release defect.
status: open

### DW-13: A slot whose owner or emulator record belongs to another host would be force-released and its record deleted.
origin: spec-deferred 61c0f756a3a8
location: tools/device/claims.mjs forceReleaseEmulator; tools/device/emulator.mjs forceReleaseSlot
source_spec: `spec-7-8-force-release-an-emulator-slot.md`
severity: medium
reason: Unverified (maybe-false). forceReleaseEmulator and forceReleaseSlot do not check sameHost on the owner or the record, while doomed() does. Settle by confirming whether any supported topology lets a host other than the one running the emulators take an emulator-<n> lock in this lock dir (today emulators run and are served only on big-chungus); if one does, refuse a foreign owner before the force and skip a foreign record in the teardown. (declared severity: medium (unverified))
status: open

### DW-14: A host-snapshot gather has no deadline, so a worker that hangs (a /proc read stuck on a wedged process) leaves the first gather in flight forever and every /status and /discovery awaiting
origin: spec-deferred 3d1434f70077
location: tools/hub-api/snapshot.mjs:45-70
source_spec: `spec-8-2-reads-and-waits-never-block-the-event-loop.md`
severity: medium
reason: `createSnapshot.gather()` calls `observe({ env })` with no signal or deadline. `ready()` awaits `refresh()` while `current === null`, and single flight keeps `inflight` set. After one success, a hang only freezes the snapshot: reads still answer from it and the fallback readers. Before this story the same `inventory()` scan ran on the main thread, so a hang stalled every request. The change narrows the hang's reach rather than adding it, which makes it pre-existing. A fix needs a gather deadline, and that is a timer, which this spec's Never forbids. That needs a decision: an AbortSignal deadline on `observeOffThread`, or an exemption in tools/clock.test.mjs.
status: done 2026-12-10

### DW-15: A Hold handler on the agent still reads retirement and the Resource record from the host's own lock-dir Registry file, not from what the agent knows.
origin: spec-deferred 9111ab281b0a
location: tools/device/claims.mjs:247
source_spec: `spec-9-2-the-host-agent-serves-the-mac-s-own-state.md`
severity: medium
reason: refuseRetired and the cancel and force-release paths call readRegistryFile or readRegistry on ctx.env (tools/device/claims.mjs:247, :258, :1271). On a spoke host there is no registry.json, so those paths see the seed. A Resource the Hub API retired would not be refused there. This is Claims behaviour from before this story, and the spec forbids Claims changes. It cannot happen in 9.2, because a Mac agent can take no Resource until 9.4 (the ios-lane take). It matters from 9.4 on. (declared severity: medium (unverified))
status: open

### DW-16: No test runs the agent's real Hub API client wiring (the default send built from hub-client request, with the agent's hostKey and devices).
origin: spec-deferred 8b0055e81282
location: tools/host-agent/server.mjs
source_spec: `spec-9-2-the-host-agent-serves-the-mac-s-own-state.md`
severity: medium
reason: Every start in tools/host-agent/server.test.mjs injects a request seam. Broken wiring degrades to one HUB_AGENT_REGISTRY_FAILED line, and the seed keeps answering, so the start test's expected outcome hides it. It would be settled by a start test that leaves request out but injects the ssh and fetch seams, or by the live /health readback that Story 9.7's install adds.
status: open

### DW-17: A Hub API restart loses every pushed spoke view and reading until that host next pushes.
origin: spec-deferred f38b608c3de1
location: tools/hub-api/remotes.mjs:createRemotes
source_spec: `spec-9-5-the-host-agent-pushes-changes-and-only-changes.md`
severity: medium
reason: createRemotes() and readings.remote() are in memory only (tools/hub-api/remotes.mjs, tools/hub-api/readings.mjs). The agent pushes only on a change, its start, or a request after a failure, and the Hub API may never call it (spec Never). So after a Hub API restart, /status has no hosts.mac and no stale.mac, and ios-lane reads unknown, until something on the Mac changes. That state is honest ("not known") but it is a gap in a service meant to be restartable at will. Possible fixes: persist the remotes store on the Hub's own disk, or have the agent learn of a new Hub boot (for example from the push ack or the stream boot) and re-push on its next request. Both need a design decision, likely alongside Story 9.6 or Epic 10's /agent/sync.
status: open

### DW-18: A cached utilisation source resumes from {month, offset} and never looks back, so bytes appended later to an EARLIER month file than the cached position are never folded.
origin: spec-deferred f663e0675bcb
location: tools/hub-api/utilisation.mjs:26
source_spec: `spec-10-3-utilisation-per-resource.md`
severity: medium
reason: tools/hub-api/utilisation.mjs advance() opens openReader at the stored position; the host-agent push (tools/host-agent/push.mjs pick()) sends the oldest differing month first, so in normal flow an earlier month is complete before a later one starts. The open case is a month the agent skipped (HUB_AGENT_REPLICA_SKIPPED: HUB_EVENT_OFFSET or HUB_EVENT_NOT_UTF8) that is pushed later, after the cache moved into a newer month. Settle it with a test: cache a replica at month M, then append to month M-1, and check whether the next /utilisation answer includes the M-1 events; if not, rebuild a host whose earlier months' sizes changed. (declared severity: medium (unverified))
status: open

### DW-19: The Host Agent redacts a Lease by what its `known` holds, so if `known` is stale it serves a QA phone's adb id.
origin: spec-deferred e09e04da5525
location: tools/host-agent/routes.mjs:28 (withQa); tools/host-agent/known.mjs refresh
source_spec: `spec-10-4-freeze-the-contract-and-prove-nothing-leaks.md`
severity: medium
reason: `withQa` (tools/host-agent/routes.mjs) takes `knownOf(ctx).qaIds()`: the Hub API's last `GET /resources` answer, else the seed. `known.refresh` runs once after bind, and again only on a Hold request that names a Resource. `GET /leases/{id}`, and an extend with no `resource`, name none. A phone can be in the agent's seed (devices.json) as non-QA and later marked `dedicated_qa` through `POST /registry/resources/{id}`. If the boot refresh failed, or the mark came after it, a CLI Lease with a connect on that phone serves `env.ANDROID_SERIAL`. A phone missing from `known` is not in the agent's fleet, so its Lease is 404 and does not leak. The agent's `GET /status` depends on `known` the same way (pre-existing, AD-41). This cannot happen in today's deployment: the only spoke is the Mac, which has no phones. To settle it, add a Host Agent test whose `request` seam fails, plus a seed phone that the Registry marks QA. Then either refresh `known` on Lease reads or redact every phone serial while (declared severity: medium (unverified))
status: open

### DW-20: The catch-up hardcodes a 6-hour pending look-back that shares its name with the new signals.pending_lookback_days (30 days).
origin: spec-deferred 2b7635fefb8f
location: tools/catchup/catchup.mjs:298
source_spec: `spec-11-1-v1c-tuning-lives-in-two-strict-policy-blocks.md`
severity: low
reason: tools/catchup/catchup.mjs:298 has `pendingLookbackMs = 6 * 3600_000`, which finds the delivery-pending event on the catch-up refusal path. It predates this story and is a different concept from the Epic 11 pending fold's first-snapshot look-back, so it does not violate AD-60 today. Two "pending look-back" values (6 h and 30 d) now exist side by side, and the key-name scan cannot catch a copied bare number. Story 11.4 (the pending fold) should name which one it uses and whether the catch-up's window belongs in policy.
status: done 2026-12-10

### DW-21: A Lease holder whose `why` is several KiB makes `blocked_by` (describe(owner), not truncatable) push a queuedLock timeout line over 4 KiB, so the whole event is skipped.
origin: spec-deferred cdd58896f052
location: tools/ci/lib/events.mjs:15
source_spec: `spec-11-3-a-timeout-event-names-the-holds-that-blocked-it.md`
severity: low
reason: `describe(owner)` (tools/ci/lib/lock.mjs:114) embeds the holder's full `why` in `blocked_by`. `blocked_by` is not in `TRUNCATABLE` (tools/ci/lib/events.mjs:15), and `checkWhy` in tools/device/claims.mjs sets no length limit. With a `why` over ~4 KiB, `fit` returns null even after `fitHolds` deletes `holds`, and `appendEvent` logs HUB_EVENT_LOG_FAILED E2BIG. The same thing happened before this story, because `blocked_by` was already uncut. The spec requires `blocked_by` to keep its value, so the fix (cut `blocked_by` in `fit`, or bound a Lease `why` at take time) is a separate decision. Story 11.4's pending fold would miss such a `delivery-pending` timeout.
status: done 2026-12-10

### DW-22: The live fold keeps an opener past pending_lookback_days, while a restart drops it, so a pending older than the lookback disappears at a restart without any closer.
origin: spec-deferred c21344f2cd52
location: tools/hub-api/pending.mjs:96-118
source_spec: `spec-11-4-the-catch-up-writes-delivered-and-the-pending-fold-keeps-the-ledger.md`
severity: low
reason: prime() folds only events with ts >= now - pending_lookback_days, while advance() never expires an entry. The lookback bounds the first snapshot by design (spec Boundaries). Story 11.7 should state this where it serves the list, or add an aged-out marker.
status: open

### DW-23: If follow() throws in the feed's start(), the fold primes to the end of the log, and lines before a later tail ??= follow() in reread() are never folded.
origin: spec-deferred 7c9795036601
location: tools/hub-api/changes.mjs:155-168
source_spec: `spec-11-4-the-catch-up-writes-delivered-and-the-pending-fold-keeps-the-ledger.md`
severity: low
reason: changes.mjs start() passes until: null when tail is null, and reread() creates the tail at the then-current end. The event frames already have the same gap; it predates this story.
status: open

### DW-24: A corrupt month (HUB_API_HISTORY_SKIPPED in the prime, HUB_EVENT_FOLLOW_SKIPPED in the tail) drops lines from the fold without marking it partial.
origin: spec-deferred 7ff9db69a077
location: tools/hub-api/pending.mjs:99-109
source_spec: `spec-11-4-the-catch-up-writes-delivered-and-the-pending-fold-keeps-the-ledger.md`
severity: low
reason: Both paths log the skip through log.err and jump to the month's end. The fold still reports primed() true. A corrupt-month replay test would show whether an opener or closer is lost. Revisit with Story 11.6's signals.
status: open

### DW-25: An iPad confirmed result (by: manual on mac-ios) has no dedicated catch-up test.
origin: spec-deferred ebb763678202
location: tools/catchup/catchup.test.mjs
source_spec: `spec-11-4-the-catch-up-writes-delivered-and-the-pending-fold-keeps-the-ledger.md`
severity: low
reason: settle() shares one branch for installed/confirmed on both platforms. The Android confirmed row and the iPad installed row cover it, so the remaining risk is a platform-specific regression in that branch.
status: open

### DW-26: `hub-device force-release --reservation --name mac-ios` on big-chungus still acts on its own lock dir (404) while the Hub API now forwards the same name to the Mac.
origin: spec-deferred da076c8ac45c
location: tools/device/hub-device.mjs:namingOf
source_spec: `spec-11-9-the-reservation-force-release-forwards-by-name.md`
severity: low
reason: Pre-existing: the CLI's `namingOf` returns null for `--reservation` (tools/device/hub-device.mjs), so the CLI never forwarded a Reservation; Story 11.9 scoped forwarding to the Hub API only. With `carries: false` in forward.mjs, a later story needs only a `namingOf` row plus a `forwardCommand` branch.
status: open

### DW-27: No test observes the peer-reachability marks (`contact` / `failure`) that `GET /capacity` passes to the fold; deleting them leaves the suite green.
origin: spec-deferred cd691d9e7e82
location: tools/hub-api/routes.mjs capacityRoute (contact/failure wiring)
source_spec: `spec-12-5-get-capacity-is-one-additive-route-of-contract-1.md`
severity: medium
reason: The verification-gap layer removed the `contact:` and `failure:` lines in `capacityRoute`, and all 137 covering tests still passed. No `/capacity` test asserts a `host-reachability` mark after a failing peer call. `/history` and `/utilisation` share the same untested route-level wiring, so the gap predates this story.
status: done 2026-12-10

### DW-28: The proven terminal invocation of mobile-deploy-hub-health (one run whose textfile write is verified) has not happened; the job is registered paused.
origin: spec-deferred 4e713d6ed326
location: .candybars/mobile-deploy-hub-health.candybar.toml
source_spec: `spec-13-2-the-probe-runs-as-a-candybar-job.md`
severity: medium
reason: The installed tree (~/.local/share/mobile-deploy-hub/current -> releases/v1.2.65) predates tools/probe/, so any run now fails with module-not-found. Story 13.3's AC owns "the Candybar job is registered, read back through the API, and proven by one run whose textfile is present and current" after the release and hosts:install; at that point run `candybar resume mobile-deploy-hub-health`, then `candybar run mobile-deploy-hub-health --wait` and check ~/.local/state/node-exporter-textfile/mobile-deploy-hub.prom.
status: open

### DW-29: The AGENTS.md recurring-work pitfall bullet now carries the health job's operational detail and may drift from the desk README.
origin: spec-deferred aa2f25b608f8
location: AGENTS.md:35
source_spec: `spec-13-2-the-probe-runs-as-a-candybar-job.md`
severity: low
reason: AGENTS.md:35 restates "runs the installed release and is resumed only after a release containing the probe is installed", which the desk README owns; trimming it to a pointer edits an agent-context file, so it is deferred rather than patched.
status: open

### DW-30: docs/features.md (the feature map) names none of the v1c hub features: the signals judgement, the capacity estimate, the health probe and its Candybar job, and the smoke phases that prove them.
origin: spec-deferred 126eec9a5651
location: docs/features.md
source_spec: `spec-13-3-ship-the-probe-release.md`
severity: low
reason: `grep -i 'probe|capacity|signals|smoke' docs/features.md` finds nothing. The drift predates this story, because Epics 11 and 12 are missing too, and updating the map for three epics is more than this release's direct correction.
status: done 2026-12-10

### DW-31: The relay reads a refused upstream's error body with no deadline or byte cap, so an upstream that sends error headers and then stalls or streams its body holds the viewer's request open.
origin: spec-deferred 7e73ab9b7feb
location: holocene apps/api/src/sse-relay.ts (createSseRelay, the !upstream.ok branch)
source_spec: `spec-14-1-the-relay-is-extracted-and-candybar-is-unchanged.md`
severity: medium
reason: sse-relay.ts clears the 10 s connect timer once fetch resolves, then awaits upstream.text() on a non-2xx before rendering the error. The old inline Candybar relay at 45a5709 did the same (clearTimeout in finally, then upstream.text()), so the extraction carried it over rather than causing it. With the global fetch only undici's 300 s default bodyTimeout ends it. Fix: race the read against a deadline (abort the controller on expiry) and read a bounded prefix near the 120 characters kept. Reported by the blind and edge-case layers.
status: done 2026-12-10

### DW-32: Holocene's CI on main is red from a check unrelated to this story, and Story 14.3 needs that CI green.
origin: spec-deferred 38f28e0f7cd8
location: holocene apps/api/src/fleet.ts; packages/delohq-contracts dialect-guard test
source_spec: `spec-14-1-the-relay-is-extracted-and-candybar-is-unchanged.md`
severity: medium
reason: The CI runs on 0a11854, 40b927f and 4d64396 fail, as did 45a5709 and earlier main commits before this story. The failing test is @holocene/delohq-contracts dist-test/dialect-guard.test.js "no /hq file defines a local dialect beyond the shrink-only allowlist", which flags apps/api/src/fleet.ts (legacy-ok-dialect `{ ok, error|status }` literal). When turbo aborts that package, the still-running @holocene/api test files show as ✖ at about 1 s; they are cancelled, not failing. Locally the full @holocene/api suite passes (895 tests, 893 pass, 2 skipped, 0 fail). Fix fleet.ts to import its envelope from @holocene/delohq-contracts, or allowlist it with a reason.
status: done 2026-12-09

### DW-33: A Candybar reset heard while a snapshot read is in flight is dropped, so a snapshot generated before the reset becomes current and can miss changes made between it and the new stream's opening frame.
origin: spec-deferred 3c8607cad443
location: holocene apps/web/app/hub/live-sync.ts (createLiveSync, event(), the buffered reset branch)
source_spec: `spec-14-2-the-shared-client-stream-moves-to-app-hub.md`
severity: low
reason: live-sync.ts event(): with no caller onReset, a buffered reset clears the buffer and is itself dropped, on the reasoning that the read in flight is the refetch. But that read may have been answered before the upstream lost the cursor; changes between the snapshot's generation and the new connection's opening reset frame are then in neither. Candybar's moved sync did exactly this (schedule-sync.ts at holocene 4d64396, `if (name === "reset") pending.length = 0`) and its unchanged test "a reset buffered during a read clears the buffer" pins it, so the move carried it over. Rare (needs a cursor loss during a snapshot read) and self-heals on the next absolute row event; fix is to queue one more read (`again = true`) on a buffered reset without onReset. Reported by the edge-case layer.
status: done 2026-12-10

### DW-34: The dialect guard does not follow the /hq action proxy into hermes-fleet, so fleet.ts's legacy { ok, error|status } control body reaches the Holocene Mini /hq surface unguarded.
origin: spec-deferred eabc63ccd44d
location: holocene apps/web/app/hq/api/action/route.ts (ALLOWED_PREFIX proxy); apps/api/src/fleet.ts:654 controlAgentUnit; packages/delohq-contracts/src/dialect-guard.test.ts isGuardedApiFile
source_spec: `spec-14-3-push-the-relay.md`
severity: low
reason: apps/web/app/hq/api/action/route.ts forwards any path under /api/modules/hermes-fleet/ to the API, which includes server.ts:566 (POST /api/modules/hermes-fleet/agents/:agentId/services/:service/:action -> controlAgentUnit in fleet.ts). The guard selects api files by authorship (path, code mention, contracts import), never by what a /hq route proxies. fleet.ts was outside the scan by that rule until 0b2d0a9 added a doc comment mentioning /hq; this story's selector fix restores the earlier boundary, it does not create the gap. The action route itself is allowlisted for legacy-ok-dialect and its migration onto envelopes is DeloHQ Story 1.2's work. Reported by the blind layer.
status: done 2026-12-10

### DW-35: The shared SSE relay ignores write backpressure, so a browser that reads the hub stream slower than the hub sends buffers without bound in the Holocene API and the hub's own 8 MiB slow-client cut
origin: spec-deferred 621d8c1af141
location: holocene apps/api/src/sse-relay.ts withPings() (source "data" handler)
source_spec: `spec-15-1-registermobiledeployhubroutes-serves-the-mirrored-reads.md`
severity: low
reason: sse-relay.ts withPings() calls out.write(frame) on every upstream "data" event and never pauses the source when write() returns false, so the relay drains the hub at full speed while the PassThrough grows. The hub disconnects a client only when more than 8 MiB is buffered on its own socket, which the relay never lets happen. Pre-existing in the relay (Candybar's schedule stream behaves the same since 14.1); Story 15.1 reuses it unchanged as its spec requires. Real exposure is small (one operator viewer, status frames of a few KiB, one frame per change). Fix in sse-relay.ts: pause the source on a false write and resume on "drain", or end the viewer past a byte bound. Reported by the blind and edge-case layers.
status: done 2026-12-10

### DW-36: An emulator take's 900 s write class is bounded by undici's default dispatcher, whose 300 s headersTimeout can cut a boot that answers after five minutes.
origin: spec-deferred 5493e7ccc9b3
location: holocene/apps/api/src/mobile-deploy-hub.ts (write POST handler)
source_spec: `spec-15-3-page-writes-are-an-allowlist-built-server-side.md`
severity: medium
reason: holocene apps/api/src/mobile-deploy-hub.ts forwards writes with the global undici fetch and AbortSignal.timeout(900_000) but no dispatcher, so undici's default Agent (headersTimeout 300 s) applies; the hub's emulator bound is the 360 s boot budget plus 30 s. Story 15.5's acceptance criteria own the fix (an undici Agent per call class with headersTimeout and bodyTimeout set, and the silent-upstream loopback test); this story's spec excludes dispatchers by that split.
status: done 2026-12-10

### DW-37: No Epic 16 acceptance criterion names the page's holder rendering as given or its repo link through Holocene's existing pjangler read, so the page could map holders or add a second project lookup.
origin: spec-deferred 7cddc9b8040f
location: holocene apps/web/app (the Epic 16 page)
source_spec: `spec-15-4-the-actor-is-the-authenticated-person-recorded-as-given.md`
severity: low
reason: AD-66 Display and Story 15.4's third AC are page-facing; the module side is pinned here (no read maps a holder, the module adds no project lookup, the existing read is GET /api/modules/projects in holocene apps/api/src/project-identity.ts:84). Epic 16 stories (epics-v1c.md 1018-1190) mention holders only for Job Hold rows ("shows its holder only") and never name the pjangler link.
status: done 2026-12-10

### DW-38: The iPad touch fence checks supervisor liveness and then dispatches the WDA request in a separate step, and macOS identifies a process by a one-second `ps lstart`, so a supervisor that dies in that gap, or a same-second PID reuse on the Mac, can still precede one touch.
origin: review 2026-12-10 (MOBI-66 close-out, adversarial verify)
location: tools/device/ipad-wda.mjs:9-33 (readRunner/runnerFence, then wda's ctx.request); tools/device/ipad-safety.mjs:16-30 (alive, macOS ps fallback); tools/ci/lib/lock.mjs:650-663
source_spec: MOBI-66 (fixed by 921b41e: an observed zombie, reaped or reused supervisor fails alive())
severity: low
reason: The original failure (a dead-but-unreaped supervisor authorizing touch) is closed whenever the zombie is observed. What is left is check-then-act: death between alive(supervisor) and the HTTP dispatch is not re-observed, and the runner child's own parent fence retires asynchronously. Closing it needs the request bound to the supervisor's lifetime (for example the supervisor as the only process that sends WDA input, holding a pidfd/kqueue NOTE_EXIT watch that aborts the request's signal) and a finer macOS start identity (proc_pidinfo pbi_start_tvsec+usec via a tiny helper, or ps -o etimes plus boot time).
status: done 2026-12-10

### DW-39: Two recovery regressions do not discriminate what they name: the fsmonitor marker passes even if the app's config were loaded (raw cat-file never runs fsmonitor), and the absent-historical-archive refusal is pinned on bindRecovery but not in the entry-point refusal matrix.
origin: review 2026-12-10 (MOBI-65 and MOBI-67 close-out, adversarial verify)
location: tools/ci/recovery.test.mjs:645-675 (fsmonitor case), :232-261 (binding-failure matrix), :737-743 (Tower absent archive)
source_spec: MOBI-65 (091d7ab: private bare GIT_DIR, restricted env, raw cat-file only), MOBI-67 (572df75, ccbbca9, a7f4668, 091d7ab)
severity: low
reason: The code is right: recovery.mjs:32-71 never loads the app repository's config and permits only raw cat-file by full SHA, and recovery.mjs:487-490 refuses before any provider read without bound, authenticated evidence. The tests would still pass under a regression that loaded app config for a command that does honour it, or that reached the adapter before the absent-archive refusal. Fix: assert the child git sees no app-repo config (for example a `git config --show-origin --list` probe through the same runner must list nothing from the app's .git/config), and add the absent-archive case to the matrix that proves no adapter/provider access.
status: done 2026-12-10

### DW-40: A moved-pointer record can repeat a previously accepted event whose outcome was unknown.
origin: independent review 2026-12-13 (MOBI-102, candidate 5820eb5)
location: tools/catchup/catchup.mjs record, moved-pointer event branch
source_spec: MOBI-102 (separate pre-existing verified-scheduled transaction observation)
severity: medium
reason: An independent private fixture observed an event accepted by the emitter followed by an uncertain error for a verified scheduled journal; a later moved-pointer record emitted the old event again. The best-effort moved-pointer branch predates MOBI-102 and the observation is not an unknown-smoke fence failure. Add a discriminating hermetic regression and independently design durable event-outcome fencing before changing that branch.
status: done 2026-12-31
