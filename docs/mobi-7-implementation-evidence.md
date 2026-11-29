# MOBI-7 implementation review checkpoint

Status: **Q2 test-readiness correction ready for fresh independent specification review, then independent quality review; not accepted or landed**. Candidate `166a1d50f6ebca495587a8d6c9de54fd602f58a3` passed fresh SPEC and independent QUALITY confirmed Q1 resolved, but failed QUALITY Q2/P2: the lifecycle readiness helper asserted the worker cmdline during the normal fork-to-exec transition. This correction changes only that test and this evidence document. It polls through transitional/missing cmdlines and transient ENOENT/ESRCH within the existing bound, preserving process lifetime/private-group checks and caller-owned cleanup records even on readiness failure. Production sources are byte-identical to `166a1d50f6ebca495587a8d6c9de54fd602f58a3`. The parent PM owns fresh exact-candidate SPEC, subsequent QUALITY, ticket evidence links and final landing. This checkpoint does not close MOBI-7 or claim live Holocene/Bloodbank integration.

Ticket: https://plane.delo.sh/33god/browse/MOBI-7/

## Candidate and scope

- Reused `/home/delorenj/code/mobile-deploy-hub-mobi-7`, branch `mobi-7`; no new implementation worktree.
- Original recovery base: `da61ca1f775cafcf8f2348e1087d73ee64a63138`.
- Normal merge initially fast-forwarded from that recovery base to `aea958b613fab6cbbda7ec25e6b0d23dbd4ddc06`.
- Main advanced during implementation. After inspecting its nine-path diff, a second `git merge --no-edit main` fast-forwarded **only the implementation branch** to `0829191c86aed800c5c5dc417efeb450949e6cb4`. During F3 correction, main advanced to `fa8b838637644471cf043d1fdd07c068563960c1`; its four-path workflow/operator diff was inspected and normal-merged **into `mobi-7` only** as `8dd16002d87b721dd3a8ac2297c74d1a233c671e`. These upstream changes were not authored by this worker. No main checkout edit or feature landing occurred.
- During Q1 correction, inspected main's 19-path release-notes and capacity-sample advancement, then normal-merged main `9285df40dbca45026fdb53d21854b4ab69d9cf62` into `mobi-7` as `1149c858ec8b99d223b21069267cf2199c496246`. Those upstream changes are not Q1-owned edits. Gates below ran after that merge. Later main advancement is not claimed as tested by this checkpoint.
- Q2 correction starts from published `166a1d50f6ebca495587a8d6c9de54fd602f58a3` and makes **no new main merge**. Incorporated/tested main remains `9285df40dbca45026fdb53d21854b4ab69d9cf62`; later local main `6ebb67379cba7e6d76979b0526ce910dd287733b` was observed read-only, not incorporated or claimed tested. Q2-owned paths are only `tools/device/farm-lifecycle.test.mjs` and this document.
- Candidate identity is the commit containing this document; obtain it with `git log -1 --format=%H -- docs/mobi-7-implementation-evidence.md`. The implementation handoff also supplies the exact full commit and remote readback.
- Owned paths only:
  - `tools/device/farm-snapshot.mjs`
  - `tools/device/farm-snapshot-worker.mjs`
  - `tools/device/farm-snapshot-supervisor.mjs` (Q1 query-owned lifecycle supervisor; no authority reads).
  - `tools/device/farm-lifecycle.test.mjs` (eight real-process lifecycle cases).
  - `tools/device/hub-farm-snapshot.mjs`
  - `tools/device/farm-snapshot.test.mjs`
  - `docs/device-farm-snapshot.md`
  - `docs/mobi-7-implementation-evidence.md`
  - `tools/device/farm-read-health.test.mjs` (20 additional real-reader source-health cases).
  - Narrow authority-source additions authorized by the correction requests: `tools/ci/lib/lock.mjs`, `tools/ci/lib/events.mjs`, `tools/device/claims.mjs`, `tools/device/emulator.mjs`, `tools/device/inventory.mjs`, `tools/registry/store.mjs` (optional diagnostics and scratch read seams; existing result contracts unchanged).

This is one read projection for any local snapshot consumer, with Holocene as its intended follow-on consumer (`belsky-doctrine`). It reuses Registry views, Claims status, locks/queues and emulator inventory. It adds no device authority, HTTP route, broker, deployed consumer, schedule, release or policy change. The only signaled processes are disposable reader children created by the query itself and test-created sentinels during their own cleanup; discovered managed/foreign processes are never signaled.

## Historical bootstrap prerequisite

