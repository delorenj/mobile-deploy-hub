# MOBI-7 implementation review checkpoint

Status: **independent SPEC PASS then QUALITY PASS on exact `f7c361a8c7c60879cb95325375869017586f1377`; independent integration PASS (conditional) on `2e8e1dbfa5caf3fda91bf44a7094bf9b5d1f89a8`; controlled second-lease bind race reproduced against candidate and main; single post-attribution full gate PASS on `8666b4557286dbfcb019a443cc171632e752ef02` (2417/2417); ready for focused independent diagnostic/current-main verification; not landed**. Exact verdicts and evidence boundaries are preserved in [the ordered review record](https://github.com/delorenj/mobile-deploy-hub/blob/mobi-7/docs/mobi-7-reviews.md). Q1 and Q2 remain independently resolved. Snapshot production code is unchanged. The diagnostic slice changes only two emulator test/fixture paths and two owned evidence documents; this final receipt update changes evidence only. Upstream code arrives through inspected automatic normal merges only. The parent owns ticket links and final main landing instruction. This checkpoint does not close MOBI-7, retroactively prove the old missing stderr, upgrade a prior review verdict, or claim live Holocene/Bloodbank integration.

Ticket: https://plane.delo.sh/33god/browse/MOBI-7/

## Candidate and scope

- Reused `/home/delorenj/code/mobile-deploy-hub-mobi-7`, branch `mobi-7`; no new implementation worktree.
- Original recovery base: `da61ca1f775cafcf8f2348e1087d73ee64a63138`.
- Normal merge initially fast-forwarded from that recovery base to `aea958b613fab6cbbda7ec25e6b0d23dbd4ddc06`.
- Main advanced during implementation. After inspecting its nine-path diff, a second `git merge --no-edit main` fast-forwarded **only the implementation branch** to `0829191c86aed800c5c5dc417efeb450949e6cb4`. During F3 correction, main advanced to `fa8b838637644471cf043d1fdd07c068563960c1`; its four-path workflow/operator diff was inspected and normal-merged **into `mobi-7` only** as `8dd16002d87b721dd3a8ac2297c74d1a233c671e`. These upstream changes were not authored by this worker. No main checkout edit or feature landing occurred.
- During Q1 correction, inspected main's 19-path release-notes and capacity-sample advancement, then normal-merged main `9285df40dbca45026fdb53d21854b4ab69d9cf62` into `mobi-7` as `1149c858ec8b99d223b21069267cf2199c496246`. Those upstream changes are not Q1-owned edits. Gates below ran after that merge. Later main advancement is not claimed as tested by this checkpoint.
- Q2 correction starts from published `166a1d50f6ebca495587a8d6c9de54fd602f58a3` and makes **no new main merge**. Incorporated/tested main remains `9285df40dbca45026fdb53d21854b4ab69d9cf62`; later local main `6ebb67379cba7e6d76979b0526ce910dd287733b` was observed read-only, not incorporated or claimed tested. Q2-owned paths are only `tools/device/farm-lifecycle.test.mjs` and this document.
- Reviewed implementation/test candidate: [`f7c361a8c7c60879cb95325375869017586f1377`](https://github.com/delorenj/mobile-deploy-hub/commit/f7c361a8c7c60879cb95325375869017586f1377). Both ordered independent verdicts bind to that exact SHA. Later delivery records, upstream merges and the test-only emulator diagnostic slice below are attributed separately, not substituted for the originally reviewed artifact.
- Independent verdicts and evidence attribution: [SPEC PASS then QUALITY PASS](https://github.com/delorenj/mobile-deploy-hub/blob/mobi-7/docs/mobi-7-reviews.md).
- Owned paths only:
  - `tools/device/farm-snapshot.mjs`
  - `tools/device/farm-snapshot-worker.mjs`
  - `tools/device/farm-snapshot-supervisor.mjs` (Q1 query-owned lifecycle supervisor; no authority reads).
  - `tools/device/farm-lifecycle.test.mjs` (eight real-process lifecycle cases).
  - `tools/device/hub-farm-snapshot.mjs`
  - `tools/device/farm-snapshot.test.mjs`
  - `docs/device-farm-snapshot.md`
  - `docs/mobi-7-implementation-evidence.md`
  - `docs/mobi-7-reviews.md` (delivery-only preservation of ordered exact-candidate verdicts).
  - `tools/device/farm-read-health.test.mjs` (20 additional real-reader source-health cases).
  - `tools/device/emulator.test.mjs`, `tools/device/emulator-fixtures.mjs` (post-integration diagnostic-only test/fake slice; not snapshot production changes).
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
| 1 — Pure read surface | `readFarmSnapshot` and `hub-farm-snapshot.mjs [--json]` have parity tests. Existing read-only `statusView`, Registry view/store and emulator inventory are reused; no mutating CLI verb is accepted. Scratch Registry/lock/queue/emulator/Event Log bytes and modes are hashed before/after. Existing CLI/status and Hub API compatibility suites pass unchanged. | Implemented; independent SPEC PASS, then QUALITY PASS on F7C361A. |
| 2 — Versioned inventory | `format: 1`; documented illustrative response and fixture tests for Android phones, a registered Android tablet with capability limits, existing `ios-lane`, Leases/job Holds/waiters/Reservations, declared emulator profiles/configured capacity versus managed records and running managed/foreign instances. Dedicated-QA identity redaction uses the service audience. Real mapper regression keeps unobserved lanes, aliases and mismatched seeded identities unknown (F2). | Corrected; independent SPEC PASS, then QUALITY PASS on F7C361A. |
| 3 — Honest availability | Fixtures cover reachable/free, held, unauthorized, offline, absent, unknown and stale. Availability requires current reachable/free, no live waiter (including folded Pool member positions), and no blocking Reservation. Real lower-level lock/Queue/Reservation/managed-state failures (F1) and process-root `ENOTDIR`/`EACCES` plus the related source-health audit (F3) explicitly degrade dependent state, not healthy-empty. Readable Registry/capacity, process rows and unaffected observations remain. Failed capacity/ownership/liveness/ETA are not asserted as known. The iPad is bound to the mapper's exact identity (F2); unsupported/other-host observations are unknown. | Corrected; independent SPEC PASS, then QUALITY PASS on F7C361A. |
| 4 — Bounded and isolated reads | Maximum production query deadline is 6000 ms. An authority-free supervisor now retains deadline/disconnect cleanup even when its caller exits or blocks (Q1). Actual CLI SIGTERM/SIGINT leave no live reader/supervisor and keep signal semantics; explicit library exit cleans three concurrent reader groups and preserves caller handlers. Startup disconnect, early exit, six concurrent success/timeouts, Registry/Claims FIFO partial results, real CLI deadline and stale exports all pass. Only query-created groups are signaled. | Corrected; independent SPEC PASS, then QUALITY PASS on F7C361A. |
| 5 — Existing implementation reused | `claims.statusView`, `phonesOf`, `viewRecord`, `viewPools`, `readRegistry`, `hostPool`, `PROFILES` and existing process inventory remain authorities. Narrow opt-in reader diagnostics preserve existing return contracts; default/diagnosed status parity and frozen Hub API/Host Agent tests pass. The snapshot adds no route. Upstream Story 12.5 subsequently adds the independent `/capacity` route to contract 1 through the merge below; that is not a MOBI-7 implementation change. | Independent SPEC/QUALITY PASS on F7C361A; integration PASS (conditional) on 2E8E1DB; full 2417/2417 gate on integrated 8666B455; focused diagnostic/12.6 verification pending. |
| 6 — Bloodbank contract only | `docs/device-farm-snapshot.md` defines non-routable request/result/failure payloads, payload request correlation, canonical CloudEvents metadata, `correlationid`/`causationid`, degraded/failure behavior and owner registration gates after reading Bloodbank naming and schemas. No locally invented publishable event type, subscription, direct interservice call or recurring schedule. | Accepted by both independent reviews; Bloodbank-owned registration remains deliberately deferred before activation. |
| 7 — Evidence and review | Node 24 hermetic tests use injected observations, fake ADB trap, managed/foreign process inventory, nonempty scratch state digests, a live unrelated sentinel, and real blocked-reader/CLI deadline checks. Relevant suites and the complete gate passed below. Branch publication is authorized; parent must attach exact-candidate independent spec and then quality verdicts to the ticket before landing. | Ordered SPEC/QUALITY complete; conditional integration verdict preserved; controlled second-lease EADDRINUSE proof on candidate/main, 2/2 targeted and 2417/2417 integrated gate passed. Focused independent diagnostic/current-main verification, ticket links and final landing remain pending. |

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

## Historical delivery checkpoint — 2026-11-29 (before explicit local-main incorporation)

The remote/local-tip blocker in this subsection was subsequently resolved by the explicit incorporation instruction and the actual merge recorded below. Its earlier gate is not relabelled as an integrated-candidate pass.

### Exact review acceptance

The independent [SPEC PASS followed by QUALITY PASS](https://github.com/delorenj/mobile-deploy-hub/blob/mobi-7/docs/mobi-7-reviews.md) bind to [F7C361A](https://github.com/delorenj/mobile-deploy-hub/commit/f7c361a8c7c60879cb95325375869017586f1377). The delivery worker read both reports and reverified their SHA-256 values. SPEC freshly ran eight lifecycle invocations (**64/64**); QUALITY then freshly ran sixteen (**128/128**). Unchanged source/authority proofs and worker **140 targeted / 2311 full** execution are attributed separately in that record, not fabricated as independent full reruns.

### Live ticket and required pull

- Read-only `px --workspace 33god --board 35ca538a-5ddf-4ea9-a832-dad0f3a7992a show MOBI-7 --json`: exit **0**. Ticket remained **In Progress**, updated `2026-11-28T23:16:45.268045-05:00`, labels `lifecycle:triaged`, `agent:working`, `device-broker`, four comments. Identity, board/workspace, state, update timestamp, labels, assignees, description and comments matched the parent's prelanding snapshot. No current hold/human/review label appeared. No board mutation was performed.
- Required `git pull --no-rebase origin main`, executed **inside the owned `mobi-7` worktree**, exited **0** with **`Already up to date.`** Fetched/remote main was `87fb203dd61be940497c516c1b94e3f5cc6952bb`, already an ancestor of F7C361A. No merge, conflict, source change or incorporated-upstream delta resulted.
- The parent's named local main is instead **`64331cb4ed4ee46b05229d4571f2f8abcbac92ad`**, clean and **eight commits ahead of origin/main**. Feature/local-main divergence was `7 / 6` before this evidence commit; their merge base is `9285df40dbca45026fdb53d21854b4ab69d9cf62`.
- Consequently this is **not a claim that local main 64331CB has been integrated or accepted**. The remote-only instruction did not bring in that tip. The parent must publish the intended main, or explicitly direct incorporation of the local tip, before its integrated gate/compatibility checkpoint can be produced. No source repair or final-main merge was attempted.

### Inspected but not incorporated upstream delta

Local main 64331CB versus incorporated main 9285DF4 contains six newer commits (three implementation/merge pairs for stories 12-2, 12-3 and 12-4), **10 paths / 2547 insertions / 12 deletions**. These are semantic capacity-fold/Registry-model changes plus tests and planning records, not MOBI-7-authored edits:

- `_bmad-output/implementation-artifacts/spec-12-2-the-fold-advances-on-request-and-never-blocks-the-loop.md`
- `_bmad-output/implementation-artifacts/spec-12-3-the-replay-is-bounded-deterministic-and-honest-about-its-range.md`
- `_bmad-output/implementation-artifacts/spec-12-4-the-modelled-number-appears-only-where-it-is-valid.md`
- `_bmad-output/implementation-artifacts/sprint-status.yaml`
- `tools/hub-api/capacity-fold-reader.test.mjs`
- `tools/hub-api/capacity-fold-timing.test.mjs`
- `tools/hub-api/capacity-fold.mjs`
- `tools/registry/capacity.mjs`
- `tools/registry/capacity.test.mjs`
- `tools/thresholds.test.mjs`

The source delta was read without editing it. Compatibility validation must bind to the future actual integration candidate; the old reviews are not extended to these unincorporated changes.

### Fresh delivery execution and issues

All production and test paths remained byte-identical to F7C361A; only this document and `docs/mobi-7-reviews.md` changed. Final proof:

- `heavy env TMPDIR=/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch mise run check`: exit **0**, Node **v24.15.0**, actionlint passed, **2311/2311**, zero failures/cancellations/skips/todo, **152811.024386 ms**. Real CLI SIGTERM/SIGINT cleanup **21.6 / 14.1 ms**, sentinel survived. This proves the actual remote-main-compatible tree, **not** local main 64331CB integration.
- Log and actual exit receipt (untracked scratch only): `mobi7-delivery-final-check.log` and `mobi7-delivery-final-check.exit` (`0`).
- `git diff --check`: exit **0**. Exclusion-pathspec diff against F7C361A: exit **0** for every tracked path except the two owned evidence documents. No source/test delta hidden in the checkpoint.
- Two earlier full-gate attempts were **not passes**. The first timed out at the tool's 300-second bound (exit **124**); the second was explicitly stopped after the same unchanged legacy `tools/device/emulator.test.mjs` stalled, leaving one test-owned `setInterval` sleeper. Its wrapper returned **1**, with SIGTERM/interrupted-test output, not a green test footer. The runner group's PID/start identity and the sleeper's exact child lineage were recorded before stopping only those test-created processes; no discovered managed/foreign process was signaled.
- Attribution: `heavy env TMPDIR=/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch mise x node@24 -- node --test --test-timeout=20000 tools/device/emulator.test.mjs` exited **0**, **30/30**, zero failures/cancellations/skips, **33058.464374 ms**. The subsequent complete gate above passed with the explicit scratch TMPDIR. Earlier attempts inherited `/home/delorenj/.claude/tmp` through the shell environment. That is an observed environment difference, **not a proven root cause**. No legacy-test/source changes were made.

## Local-main integration checkpoint — 2026-11-29

### Actual merge and source identity

The parent explicitly directed incorporation of local `main` with `git merge main --no-edit` in the existing `mobi-7` worktree, without landing or publishing standalone main. The initial clean preflight saw the named `64331cb4ed4ee46b05229d4571f2f8abcbac92ad`. Before mutation its tip advanced to **`f1e133b8df0cf3919e5c98bff069e39eaf33e119`**. The guarded command stopped before merging the old assumption (exit 1, no merge state or files changed). The additional Story 12.5 two-commit/16-path delta was inspected, then the current tip was incorporated as authorized.

- `git merge main --no-edit`: exit **0**, normal `ort` merge, **no conflicts**. Merge/source candidate: [`be1a8289dc99d2f9b9a34abfecd4a8c4cc4350e9`](https://github.com/delorenj/mobile-deploy-hub/commit/be1a8289dc99d2f9b9a34abfecd4a8c4cc4350e9), parents `23c98ba5e5ee7b17d5edf995fb035acbc5c308e8` and `f1e133b8df0cf3919e5c98bff069e39eaf33e119`.
- The latter includes the requested `64331cb` plus Story 12.5 (`798c958b7a0f82364772738ffb81069e53e1768a` and its main merge). Main was clean and ten commits ahead of origin at incorporation; its checkout/ref were not edited or pushed by this worker.
- Merge delta against the feature parent: **22 paths, 3768 insertions, 54 deletions** (eight newer commits/four story implementation/merge pairs relative to incorporated main `9285df4`). These changes are owned upstream, not manual MOBI-7 edits.
- Exact-path `git diff --quiet F7C361A BE1A828 -- <all MOBI-7-owned source/test/contract-doc paths>`: exit **0**. All original owned production/test files and `docs/device-farm-snapshot.md` remain byte-identical to the accepted candidate.
- Exact-path comparison of all 22 incoming paths against upstream `f1e133b`: exit **0**. No conflict resolution or manual change of upstream source/tests/contracts/planning records occurred. `git diff --check`: exit **0**.
- This evidence update is the **only manual file edit** in this integration slice. The final evidence commit has the same production/test tree as tested merge BE1A828; its exact SHA is handed back separately.

### Incoming upstream delta for narrow compatibility review

Stories 12.2–12.4 add request-driven incremental capacity folding/cache, bounded deterministic replay, and a modelled number only where valid. Story 12.5 additionally activates `GET /capacity` as an **additive Hub-API-only contract-1 route** (Host Agent still 404), adds its answer glue/series/flags/async estimator turn seam, exports `timeOf`, and advances the frozen contract/tests. Therefore the earlier statement that `/capacity` was reserved is historical; MOBI-7 itself still adds no HTTP route. The incoming files, all retained exactly from upstream, are:

- `_bmad-output/implementation-artifacts/deferred-work.md`
- `_bmad-output/implementation-artifacts/spec-12-2-the-fold-advances-on-request-and-never-blocks-the-loop.md`
- `_bmad-output/implementation-artifacts/spec-12-3-the-replay-is-bounded-deterministic-and-honest-about-its-range.md`
- `_bmad-output/implementation-artifacts/spec-12-4-the-modelled-number-appears-only-where-it-is-valid.md`
- `_bmad-output/implementation-artifacts/spec-12-5-get-capacity-is-one-additive-route-of-contract-1.md`
- `_bmad-output/implementation-artifacts/sprint-status.yaml`
- `docs/hub-api-contract.md`
- `tools/host-agent/server.test.mjs`
- `tools/hub-api/capacity-answer.mjs`
- `tools/hub-api/capacity-answer.test.mjs`
- `tools/hub-api/capacity-fold-reader.test.mjs`
- `tools/hub-api/capacity-fold-timing.test.mjs`
- `tools/hub-api/capacity-fold.mjs`
- `tools/hub-api/contract-freeze.json`
- `tools/hub-api/contract.test.mjs`
- `tools/hub-api/leak.test.mjs`
- `tools/hub-api/routes.mjs`
- `tools/hub-api/server.mjs`
- `tools/registry/capacity.mjs`
- `tools/registry/capacity.test.mjs`
- `tools/registry/history.mjs`
- `tools/thresholds.test.mjs`

Narrow review should validate this integration delta against the already accepted snapshot/optional-reader-diagnostic behavior, including the changed contract-1 floor. The original ordered reviews bind to F7C361A, not to BE1A828 or this upstream work. No new review verdict is asserted here.

### One actual integrated full gate — FAILED, not stalled or retried

Executed once on merge BE1A828:

`heavy env TMPDIR=/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch mise run check`

- Actual command/exit receipt: **1**. Node **v24.15.0**, actionlint **passed**; complete test footer: **2406 tests, 2405 pass, 1 fail, 0 cancelled, 0 skipped, 0 todo**, **153011.577743 ms**. This is a completed **failed** gate, not a green gate or an inferred wrapper result.
- Sole failure: `tools/device/emulator.test.mjs:641:1`, “release emulator never takes an empty or malformed id, and a bare `release emulator` means $HUB_LEASE_ID, never the s26.” At **line 646**, the second fake `lease emulator` result was **1**, expected **0** (`AssertionError [ERR_ASSERTION]`). The assertion does not print its stderr, so its underlying cause is **not established** by this log.
- The failing file, `tools/device/emulator.mjs`, and `tools/device/emulator-fixtures.mjs` are each byte-identical to F7C361A (`git diff --quiet` exits **0**). This is unchanged-code attribution, **not proof that the failure is unrelated or pre-existing**; the integrated full-gate acceptance remains blocked.
- The snapshot/lifecycle/source-health and changed contract/capacity cases ran in the same complete gate without an additional failure. Observed CLI SIGTERM/SIGINT query-owned cleanup **95.7 / 24.0 ms**; unrelated sentinel survived. These successes do not override the sole failed test.
- Raw runtime output/exit receipt remain **untracked scratch only**: `mobi7-integrated-be1a828-check.log` and `mobi7-integrated-be1a828-check.exit` (`1`). No broad retry, standalone rerun, source/test repair, or manufactured pass followed this result, per the parent's verification budget.

## Review handoff and remaining boundaries

- Ordered exact-candidate SPEC and QUALITY reviews are complete. Parent still owns attaching the published verdict/execution links to MOBI-7; no ticket mutation or closure occurred here.
- Preserve `origin/mobi-7`. The single post-attribution gate is now green on integrated 8666B455. The original integration verdict remains conditional and exact-2E8E1DB-bound; final focused verification must cover only the later diagnostic test slice plus incoming Story 12.6. No final-main merge/push until the parent instructs landing after that verification. No standalone main publication occurred.
- Bloodbank type/schema/routing/transport-size/redelivery/idempotency registration is a separate activation gate, not a live integration claim.
- Local CLI cannot assert the remote host's live state. Declarations remain visible with unknown remote observations; existing multi-host Hub API transport is unchanged.
- CodeGraph was unavailable because this worktree has no `.codegraph/` index; normal source reads/searches were used without initializing an index. This did not block implementation or verification.
- No real device observations, installs, leases, ADB state changes, service restarts, clocks, deploys or releases were performed. Protected setup-proof and concurrent MOBI-1/MOBI-22 work were not edited. The protected nested proof worktree must not be removed to force cleanup.

## Post-integration emulator diagnostic slice — 2026-11-29

The independent integration report on exact 2E8E1DB was read and its conditional verdict, **223/223** independent tests and limits copied into `docs/mobi-7-reviews.md`. It identifies no integration-correctness defect; it did not diagnose or green the old 2405/2406 gate. The parent requested actual second-lease attribution, observable stderr, a narrow in-scope correction only if justified, then one full gate rather than a blind retry.

### Attribution and reproducible mechanism

1. Added captured stderr to both previously silent fake-lease assertions (formerly lines 645/646). Isolated original case, explicit `env -i PATH=/usr/bin:/bin HOME=<profile scratch> TMPDIR=<profile scratch>`, Node **24.15.0**, `node --test --test-timeout=20000 --test-name-pattern='^release emulator never takes an empty or malformed id' tools/device/emulator.test.mjs`: exit **0**, **1/1**, **1337.249867 ms**. The failure is not reproduced by an isolated pass.
2. Bounded concurrent duplicate-case probe (at most three pairs, stop at first failure) failed in the **first pair**: one exit **0**, one exit **1**. The failing stderr named the fake adb server on port **25000** exiting with a bind-address/port tail. It failed on the first lease, so this pair alone did not establish second-lease attribution.
3. Controlled **second-lease** proof imported the actual fixture separately from candidate `/home/delorenj/code/mobile-deploy-hub-mobi-7` and read-only main `/home/delorenj/code/mobile-deploy-hub`. For each tree, two isolated scratch fixtures first obtained a successful lease each. A bounded scratch-only avdmanager barrier then let both second claims select before either fake server bound. Both chose the same port; after release of the barrier, exactly one second result was **0** and one **1**. The scratch fake's error observer captured **`EADDRINUSE`, `syscall: listen`, `address: 127.0.0.1`** for the losing second lease. Candidate chose **25044 / 25044**; main chose **25047 / 25047**. Entire controlled probe exited **0**, with all these assertions satisfied. All test-created fakes were cleaned by their private fixture; no managed/foreign process or real ADB was touched. Main source/worktree was only imported/read, not edited.
4. Source mechanism: fixture stores/leases are separate, but all copies use fixed adb range `25000-25099`; production `claim()` checks host ports then records under its selected lock root, and fake adb binds only after avdmanager. Across separate lock roots the check-to-bind gap permits the collision. This exact class exists on current main as well as the feature. `git diff --quiet F7C361A 2E8E1DB -- emulator.{mjs,test.mjs} emulator-fixtures.mjs` exited **0**; the newer-main advancement also leaves those files and Claims unchanged.

**Honesty boundary:** the old 2405/2406 gate discarded lease stderr. Its precise failed invocation cannot be retrospectively proven to be EADDRINUSE. The proof above establishes a concrete, controlled second-lease exit-1 mechanism on both trees, not a fabricated diagnosis of missing historical bytes. There is no demonstrated MOBI-7 production regression. No production allocator retry, alternate authority, new lock/store, or shared-host repair was added.

### Retained diagnostic changes and regression

Owned additional paths: `tools/device/emulator.test.mjs`, `tools/device/emulator-fixtures.mjs`. Only tests/fakes change: assertions print captured stderr; fake adb writes one compact `FAKE_ADB_LISTEN_FAILED <code> <syscall> <address:port>` line before exit 1 so canonical log tailing retains the reason. A deterministic test obtains the first lease, pauses only its scratch avdmanager after the second claim, binds that selected loopback port with a test-owned `net.Server`, and resumes. It asserts second result **1** with **EADDRINUSE**, first record and every lifetime unchanged, failed second record removed, and eventual first release/clean fixture. No retry or successful exit is substituted for a failed acquisition.

Targeted command: the same isolated Node invocation with `--test-name-pattern='^(release emulator never takes|a fake adb bind collision)'`. Exit **0**, **2/2**, zero fail/cancelled/skipped, **2261.708388 ms**. `git diff --check` exit **0**. Logs/receipts/probe JSON remain untracked in profile scratch (`mobi7-emulator646-*`); none is added to Git.

### Current-main compatibility scope before the one full gate

Current main advanced to **`1ce3036d0232f208c40098cbe23e8b20f51b64c9`** (Story 12.6 implementation `2e9d45206e0a68d830377e543857a5006fe59044` plus its normal merge). The five-path delta from F1E133B was read: `tools/device/hub-device.mjs` adds the independent `capacity` verb/parser flags/output and HUB_API_ERROR reporting; new `tools/device/capacity-cli.test.mjs`; README and two story records. It does not modify Claims/status or emulator provisioning. README's old P3 wording is already corrected by that upstream owner; this worker does not edit it. The inspected five-path delta was incorporated by normal merge in the owned branch before the one post-attribution full gate, without changing upstream paths manually. No repeated main chasing or main landing is authorized in this slice.

### Exact published diagnostic/integration candidate and completed gate

- Diagnostic commit: [`36dccb6154ee94dd92a4776d277d682d3fb40873`](https://github.com/delorenj/mobile-deploy-hub/commit/36dccb6154ee94dd92a4776d277d682d3fb40873), parent 2E8E1DB. Exactly four manual paths: two emulator test/fake paths and the two evidence/review documents. `git add -- <four paths>` and `git commit --only -- <four paths>` used; no broad staging.
- Inspected normal `git merge main --no-edit`: exit **0**, `ort`, no conflicts. Tested merge [`8666b4557286dbfcb019a443cc171632e752ef02`](https://github.com/delorenj/mobile-deploy-hub/commit/8666b4557286dbfcb019a443cc171632e752ef02) has parents `36dccb6154ee94dd92a4776d277d682d3fb40873` and `1ce3036d0232f208c40098cbe23e8b20f51b64c9`. `git push origin mobi-7`: exit **0**; `git ls-remote` read back exact `8666b455…`. Main was not landed, changed or pushed by this worker.
- All five incoming paths are byte-identical to main 1CE3036 (exact-path diff exit **0**); all accepted MOBI-7 production, snapshot/lifecycle/read-health tests and snapshot contract document remain byte-identical to F7C361A (exact-path diff exit **0**). The two additional emulator test/fake diagnostic files are explicitly not included in that unchanged claim. Main remained 1CE3036 at final compatibility inspection; no further merge was necessary.
- **One** post-attribution full command, on clean exact 8666B455:
  `heavy env TMPDIR=/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch mise run check`
- Actual `.exit` receipt **0**, complete log footer verified: Node **v24.15.0**, actionlint **passed**, **2417 tests / 2417 pass / 0 fail / 0 cancelled / 0 skipped / 0 todo**, **152858.634922 ms**. The former failing case passed (**1844.313999 ms**); deterministic second-lease collision/first-lease-preservation case passed (**1707.044625 ms**). The eleven-test increase from the old 2406 gate is the ten upstream capacity-CLI tests plus one owned diagnostic regression, not skipped or replaced tests. No broad retry was made after this gate.
- Raw log and receipt stay untracked in profile scratch: `mobi7-post-attribution-8666b45-check.log` / `.exit`. Log SHA-256 **`b4b9023ee11d0bfe94197f282b99dca863f9088c2a6c3067389c5e41df7f7a87`**; receipt SHA-256 **`9a271f2a916b0b6ee6cecb2426f0b3206ef074578be55d9bc94f6f3fe3ab86aa`**. Controlled proof JSON SHA-256 **`43cbdc6ef928a2b0befe700593d196ec511f6bf429b70ca3fbcc856d3f1305c0`**.
- Final checkpoint child changes only this document and the owned review record. Its exact SHA is supplied in the handoff; its runnable/source/test tree is identical to tested 8666B455. Documentation-only receipt changes do not justify another broad gate.

**Historical handoff at 4ABFA36:** focused independent verification of the diagnostic slice/current-main incorporation was next; it has since passed as recorded below. The old failure's missing stderr remains historically unprovable, and the old red result stays recorded rather than rewritten. Original independent verdicts are not silently upgraded to another candidate.

## Final accepted review and normal landing verification — 2026-11-29

### Independent verdict and authority

The complete final focused QUALITY/integration report accepts exact [`4abfa3605f4d3190dba8d14a8a89cad799fea072`](https://github.com/delorenj/mobile-deploy-hub/commit/4abfa3605f4d3190dba8d14a8a89cad799fea072), with no actionable finding, **12/12** fresh independent tests, inspected raw worker receipt **0** / **2417/2417**, and the whole-tree evidence-only predicate verified. Report SHA-256 **`609de95bfaff1f70297917b47e00273a3b3bc9157bcc0aa01daddafc56d0f047`**; exact verdict and independent-versus-worker attribution are preserved in [the review record](https://github.com/delorenj/mobile-deploy-hub/blob/mobi-7/docs/mobi-7-reviews.md). The report does not silently accept later upstream source.

The user explicitly instructed the delivery worker to perform ordinary landing under standing authority after normal integration checks; the parent PM is not a second merge approver. Read-only `px --workspace 33god --board 35ca538a-5ddf-4ea9-a832-dad0f3a7992a show MOBI-7 --json` exited **0** before integration and before publication. Both fresh snapshots show In Progress, `lifecycle:triaged`, `agent:working`, `device-broker`, unchanged November comments, and no active hold/needs-input/blocked label or new stop instruction. No board mutation was made; the parent owns linking the published evidence to the ticket.

### Inspected incoming main and exact candidate

- Local main was **`513d13fa5778646065a8bfe5be912c543f299464`**. Its complete Story 12.7 delta from incorporated 1CE3036 was read: `.bmad-loop/operator/12-7-ship-the-capacity-release.json`, `README.md`, story specification, sprint status, `docs/hub-releases.md`, `mise.toml`, `tools/ci/v11.test.mjs`, `tools/deploy-path.test.mjs`, `tools/hosts/smoke.mjs`, `tools/hosts/smoke.test.mjs`. The upstream story records implemented/reviewed completion; its parked release/install/live-smoke follow-ups were **not executed** here.
- Fetch discovered **`2e579df483a907da88781458f55f307ecc1cc868`**. Its actual additional one-path diff was read before integration: `.github/workflows/mobile-deploy.yml` changes only twelve existing inner `actions/hub@v1.2.64` refs to `@v1.2.65`, with no policy/source/command change. This worker made no manual workflow/release change.
- `git pull --no-rebase origin main` exited **0**, clean normal merge; `git merge main --no-edit` exited **0**, already up to date. Exact tested candidate **[`df1a4ae547c11eab89bee426489cddbcbf3ae44a`](https://github.com/delorenj/mobile-deploy-hub/commit/df1a4ae547c11eab89bee426489cddbcbf3ae44a)** has parents 4ABFA36 and 2E579DF. No conflict or semantic authority collision required resolution.
- All eleven incoming paths match upstream 2E579DF exactly (diff exit **0**). Reviewed MOBI source/authority/test/snapshot-contract paths match 4ABFA36 exactly (diff exit **0**); `git diff --check` exited **0**. Existing Hub/Host Agent contract 1 stays unchanged by MOBI-7; upstream capacity smoke/CLI behavior is not attributed to this implementation.

### Actual fresh execution on clean DF1A4AE

Node executable **`/home/delorenj/.local/share/mise/installs/node/24.15.0/bin/node`**, scratch HOME/TMPDIR and sanitized environment for targeted commands:

```sh
node --test --test-timeout=30000 \
  tools/hosts/smoke.test.mjs tools/deploy-path.test.mjs \
  tools/device/capacity-cli.test.mjs tools/hub-api/contract.test.mjs \
  tools/hub-api/leak.test.mjs tools/host-agent/server.test.mjs \
  tools/device/farm-snapshot.test.mjs tools/device/farm-read-health.test.mjs \
  tools/device/farm-lifecycle.test.mjs
node --test --test-timeout=30000 \
  --test-name-pattern='^the v1.2.65 release notes' tools/ci/v11.test.mjs
node --test --test-timeout=60000 \
  --test-name-pattern='^the gate decides the iPad lane' tools/ci/v11.test.mjs
heavy env TMPDIR=/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch mise run check
```

| Gate | Actual result | Duration |
|---|---|---|
| Boundary selection | **278/278**, exit **0** | **6951.007994 ms** |
| Changed release-note assertion | **1/1**, exit **0** | **57.065936 ms** |
| Isolated legacy iPad gate case | **1/1**, exit **0** | **54120.58042 ms** |
| Required full gate | Node **24.15.0**, actionlint passed, **2433/2433**, exit **0** | **152762.452288 ms** |

All four complete footers/actual `.exit` receipts were checked: zero fail/cancelled/skipped/todo. Full-gate iPad case: **54045.827652 ms**; original emulator release-ID case **1365.512417 ms**; retained deterministic second-lease/first-lifetime regression **996.430123 ms**. This was one normal full gate after the new runnable upstream integration, not a retry of the earlier accepted tree.

**Interrupted targeted attempt, not a pass:** the initial combined selection also included all `v11.test.mjs` cases, with an inappropriate 30-second per-test limit and a 120-second foreground tool limit. The iPad case timed out at **30002.033685 ms**; the tool returned **124** before a full footer/exit receipt was written. The isolated same case passed with a 60-second test limit, and it also passed in the normal full gate. No source change, relaxed expectation or fabricated receipt was substituted. The interrupted attempt remains in scratch as `mobi7-final-df1a4ae-targeted.log`, without a `.exit` artifact.

Raw logs and receipts stay untracked in profile scratch: `mobi7-final-df1a4ae-{boundary,release-notes,ipad-attribution,check}.{log,exit}`. SHA-256 of full log **`6194f3e2f2dcdad909ddebb0c02f470730ec7d209860b6ec94db4b3c64783320`**; full receipt **`9a271f2a916b0b6ee6cecb2426f0b3206ef074578be55d9bc94f6f3fe3ab86aa`**. Boundary log **`7fae9b96ad3c432e4028467f60c704c94ea88031660253dd136e47f5b7939b27`**; release-note log **`d1bc1728b85ea07d87ccd5185a27cbc64829f9d760429daf334a6bf29aacfbd5`**; isolated-iPad log **`9315aa9e2c4910769e800695165b0cff908ea722e904bc35210594c93ee45d0d`**.

### Evidence-only delivery predicate and preservation

The final documentation child must retain **every tracked path** from tested DF1A4AE except exactly these two evidence Markdown files:

```sh
git diff --exit-code df1a4ae547c11eab89bee426489cddbcbf3ae44a -- . \
  ':(top,exclude)docs/mobi-7-implementation-evidence.md' \
  ':(top,exclude)docs/mobi-7-reviews.md'
git diff --check
```

The source-review carry-forward still binds to its exact reviewed files; this predicate applies the **new actual worker integration gate**, not a claim that the independent review accepted Story 12.7. No additional source/config/test edits or broad gate are needed for truthful evidence-only text. The delivery handoff supplies the final commit, predicate results, main/remote readback and scoped status after landing.

Only the two owned evidence documents are manually changed in this landing slice, using explicit path staging/`git commit --only`. The shared main checkout and all unrelated work remain preserved. The registered nested `PJAN-166-setup-proof` worktree is inside the owned worktree directory: cleanup must retain that directory/branch if removal could disturb the proof; no recursive/forced removal is permitted. No board write, live device/ADB operation, event publication, daemon/clock deployment, hub release or app deploy is part of this delivery.
