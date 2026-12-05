# MOBI-11 — supervised recovery candidate checkpoint

The historical rejected-draft findings below remain the review baseline, not the status of the repaired worktree. In owned branch `mobi-11-recovery-20261205` at base checkpoint `3cd80d225cc0dd0cafb3b02099bb100ee5e79ead`, the worker repaired R1–R6 without changing policy or performing live operations. The first scoped candidate `572df75e38dcc7d787e27fa21850392d4864f673` changed `tools/ci/recovery.mjs`, `tools/testflight.mjs`, `tools/ci/recovery.test.mjs`, `SPEC.md`, `acceptance.md`, and this checkpoint. It required authenticated GitHub ZIP digests and a separately released executor, with an offline reviewed closure and a single Apple assignment strategy. The first candidate was rejected by independent review; its claims are not evidence of acceptance. Neither its fixtures nor the follow-up establish Tower's missing original artifacts; live eligibility remains blocked.

The prior R1–R6 rejection was followed by a second independent SPEC/quality rejection of source commit `572df75e38dcc7d787e27fa21850392d4864f673`. The second review reproduced seven defects through the actual CLI: conflicting gate build SHA, conflicting export build, invalid Mac store IPA and store/device aliasing, execution of an undeclared module from authenticated evidence, missing/failed original upload hook despite an upload-intent file, cross-train build-number ambiguity, and an incidental `EEXIST` on same-directory normal-lane retry. This follow-up source candidate repairs the bind against actual gate-before-bump receipt semantics, checks all present store export and Mac IPA identities, restricts adapter input to validated JSON data and declared ESM imports, requires the original successful upload/failed-assignment result, selects one exact Apple marketing train, and refuses ambiguous normal-lane retry with an actionable reconciliation error and zero repeat uploads. Hermetic actual-CLI regressions cover each case and both store layouts. `tools/ci/commands/ios.mjs` is now also an owned source change; the workflow artifact mapping remains unchanged. That follow-up was committed as `ccbbca966aa89dba4c22e39bc46f220bfe85ab66` and rejected again as described below.

Verification of the follow-up after edits: focused `tools/ci/recovery.test.mjs tools/ci/store.test.mjs tools/ci/ios-token.test.mjs` exited 0 (durable log `mobi-11-r2-focused-final.log`); `heavy mise run check` exited 0 with 2,614 passed, zero failed, two skipped in its main suite and a separate timing pass (durable log `mobi-11-r2-full-check.log`). Both logs are under `/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/`. Independent reviewer earlier reproduced an unchanged pending-fold test failure in `tools/hub-api/server.test.mjs:565`; the follow-up full gate passed without changes to that code, while the baseline-attribution question remains with the parent. No current failure should be hidden or misattributed to this recovery candidate. Source commit is not approval, release or historical eligibility. Parent retains board ownership. No push, merge, release, install, restart, deployment, Apple write, provider lookup, or historical recovery was performed. Tower's run `45499021259` still has zero retained Actions artifacts; do not substitute metadata or fabricated archive receipts. Revisit only if equivalent authenticated original evidence is located.

## Current follow-up: F1/F2 after ccbbca9 rejection

The next independent review confirmed the previous seven concrete repairs, but reproduced two new blocking bypasses with actual-CLI assignment POSTs:

- **F1:** authenticated JSON `code` fields became executable through `node:vm.runInNewContext`, `vm.compileFunction`, or `process.getBuiltinModule('vm')`. `--disallow-code-generation-from-strings` and import-resolution hooks alone did not constrain those routes. The follow-up narrows builtin imports to `node:fs`, `node:path`, `node:url`, replaces the global process with an immutable environment-only facade and console with log-only output, hides WebAssembly and retains string-generation restrictions. No VM/process/module/worker/inspector/native loader capability is part of the reviewed adapter protocol. These are bounded runtime restrictions, not an absolute hostile-JavaScript sandbox claim. Three actual-CLI regressions carry executable strings inside authenticated export JSON and refuse before any provider call; equivalent module/process/binding/eval/Function/async-Function/WebAssembly routes also refuse. A data-read/path/URL positive control and both store-layout positive controls pass.
- **F2:** a valid replacement manifest blob referenced by corrupt subtree bytes under the original tree object's filename was accepted while both commit SHAs stayed unchanged. The follow-up recomputes typed SHA-1 object IDs over raw commit/tree/blob bytes, follows each authenticated commit/root/subtree/leaf chain, derives source changes from authenticated recursive trees rather than a local Git diff, and authenticates trees and blobs again for disposable materialization. Real private fixture object-store corruption regressions cover the original commit, reviewed commit, root tree, and the reviewer's substituted-hook subtree; all refuse before adapter/provider execution. Existing corrupt-blob refusal remains covered.

Current verification (logs under `/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/`):

- `mobi-11-r3-boundary.log`: F1/F2 and store-layout actual-CLI controls, exit 0, 16/16 passed.
- `mobi-11-r3-focused-final.log`: recovery/store/token focused suite, exit 0, 106/106 passed.
- `mobi-11-r3-full-check.log`: one `heavy mise run check`, exit 0; actionlint, main suite 2,629 passed / 0 failed / 2 skipped; timing suite 1 passed / 0 failed / 1 skipped (oversubscribed host).
- Prior independent full gates on `ccbbca9` failed unchanged emulator FIFO and pending-fold tests in separate runs; their standalone review rechecks passed. Those failures remain real prior results and are not retroactively green. This source repair touched neither unrelated path and did not repeatedly rerun the full gate.

