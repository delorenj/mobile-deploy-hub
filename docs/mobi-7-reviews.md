# MOBI-7 ordered independent review verdicts

Reviewed artifact: [`f7c361a8c7c60879cb95325375869017586f1377`](https://github.com/delorenj/mobile-deploy-hub/commit/f7c361a8c7c60879cb95325375869017586f1377).

The delivery worker read the independent reports after the parent confirmed their ordered acceptance. This document preserves their verdicts and evidence boundaries, not a new review by the implementer. It does not extend acceptance to later upstream changes or authorize main landing by itself.

## SPEC — PASS

Exact quoted verdict:

> **PASS — exact candidate `f7c361a8c7c60879cb95325375869017586f1377`. No actionable SPEC finding confirmed.**

Report: “MOBI-7 independent SPEC review — Q2 test-only correction.” SHA-256 of the report read by the delivery worker: `f82abd1b8618e9fa7bf8f95d7e7c395f0a2d2794576e05ff2ec597f11a2d4198`.

The reviewer verified exact HEAD/origin identity, clean worktree/index, direct parent `166a1d50f6ebca495587a8d6c9de54fd602f58a3`, the two-path Q2 delta (59 insertions/36 deletions), and every other tracked file unchanged. Incorporated main remained `9285df40dbca45026fdb53d21854b4ab69d9cf62`.

Fresh independent execution: eight consecutive lifecycle invocations, **64/64 test executions**, all exits 0 and zero failures/cancellations/skips. All eight real-process cases ran in each invocation. Actual forks and scratch Registry FIFOs were used; test-created process lineage/private groups, unrelated sentinels and fixture state were preserved.

The reviewer concluded Q2 polls through fork/exec and transient ENOENT/ESRCH within the existing bound, retains expected worker/FIFO/lifetime/parent/private-group checks, and preserves discovered cleanup identities on readiness failure. No production change was introduced. All seven AC received SPEC PASS for this review gate; final delivery remained pending.

Unchanged authority/contract evidence from the previous exact candidate was explicitly carried forward, not relabelled as fresh execution. Worker gates inspected separately: 16 clean lifecycle repetitions (**128/128**), targeted **140/140**, and Node v24.15.0/actionlint/full **2311/2311**. The reviewer did not claim an independent full-suite rerun.

## QUALITY — PASS, after SPEC

Exact quoted verdict:

> **PASS — `f7c361a8c7c60879cb95325375869017586f1377`. No actionable QUALITY finding remains.**

Report: “MOBI-7 independent QUALITY review — Q2 readiness correction.” SHA-256 of the report read by the delivery worker: `995e703c079c0350fbb9de4b5062594530ebdf071d3cc5a098fee3a7d99fad64`.

The report explicitly records that fresh independent SPEC PASS was read before QUALITY. It verified the same exact candidate, parent, incorporated main, clean state, two-path delta and unchanged production/authority/contract files.

Fresh independent execution: sixteen consecutive lifecycle invocations, **128/128 test executions**, all exits 0 and zero failures/cancellations/skips. Duration range **3539.494587–3645.868647 ms**. The reviewer confirmed Q2 resolved without weakening lifecycle ownership checks. Q1 remained resolved on byte-identical production code, with new lifecycle repetitions exercising that code.

All seven AC received QUALITY PASS for the review gates. Worker repetition/targeted/full logs and SPEC execution were inspected and attributed separately, not counted as new QUALITY runs. Prior authority/process proofs were carried forward only for unchanged inputs. No later-main acceptance, live-device observation, deployment, Bloodbank activation or ticket closure was claimed.

## Acceptance boundary

- Both verdicts bind to the exact reviewed commit above, not the moving branch.
- Earlier FAIL verdicts are historical; F1/F2/F3/Q1/Q2 were accepted only after corrections and their applicable fresh evidence.
- Later main integration requires the delivery gate and compatibility validation described in [the implementation evidence](https://github.com/delorenj/mobile-deploy-hub/blob/mobi-7/docs/mobi-7-implementation-evidence.md).
- The parent owns ticket links and the final landing instruction. No source or test behavior was modified while recording these verdicts.

## Narrow integration review — PASS (conditional), exact 2E8E1DB

Reviewed candidate: [`2e8e1dbfa5caf3fda91bf44a7094bf9b5d1f89a8`](https://github.com/delorenj/mobile-deploy-hub/commit/2e8e1dbfa5caf3fda91bf44a7094bf9b5d1f89a8), incorporating main `f1e133b8df0cf3919e5c98bff069e39eaf33e119` through merge `be1a8289dc99d2f9b9a34abfecd4a8c4cc4350e9`.

Exact quoted verdict:

> **PASS (conditional) — exact candidate `2e8e1dbfa5caf3fda91bf44a7094bf9b5d1f89a8`. Integration correctness verified on the changed boundary; verification remains conditional on the unresolved full-gate emulator failure (2405/2406), which is under implementer investigation and was not rerun or attributed by this review.**

Report: “MOBI-7 narrow integration review — main `f1e133b` incorporation.” SHA-256 of the report read by the worker: `ec9a1aa254edae2f55283f90dbef60f34e8a401f7f1de95d9662bf52886f1b99`.

The independent reviewer verified exact identity/ancestry and a clean worktree/index, all MOBI-7 production/tests/contract doc byte-identical to accepted F7C361A, and all 22 incoming paths byte-identical to main F1E133B. Source tracing found no shared-authority collision, import cycle, lifecycle change or contract break. Contract 1 grows only by Hub-only `GET /capacity`; the Host Agent remains 404. No actionable integration-correctness finding remained.

Fresh independent execution on exact 2E8E1DB, hermetic Node 24.15.0:

- Capacity/Registry/contract/leak/Host Agent/threshold suites: **166/166**, exit **0**, zero fail/cancelled/skipped, **1289.55524 ms**.
- Unchanged owned snapshot/lifecycle/read-health suites: **57/57**, exit **0**, zero fail/cancelled/skipped, **6994.679974 ms**.
- Total **223/223**. The emulator suite and full gate were deliberately excluded; no live/device/ADB/service action occurred.

The reviewer explicitly did **not** attribute or override the failed 2405/2406 full gate. Conditions were implementer diagnosis, a full green gate on an exact candidate, and the parent's final landing instruction. Original SPEC and QUALITY verdicts remain F7C361A-bound. This review is not extended to later diagnostic changes or later main.

The sole P3 finding was upstream README capacity wording, not a MOBI-7 defect or a correctness blocker. The worker did not edit README. Diagnostic execution and any later current-main integration are attributed separately in [the implementation evidence](https://github.com/delorenj/mobile-deploy-hub/blob/mobi-7/docs/mobi-7-implementation-evidence.md).

## Later worker execution — not a new independent verdict

The worker's diagnostic-only commit `36dccb6154ee94dd92a4776d277d682d3fb40873` and normal merge of main 1CE3036 form tested `8666b4557286dbfcb019a443cc171632e752ef02`. Controlled scratch second-lease proof produced EADDRINUSE on candidate and main, while explicitly retaining that the old gate's missing stderr cannot be retrospectively recovered. No production allocator/authority change was made. The original case plus deterministic first-lease-preserving diagnostic regression passed **2/2**, exit **0**; the one post-attribution full gate passed **2417/2417**, exit **0**, zero fail/cancelled/skipped/todo, Node **24.15.0**, actionlint passed, **152858.634922 ms**. Actual exit artifact and complete footer were checked.

## Final focused QUALITY / integration — PASS, exact 4ABFA36

Reviewed candidate: [`4abfa3605f4d3190dba8d14a8a89cad799fea072`](https://github.com/delorenj/mobile-deploy-hub/commit/4abfa3605f4d3190dba8d14a8a89cad799fea072).

Exact quoted verdict:

> **PASS — `4abfa3605f4d3190dba8d14a8a89cad799fea072`. No actionable QUALITY or integration finding remains in the requested diagnostic/Story 12.6 delta.**

Report: “MOBI-7 final focused QUALITY / integration review.” The delivery worker read the complete independent report; SHA-256 **`609de95bfaff1f70297917b47e00273a3b3bc9157bcc0aa01daddafc56d0f047`**.

Fresh independent execution on exact 4ABFA36: the original release-ID and deterministic second-lease collision/first-preservation cases **2/2**, exit **0**, **2241.141585 ms**; capacity CLI **10/10**, exit **0**, **113.063427 ms**. All counts have zero fail/cancelled/skipped/todo. The reviewer inspected the raw worker gate receipt **0** and complete **2417/2417** footer on 8666B455, and independently verified that every tracked path except exactly the two evidence documents matches that tested tree. That full gate was inspected, not independently rerun.

The report accepts the two test-only emulator diagnostic paths and the five incoming Story 12.6 paths. Accepted snapshot production, lifecycle/snapshot/read-health tests, optional authority diagnostics and snapshot contract remain F7C361A-identical. It explicitly leaves the old 2405/2406 result and missing stderr historical. It recommends normal delivery under standing worker authority, without another PM approval or a redundant evidence-only review. Its verdict does **not** accept later Story 12.7 source; the normal integration checks below cover that separate boundary.

## Normal landing integration — worker verification, exact DF1A4AE

The live MOBI-7 ticket was reread before integration and again before publication: still In Progress, no active hold/needs-input/blocked label or new stop comment. Under the user's explicit ordinary-landing instruction, `git pull --no-rebase origin main` cleanly merged inspected upstream `2e579df483a907da88781458f55f307ecc1cc868`; subsequent `git merge main --no-edit` reported already up to date. Exact tested merge: [`df1a4ae547c11eab89bee426489cddbcbf3ae44a`](https://github.com/delorenj/mobile-deploy-hub/commit/df1a4ae547c11eab89bee426489cddbcbf3ae44a), parents 4ABFA36 and 2E579DF.

Incoming Story 12.7 adds smoke/capacity tests and tooling plus its release/config/documentation records (ten inspected paths). The additional workflow commit changes only twelve existing `actions/hub@v1.2.64` references to `@v1.2.65`. All eleven incoming paths match upstream exactly; reviewed MOBI authority/source/test/contract paths match 4ABFA36 exactly. No manual collision resolution, upstream edit, release, live smoke or install was performed.

Fresh worker execution on clean DF1A4AE:

- Immediate snapshot/CLI/contract/leak/Host Agent/smoke/deploy-path boundary selection: **278/278**, exit **0**, **6951.007994 ms**.
- Changed release-note assertion: **1/1**, exit **0**, **57.065936 ms**.
- One earlier combined selection used an insufficient 30-second test limit and 120-second tool limit: the legacy iPad gate test timed out and the wrapper was interrupted, leaving no complete footer/exit receipt. It is **not** counted as green. The same isolated iPad case with a 60-second test limit passed **1/1**, exit **0**, **54120.58042 ms**; no code or expectation changed.
- Required normal full gate, `heavy env TMPDIR=<profile scratch> mise run check`: actual receipt **0**, Node **24.15.0**, actionlint passed, **2433/2433**, zero fail/cancelled/skipped/todo, **152762.452288 ms**. The legacy iPad case passed in **54045.827652 ms**. Original emulator release-ID and deterministic collision cases passed in **1365.512417 / 996.430123 ms**.

These results are worker integration proof, **not** a new independent source verdict. Original ordered SPEC→QUALITY remains F7C361A-bound; final focused QUALITY/integration remains 4ABFA36-bound. The later evidence-only child is eligible for ordinary landing only after the whole-tree comparison to tested DF1A4AE excludes exactly `docs/mobi-7-implementation-evidence.md` and `docs/mobi-7-reviews.md` and returns 0, with truthful document deltas and a clean checkout. The final commit/remote readback and cleanup outcome belong in the delivery handoff, not an advance claim here. The parent retains ticket-link/board ownership; no board write occurred.