The prerequisite was assessed from owner acceptance **and artifacts**, not the PJAN-166 state alone:

- PJAN-166 owner acceptance comment `09955ade-25c1-40d7-ae02-e4e748819a29` records fresh independent SPEC PASS then QUALITY PASS for narrow setup repair source `2c7796cced39377c85d6a0806ddc4d146abc2bb2`, pushed with matching remote SHA. Owner handback comment `240a6813-b3f5-4c4d-8d1b-31e1a53bce5d` records exact renders in recovery and a fresh proof worktree, 17/17 focused regressions and tracked-config byte/mode preservation. This is acceptance of the narrow setup-scripts seam, not an assertion that all historical PJAN-166 work was accepted then.
- Current recovery bootstrap command executed successfully (exit 0):
  `uv run --no-cache /home/delorenj/code/mobile-deploy-hub-mobi-7/_bmad/scripts/render_skill.py --project-root /home/delorenj/code/mobile-deploy-hub-mobi-7 --skill /home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/skills/bmad-build`
- The current returned absolute workflow exists and was read:
  `/home/delorenj/code/mobile-deploy-hub-mobi-7/_bmad/render/bmad-build/mobile-deploy-hub-mobi-7-41c15a6ed91f/323539fea7c8fc3e9557/workflow.md` (3980 bytes).
- The owner's fresh-proof workflow exists and was read without altering its protected worktree:
  `/home/delorenj/code/mobile-deploy-hub-mobi-7/.worktrees/PJAN-166-setup-proof/_bmad/render/bmad-build/pjan-166-setup-proof-97581853f432/7468746b37b7184d05f9/workflow.md` (4218 bytes). Its successful render is owner evidence; this worker did not rerun a writing renderer in the protected worktree.
- The old proof workflow retains historical g33 instructions. Current recovery config has the tracked g33 retirement from main; its regenerated workflow has no obsolete preflight. No cross-repo setup repair was attempted.

## Confirmed SPEC findings and corrections

- **F1/P1:** Existing lock/Queue/Reservation and managed-emulator readers now accept an optional `onReadError` observer, propagated by `statusView`. Normal `ENOENT` absence/races stay empty; non-ENOENT read failures, bad JSON and invalid record shapes emit bounded source/error/lock diagnostics. No second parser/store was added. Snapshot aggregation reports `degraded: true`, `sources.status: unknown/partial-read-failure`, and unknown/unavailable dependent Resources, while retaining readable declarations, capacity and running inventory. Regression fixtures exercise ENOTDIR directories, EISDIR records, malformed JSON/array records and malformed lock/Reservation data; optional versus default status returns are deep-equal and nonempty scratch bytes/modes unchanged.
- **F2/P2:** The current iPad mapper applies only when the Resource id/lock/host/kind and UDID/model match the canonical seeded iPad. A second lane, same-identity alias or changed identity stays visible but unknown/unavailable with `unsupported-identity` and no observation timestamp. No fallback borrows status lock reachability after a failed/missing direct iPad read. The regression uses real `laneReachability` with an injected devicectl returning only the seeded iPad, not a fake mapper.
- **F3/P2:** Process inventory now reports optional bounded root-enumeration/per-PID read diagnostics, forwarded through the existing `statusView` observer. Root `ENOTDIR`, `EACCES` and missing-root failures become Unknown/degraded, not observed empty inventory. Readable Registry/capacity, managed records and unrelated ADB observations remain. Expected per-PID `ENOENT`/`ESRCH` races remain normal. Twenty new hermetic real-reader tests also audit the same gap across ownership/metadata, managed lifetimes and lock/Queue process identities, capacity fallback, Event Log-dependent ETA, repeated Registry reads and retiring declaration activity. Failed ownership/liveness becomes null rather than false proof; unreadable history nulls ETA/expected-end; failed capacity is null; unreadable retiring activity cannot prove a declaration hidden. Optional/default legacy values remain equal.
- **Q1/P2:** Added one query-owned supervisor that performs no authority reads. Its independent deadline and IPC-disconnect handler terminate only the reader group it just forked, preserving caller default signal semantics and custom handlers without adding caller process listeners. It reaps the reader before exiting and removes its reader reference after exit to avoid later PID reuse signals. Public normal settlement disconnects instead of killing the supervisor prematurely. Eight hermetic real-process cases cover actual CLI SIGTERM/SIGINT during Registry FIFO open, explicit library exit with three concurrent blocked reads and original handlers, a blocked library-caller event loop, immediate startup disconnect, early reader exit, and six concurrent success/timeout reads with unchanged listener identities.
- **Q2/P2:** Independent QUALITY on `166a1d50f6ebca495587a8d6c9de54fd602f58a3` reproduced two startup races: the new reader PID still exposed the supervisor cmdline, so an assertion inside the readiness predicate threw before exec. The test-only correction makes command/FIFO observations pending until both expected commands, worker `wait_for_partner`, matching start/parent and private process groups are established in the existing 1800 ms poll (10 ms cadence, no fixed startup sleep). Optional `/proc` text reads treat only ENOENT/ESRCH as pending; other errors still fail. Each test supplies a stable cleanup-record array: lineage/private-group identities are recorded before readiness text reads and survive timeout/exception, rather than becoming available only after a successful return. The same helper covers all CLI/library lifecycle cases (`belsky-doctrine`); no production redesign or authority changes.
- No changes to `docs/hub-api-contract.md`, frozen routes/fields, `hub-device.mjs`, policy, deploy or release source paths by this worker. Narrow diagnostics are opt-in and preserve default source return values; unrelated upstream workflow/release-note/capacity changes arrived only through the inspected main merges above.

