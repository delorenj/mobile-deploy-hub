# MOBI-7 implementation review checkpoint

Status: **ready for independent specification review, then independent quality review; not accepted or landed**. The parent PM owns those reviews, ticket evidence links and final landing. This checkpoint does not close MOBI-7 or claim live Holocene/Bloodbank integration.

Ticket: https://plane.delo.sh/33god/browse/MOBI-7/

## Candidate and scope

- Reused `/home/delorenj/code/mobile-deploy-hub-mobi-7`, branch `mobi-7`; no new implementation worktree.
- Original recovery base: `da61ca1f775cafcf8f2348e1087d73ee64a63138`.
- Normal merge initially fast-forwarded from that recovery base to `aea958b613fab6cbbda7ec25e6b0d23dbd4ddc06`.
- Main advanced during implementation. After inspecting its nine-path diff, a second `git merge --no-edit main` fast-forwarded **only the implementation branch** to `0829191c86aed800c5c5dc417efeb450949e6cb4`. Its upstream lock-root and status-test changes were not authored by this worker. No main checkout edit or feature landing occurred.
- Candidate identity is the commit containing this document; obtain it with `git log -1 --format=%H -- docs/mobi-7-implementation-evidence.md`. The implementation handoff also supplies the exact full commit and remote readback.
- Owned paths only:
  - `tools/device/farm-snapshot.mjs`
  - `tools/device/farm-snapshot-worker.mjs`
  - `tools/device/hub-farm-snapshot.mjs`
  - `tools/device/farm-snapshot.test.mjs`
  - `docs/device-farm-snapshot.md`
  - `docs/mobi-7-implementation-evidence.md`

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

## Seven acceptance criteria: implementation evidence

| AC | Evidence | Status at handoff |
|---|---|---|
| 1 — Pure read surface | `readFarmSnapshot` and `hub-farm-snapshot.mjs [--json]` have parity tests. Existing read-only `statusView`, Registry view/store and emulator inventory are reused; no mutating CLI verb is accepted. Scratch Registry/lock/queue/emulator/Event Log bytes and modes are hashed before/after. Existing CLI/status and Hub API compatibility suites pass unchanged. | Implemented; independent review pending. |
| 2 — Versioned inventory | `format: 1`; documented illustrative response and fixture tests for Android phones, a registered Android tablet with capability limits, existing `ios-lane`, Leases/job Holds/waiters/Reservations, declared emulator profiles/configured capacity versus managed records and running managed/foreign instances. Dedicated-QA identity redaction uses the service audience. | Implemented; independent review pending. |
| 3 — Honest availability | Fixtures cover reachable/free, held, unauthorized, offline, absent, unknown and stale. Availability requires current reachable/free, no live waiter (including folded Pool member positions), and no blocking Reservation. Registry missing/unreadable, policy failure, ADB failure and timeouts are explicit degradation. Documentation maps observation time to `reachability.checked_at`, age and stale without changing `/status`. iPad capability remains a declaration; Mac observation is devicectl only, other-host observation unknown. | Implemented; independent review pending. |
| 4 — Bounded and isolated reads | Maximum production query deadline is 6000 ms; disposable child/process-group containment also bounds synchronous filesystem hangs. Tests block Registry and Claims reads using scratch FIFOs, check real CLI self-exit, and preserve readable Registry/capacity on later Claims timeout. Stale lease/device/ADB and Node preload exports are removed before reads; injected-source tests verify isolation. | Implemented; independent review pending. |
| 5 — Existing implementation reused | `claims.statusView`, `phonesOf`, `viewRecord`, `viewPools`, `readRegistry`, `hostPool`, `PROFILES` and existing process inventory remain authorities. No existing implementation file or frozen contract is changed. Contract documentation states local-host-only live observation and unchanged Hub API/Host Agent transport; contract tests retain `/capacity` as reserved, not a new route. | Implemented; independent review pending. |
| 6 — Bloodbank contract only | `docs/device-farm-snapshot.md` defines non-routable request/result/failure payloads, payload request correlation, canonical CloudEvents metadata, `correlationid`/`causationid`, degraded/failure behavior and owner registration gates after reading Bloodbank naming and schemas. No locally invented publishable event type, subscription, direct interservice call or recurring schedule. | Implemented; schema/routing registration deliberately deferred to owner before activation. |
| 7 — Evidence and review | Node 24 hermetic tests use injected observations, fake ADB trap, managed/foreign process inventory, nonempty scratch state digests, a live unrelated sentinel, and real blocked-reader/CLI deadline checks. Relevant suites and the complete gate passed below. Branch publication is authorized; parent must attach exact-candidate independent spec and then quality verdicts to the ticket before landing. | Verification complete; **reviews/ticket links/landing still pending**. |

## Actual verification

Executed in `/home/delorenj/code/mobile-deploy-hub-mobi-7` on the final implementation based on `0829191c86aed800c5c5dc417efeb450949e6cb4`:

1. `mise x node@24 -- node --test tools/device/farm-snapshot.test.mjs tools/device/status-view.test.mjs tools/registry/view.test.mjs tools/hub-api/contract.test.mjs`
   - Exit **0**; **100 tests, 100 passed, 0 failed, 0 cancelled, 0 skipped**; duration **6903.804218 ms**.
   - Includes 17 new snapshot tests, existing status behavior, Registry visibility/redaction and frozen Hub API/Host Agent contract coverage.
   - The partial Claims FIFO test returned degraded while retaining revision 1, four declarations and configured capacity 2 (504.454894 ms). The blocked Registry/real CLI case passed (6242.612472 ms including both queries); CLI exited code 0 with no forced signal and explicit `farm-worker: timeout`.
2. `heavy mise run check`
   - Exit **0**; Node **v24.15.0**; actionlint passed; **2236 tests, 2236 passed, 0 failed, 0 cancelled, 0 skipped**; duration **153172.831718 ms**.
   - Full runtime output, deliberately not tracked: `/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/terminal-output/out-1795928732-494440-43e0.log`.
3. `git diff --check`
   - Exit **0**, no whitespace errors (also repeated after exact-path staging before commit).
4. `stat --format='%n %s bytes' <current-recovery-workflow> <owner-fresh-proof-workflow>`
   - Exit **0**; respectively **3980** and **4218** bytes as listed above.

Earlier green gates on older implementation/base revisions are superseded by these final runs. This evidence document was added afterward; no implementation or test behavior changed after the final gate.

## Review handoff and remaining boundaries

- Parent: review this exact candidate for specification compliance first, then quality. AC7 is not complete until both pass and the ticket links those verdicts. Do not infer a review from this implementation evidence.
- Do not land this branch until the parent instructs after both reviews. The worker has not moved/closed the ticket or published events.
- Bloodbank type/schema/routing/transport-size/redelivery/idempotency registration is a separate activation gate, not a live integration claim.
- Local CLI cannot assert the remote host's live state. Declarations remain visible with unknown remote observations; existing multi-host Hub API transport is unchanged.
- CodeGraph was unavailable because this worktree has no `.codegraph/` index; normal source reads/searches were used without initializing an index. This did not block implementation or verification.
- No real device observations, installs, leases, ADB state changes, service restarts, clocks, deploys or releases were performed. Protected setup-proof and concurrent MOBI-1/MOBI-22 work were not edited.
