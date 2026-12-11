# MOBI-13 — durable unfinished implementation handback

**Status:** independent quality re-review **ACCEPTS only the partial, default-denied source checkpoint** at `8685086f5afc8f01b6ee82a2b67ab1e6ca1d5b7b`; it **REJECTS full ticket acceptance**. This is not authority to merge, release, deploy, submit, or publish. No app is enabled for public distribution by this work. Branch `mobi-13-store-review`, owned worktree `/home/delorenj/code/mobile-deploy-hub/.worktrees/mobi-13-store-review`; original baseline `fa922f00633ff71c5c4ceb24f75f7276d4517b28`. Preserve the worktree and branch. The parent may push the checkpoint branch under standing ordinary source authority; pushing source is not activating live capability.

**Review evidence:** accepted design `mobi-13-capability-audit-and-spec.md`; verbatim attributed spec review `mobi-13-independent-spec-review.md` (SHA-256 `7ed2134a958d8cf8e0394be6ce94b0ed67a5bf2bedd1555a3eec3fcdda6d4e56`); first independent quality review `mobi-13-independent-quality-review-a4766d3.md` rejected candidate `a4766d37c59f4b929a264445fa0e367c18f95af8`; independent repair re-review `mobi-13-independent-quality-review-repair.md` accepts `8685086` only as the partial default-denied checkpoint and rejects full ticket acceptance. The repair review was copied from `/home/delorenj/code/mobile-deploy-hub/runtime/mobi13-quality-review-repair.md`, SHA-256 `d0f905854fa21ba6224a39f37e27d8e67b97e77b171c0846623fbf6bd52930f9`.

## What exists and what does not

- `hub.mjs store-inspect` is a separate iOS CLI, caller/policy gated, using ASC GET-only inspection and reporting readiness unknown. It checks exact version/platform and app/build relationships and refuses conflicting Play flags. It does not run plan, a Play edit or hooks. Workflow/action/rerun end-to-end routing and live provider read-only proof are absent.
- `lib/store-review.mjs` contains an unwired narrow write transport, adapter and state-machine core exercised with trusted injected verifiers, fake network and an in-memory CAS journal. It reserves the bundle/iOS target, rechecks structured identity and metadata before each send, freezes ambiguous sending markers and rejects conflicting observations. This demonstrates bounded fixture behavior, **not a durable journal, cross-host safety, complete real provider verification or a live submission path**. A local reservation cannot exclude an external-console race; crashes may freeze ownership, and safe recovery/retirement is unbuilt.
- Play production is refused before plan's edit probe and in direct Play. Existing source policy is internal-only; no policy or store permission changed. The existing normal Play dry run's transient edit is not the strict no-store-write inspection mode.

## Remaining implementation and checks — owned by mobile-deploy-hub PM worker

1. Build the fixed hub-owned default-deny production authority adapter and proof of exact request/approval linkage; trusted provenance joining the original hub-produced artifact/run to exact ASC app/version/build; complete metadata, release behavior and provider-backed readiness; the real provider observation, pagination, reconciliation and readback adapters; and the bounded existing-build-only submission front door. Keep every entry point behind common policy/caller/authority gates; caller-supplied flags, JSON, manifests or hooks cannot grant authority. The unwired fixture adapter is not the real provider implementation.
2. Prove a suitable existing primitive provides secure, crash-safe, atomic, shared reservation and intent-before-send across hosts, and implement it with safe recovery/retirement and uncertainty handling. If not proven, the production path must refuse; the fixture journal's `proven()` assertion is not proof. Never blindly repeat an uncertain create/add/submit or bump a new version to recover.
3. Implement and verify affirmative Play account/app production eligibility and production-specific publisher permission **before bump and any Play write**, reuse the existing publisher while preserving unrelated releases, and reconcile the exact artifact/track/status after uncertainty. Unknown remains refusal. Do not assume closed testing or generic edit access implies eligibility. Keep all app tracks internal-only; do not duplicate MOBI-12's held app/track/status decision or make MOBI-22 advisory licensing a blanket gate.
4. Exercise real inspect routing at CLI, workflow, action and rerun seams with fake network: no store writes, edit creation/deletion, hooks that write, bump, tag, build, upload or install. Add adversarial authority, provenance, metadata, external-change, multi-request, crashes, incomplete pagination, lost-response, track-preservation and recovery tests. Verify all policy-enrolled apps, independent quality review and shared-app conformance before any separately authorized release. Provider evidence, submission accepted for review, review approval and public listing are distinct results and require separate evidence.