## Seven acceptance criteria: implementation evidence

| AC | Evidence | Status at handoff |
|---|---|---|
| 1 — Pure read surface | `readFarmSnapshot` and `hub-farm-snapshot.mjs [--json]` have parity tests. Existing read-only `statusView`, Registry view/store and emulator inventory are reused; no mutating CLI verb is accepted. Scratch Registry/lock/queue/emulator/Event Log bytes and modes are hashed before/after. Existing CLI/status and Hub API compatibility suites pass unchanged. | Implemented; independent review pending. |
| 2 — Versioned inventory | `format: 1`; documented illustrative response and fixture tests for Android phones, a registered Android tablet with capability limits, existing `ios-lane`, Leases/job Holds/waiters/Reservations, declared emulator profiles/configured capacity versus managed records and running managed/foreign instances. Dedicated-QA identity redaction uses the service audience. Real mapper regression keeps unobserved lanes, aliases and mismatched seeded identities unknown (F2). | Corrected; fresh independent review pending. |
| 3 — Honest availability | Fixtures cover reachable/free, held, unauthorized, offline, absent, unknown and stale. Availability requires current reachable/free, no live waiter (including folded Pool member positions), and no blocking Reservation. Real lower-level lock/Queue/Reservation/managed-state failures (F1) and process-root `ENOTDIR`/`EACCES` plus the related source-health audit (F3) explicitly degrade dependent state, not healthy-empty. Readable Registry/capacity, process rows and unaffected observations remain. Failed capacity/ownership/liveness/ETA are not asserted as known. The iPad is bound to the mapper's exact identity (F2); unsupported/other-host observations are unknown. | Corrected; fresh independent review pending. |
| 4 — Bounded and isolated reads | Maximum production query deadline is 6000 ms. An authority-free supervisor now retains deadline/disconnect cleanup even when its caller exits or blocks (Q1). Actual CLI SIGTERM/SIGINT leave no live reader/supervisor and keep signal semantics; explicit library exit cleans three concurrent reader groups and preserves caller handlers. Startup disconnect, early exit, six concurrent success/timeouts, Registry/Claims FIFO partial results, real CLI deadline and stale exports all pass. Only query-created groups are signaled. | Corrected; fresh independent review pending. |
| 5 — Existing implementation reused | `claims.statusView`, `phonesOf`, `viewRecord`, `viewPools`, `readRegistry`, `hostPool`, `PROFILES` and existing process inventory remain authorities. Narrow opt-in reader diagnostics preserve existing return contracts; default/diagnosed status parity and frozen Hub API/Host Agent tests pass. Contract documentation states local-host-only live observation and unchanged transport; `/capacity` remains reserved, not a new route. | Corrected; fresh independent review pending. |
| 6 — Bloodbank contract only | `docs/device-farm-snapshot.md` defines non-routable request/result/failure payloads, payload request correlation, canonical CloudEvents metadata, `correlationid`/`causationid`, degraded/failure behavior and owner registration gates after reading Bloodbank naming and schemas. No locally invented publishable event type, subscription, direct interservice call or recurring schedule. | Implemented; schema/routing registration deliberately deferred to owner before activation. |
| 7 — Evidence and review | Node 24 hermetic tests use injected observations, fake ADB trap, managed/foreign process inventory, nonempty scratch state digests, a live unrelated sentinel, and real blocked-reader/CLI deadline checks. Relevant suites and the complete gate passed below. Branch publication is authorized; parent must attach exact-candidate independent spec and then quality verdicts to the ticket before landing. | Verification complete; **reviews/ticket links/landing still pending**. |