This is a new scoped source candidate on top of `ccbbca966aa89dba4c22e39bc46f220bfe85ab66`, not review approval. Fresh independent review still gates landing. Tower's missing retained original artifacts/full provenance, released-path qualification and any eventual live assignment remain separate blockers; no push, merge, release, live/provider operation or board write was performed.

## Prior rejected draft checkpoint (historical)

# MOBI-11 — rejected draft checkpoint

Owner: mobile-deploy-hub-pm. 2026-12-05. NOT complete, NOT approved, NOT for release or live recovery.

## Authority and lane
Live Plane read: In Progress, lifecycle:triaged, no hold/review/human label; assignee empty. Provider `.project.json`: Plane / 33god / board 35ca538a-5ddf-4ea9-a832-dad0f3a7992a. Standing ~/.agents/AGENTS.md authorizes ordinary source delivery/branch preservation; ticket explicitly does not authorize rerun, upload, assignment, shared-policy change, hub release, install, restart or deployment. No live operation performed. No main landing is acceptable until independent review findings are fixed.

## Owned work
Isolated worktree: /home/delorenj/code/mobile-deploy-hub/.worktrees/mobi-11-recovery-20261205
Branch: mobi-11-recovery-20261205, base 7ee73306b1b04dcc54583970c6fe410a631af9ad.
Owned draft: .github/workflows/mobile-deploy.yml; tools/ci/commands/ios.mjs; tools/testflight.mjs; tools/ci/recovery.mjs; tools/ci/recovery.test.mjs. Child BMAD: _bmad-output/specs/spec-mobi-11-testflight-recovery/{SPEC.md,acceptance.md,.memlog.md}.
Initial draft was wrongly created in shared main, then safely ported; only identical owned changes were removed. Worker verified 16 unrelated file hashes unchanged. Parent confirmed owned source paths now clean in shared checkout; unrelated changes remain untouched. Snapshot including draft.patch, origin-main-draft.patch, original bytes and isolation report: .handback/mobi-11/snapshot-2026-12-05T15-44-08-182Z/ in main checkout.

## Actual verification
- Node 24 syntax and four focused hermetic tests passed (worker and reviewer).
- Parent ran `heavy mise run check` in isolated worktree: exit 0, actionlint + full suite; log /home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/mobi-11-full-check.log (gate reports Node v24.15.0).
- Parent diff --check passed in both isolated worktree and shared checkout.
- Independent specification/quality verdict: REQUEST CHANGES, cannot land. Reviewer reproduced invalid/conflicting provider identity returning assigned, duplicate assignment with changed receiptDir, and forged replacement ZIP accepted when GitHub digest absent. No live hooks run.

## Independent review findings (all blocking)
R1 recovery.mjs 37,63-75: absent GitHub archive digest permits unauthenticated local replacement evidence. Require authenticated bytes or refuse.
R2 184-194: no provider app/bundle/build ID or internal group identity verification; no membership precheck or post-effect readback. Exit-zero is not success.
R3 174-201: receiptDir bypasses replay protection; no crash/unknown reconciliation. Use existing serialization and immutable linked attempts + provider reconciliation.
R4 105-108: matching policy/HUB_REF string is not released executing-code proof. Authenticate new released recovery executor separately from original release/policy.
R5 121,133-136,159-168: historical Tower manifest lacks state hook/new upload evidence; repair includes test files. Safe legacy evidence/index and reviewed adapter need specification, not fabricated retroactive evidence.
R6 145-146,181,225-226: authenticated export evidence path differs from original hook's $HUB_OUT/ios path. Construct isolated exact-layout input tree from authenticated bytes; exercise real CLI/executor hermetically.

## Verified historical blocker
Parent authenticated GitHub API: original run 45499021259 attempt 1 completed failure; dispatch f3aad87fbcf0084d18974a7bd9412a78379e6b2e, referenced workflow hub SHA d8c75cf6de9d52a1abdf75e6565e16f75b9ac873; artifacts endpoint returns total_count=0. iOS job failed, not a successful recovery. Full post-bump build SHA and original artifact/upload joins are not established. No Apple query or write performed. Responsible owners: hub PM for implementation safety findings; TOLT-128 release owner for retained original release evidence and later separately-authorized same-candidate proof. No human sign-off requested; no replacement upload/version authorized.

## Executable next step
From the owning repo, retain In Progress with lifecycle:blocked. TOLT-128 release owner should locate original plan-out/ios-out/ios-receipt or equivalent authenticated retained original evidence; metadata-only replacements cannot satisfy original provenance. Coding worker resumes in isolated worktree, reads child SPEC.md + acceptance.md and this review, fixes R1-R6, adds AC-01..09 real CLI/executor tests, runs `heavy mise run check`, and obtains fresh independent spec/quality review. No main merge or release until review passes; no live recovery without separate authority and exact historical evidence. Keep checkpoint intact. Do not requeue an unreviewed draft or weaken historical joins.