These are **unfinished owned source work**, not an external dependency or a reason to stall ordinary implementation while live approval is absent. Default-denied source work, adapters and tests can proceed without a live authority decision. Do not claim complete acceptance or make an actual release/submission.

## Live authority decision — not yet granted

Before selecting a mechanism as **live** authority, recommend a hub-controlled protected GitHub environment with review by Jarad's independently verified immutable GitHub user ID, conditional on independently proving provider/cryptographic binding to a tamper-evident immutable record for the exact app, build, action and request, original/current run and attempt, hub/caller/policy/source/artifact identities, release behavior and expiry. The fixed hub-owned verifier must independently join authoritative environment/job/review evidence, protect against record modification, check freshness/revocation and recheck before each send; fail closed if linkage, anti-bypass or evidence cannot be proven. Environment approval alone is not a signature on arbitrary request data. The decision is not itself authorization to submit; the app PM's request is still required, along with a separately authorized exact live execution and all other gates.

**One owner question when selecting live authority:** “Should the hub, after independently proving the request-to-approval binding and keeping all other safety gates, accept approval by your verified GitHub account in a hub-controlled protected environment as the required authority for an exact App Store review request?” No such approval has been established here. Do not treat an agent's claimed approval or the MOBI-13 ticket as one.

## Acceptance and verification evidence

1. Read-only capability audit: documented; no live store state claimed.
2. Apple submission: fixture core only; production integration outstanding.
3. Strict inspect: CLI fixture tested; workflow/action/rerun and live-read-only proof outstanding.
4. Uncertain response: fixture freeze; shared durability, safe reconciliation and recovery outstanding.
5. Play: unknown refusal exists; affirmative production eligibility and publisher integration outstanding.
6. Refusals: partial; comprehensive metadata/permission preflight outstanding.
7. Independent spec and repair checkpoint reviews exist; full ticket is rejected and later completed implementation requires independent quality review and conformance.
8. Source checkpoint is not a released hub, an accepted submission, review approval or public listing.

Worker verification logs and actual exit files are under `/home/delorenj/code/mobile-deploy-hub/runtime/mobi13-verification/`: `focused.log`/`.exit` exit 0, 18 passed; `check.log`/`.exit` exit 0, actionlint plus 3,075 tests (3,073 passed, 2 skipped), and 2 isolated timing tests passed; `conformance.log`/`.exit` exit 0 with all seven `CONFORMANCE_OK`. **Node version correction:** full `check.log` explicitly reports Node **v24.15.0**; independent re-review's focused run used `mise x -- node` **v24.6.0**. The older runtime `summary.txt` incorrectly attributed Node v24.6.0 to all tests; do not rely on that version claim. The re-review independently reran focused tests and inspected, but did not independently rerun, full check/conformance logs. No live store test was performed.

## Ticket-owned paths in the candidate and this handback

- `docs/store-submission/mobi-13-capability-audit-and-spec.md`
- `docs/store-submission/mobi-13-implementation-checkpoint.md`
- `docs/store-submission/mobi-13-independent-spec-review.md`
- `docs/store-submission/mobi-13-independent-quality-review-a4766d3.md`
- `docs/store-submission/mobi-13-independent-quality-review-repair.md`
- `tools/ci/commands/android.mjs`
- `tools/ci/commands/plan.mjs`
- `tools/ci/commands/store-inspect.mjs`
- `tools/ci/hub.mjs`
- `tools/ci/lib/config.mjs`
- `tools/ci/lib/store-review.mjs`
- `tools/ci/store-review.test.mjs`

Runtime verification and review files are evidence outside the branch, not tracked source; preserve them and do not mistake their location for portable committed evidence. Future code scope may expand only as needed under the accepted spec; preserve unrelated work.

## Resume from the exact worktree

```sh
cd /home/delorenj/code/mobile-deploy-hub/.worktrees/mobi-13-store-review
git status --short --branch
git log -5 --oneline
git diff --stat fa922f00633ff71c5c4ceb24f75f7276d4517b28..HEAD
mise x -- node --test tools/ci/store-review.test.mjs
heavy mise run check
mise run conformance
```

Read the accepted spec and both independent quality reports before changing source. Confirm the branch and status before editing; tests are hermetic and conformance performs remote read-only caller checks. Do not run deploy, release, submit, install, change live policy/accounts, merge, or remove this worktree/branch as part of resumption without separately scoped authority.