## Actual verification

Executed in `/home/delorenj/code/mobile-deploy-hub-mobi-7` on the Q2 test-corrected tree, still based on `166a1d50f6ebca495587a8d6c9de54fd602f58a3`. No new main merge or production-source changes:

1. Initial `mise x node@24 -- node --test --test-timeout=20000 tools/device/farm-lifecycle.test.mjs`
   - Exit **0**; **8/8** passed, zero failed/cancelled/skipped; **3844.644714 ms**.
2. **Sixteen consecutive standalone lifecycle repetitions**, each with the literal isolated command:
   `env -i PATH=/usr/bin:/bin HOME=/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch TMPDIR=/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch /home/delorenj/.local/share/mise/installs/node/24.15.0/bin/node --test --test-timeout=20000 tools/device/farm-lifecycle.test.mjs`
   - Every invocation exited **0**, **8/8** passed, zero failed/cancelled/skipped: **128 passes across 16 clean runs**, with no retries discarding a failed run. Duration range **3585.731282–3829.803652 ms**.
   - Logs (not tracked): `/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/mobi7-q2-lifecycle-repeat-{1..16}.log`. All sixteen footers were programmatically checked for tests/pass/fail/cancelled/skipped, not inferred from wrapper completion.
3. `mise x node@24 -- node --test --test-timeout=20000 tools/device/farm-lifecycle.test.mjs tools/device/farm-read-health.test.mjs tools/device/farm-snapshot.test.mjs tools/device/status-view.test.mjs tools/registry/view.test.mjs tools/hub-api/contract.test.mjs`
   - Exit **0**; **140/140** passed, zero failed/cancelled/skipped; **6935.52387 ms**.
   - Runtime output (not tracked): `/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/mobi7-q2-targeted.log`.
   - Actual CLI SIGTERM/SIGINT cleanup **12.6 / 13.3 ms**; sentinel survived. All eight lifecycle cases, 20 source-health cases, snapshot/F1/F2, legacy status, Registry and frozen Hub API/Host Agent compatibility tests passed.
4. `heavy mise run check`
   - Exit **0**; Node **v24.15.0**; actionlint passed; **2311/2311** passed, zero failed/cancelled/skipped; **152803.953182 ms**.
   - Full runtime output (not tracked): `/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/mobi7-q2-check.log`.
   - Full-gate CLI SIGTERM/SIGINT cleanup **22.8 / 25.3 ms**; sentinel survived.
5. `git diff --check` and exact-path staging checks
   - Exit **0**, no whitespace errors; correction path allowlist is only `tools/device/farm-lifecycle.test.mjs` and this document. All production source/contract files remain byte-identical to the published Q1 candidate. Only this evidence document changed after the Q2 full gate.

No failed or cancelled Q2 verification runs occurred. Repeated green runs are stability evidence, not proof of every OS interleaving and not independent review acceptance.

Historical gates: F3 `efb078fa5f109b9d934dfad6e6c548b700f8376e` had **132 targeted / 2268 full** but subsequently failed QUALITY Q1. Q1 `166a1d50f6ebca495587a8d6c9de54fd602f58a3` had **140 targeted / 2311 full** and fresh SPEC PASS; QUALITY confirmed Q1 fixed but reproduced Q2 in an initial targeted run and the first of twelve repetitions. Those earlier green worker gates did not refute Q2. Initial Q1 fixture issues (awaiting `close` after IPC disconnect and overstrict healthy-status assertion) were corrected before its published gates and remain historical, not Q2 failures.

## Review handoff and remaining boundaries

- Parent: review this exact candidate for specification compliance first, then quality. AC7 is not complete until both pass and the ticket links those verdicts. Do not infer a review from this implementation evidence.
- Do not land this branch until the parent instructs after both reviews. The worker has not moved/closed the ticket or published events.
- Bloodbank type/schema/routing/transport-size/redelivery/idempotency registration is a separate activation gate, not a live integration claim.
- Local CLI cannot assert the remote host's live state. Declarations remain visible with unknown remote observations; existing multi-host Hub API transport is unchanged.
- CodeGraph was unavailable because this worktree has no `.codegraph/` index; normal source reads/searches were used without initializing an index. This did not block implementation or verification.
- No real device observations, installs, leases, ADB state changes, service restarts, clocks, deploys or releases were performed. Protected setup-proof and concurrent MOBI-1/MOBI-22 work were not edited.
