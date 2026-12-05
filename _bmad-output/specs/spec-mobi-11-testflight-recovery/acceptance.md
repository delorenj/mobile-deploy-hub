# Recovery acceptance and legacy evidence

This companion is normative. Parent: MOBI-11. Phase: source/spec only; independent implementation and review come next.

## Binding contract

1. Authenticate repository identity, original workflow path/event, completed failed **attempt**, dispatch SHA and original post-bump build SHA separately. Use attempt-specific evidence even when a newer run attempt exists. A failed unrelated job is not TestFlight upload/assignment failure evidence.
2. Bind the caller at dispatched source to the accepted hash under the original released hub policy; authenticate that release's immutable commit and full policy digest. Read the manifest/hook commands from the original build source. Never load policy from app files, env, caller input or the operator's dirty checkout.
3. Bind original gate/plan/iOS/export receipts and artifacts to that run/attempt/source. Where authenticated artifacts survive, verify archive IDs/digests and extracted bytes, reject ambiguous attempt association and unsafe/duplicate entries, and distinguish the store archive/IPA from the device build. Hash original evidence without modifying it.
4. Bind the historical store marketing version, build number, store bundle, intended internal group and upload attempt to the original store artifact. A hook exit or an upload-intent file alone proves neither Apple acceptance nor group membership. Do not require an Apple binary checksum its API cannot provide: original artifact/upload provenance and Apple's exact-build read are separate evidence claims.
5. Bind the reviewed app tools to a full immutable revision and an explicit dependency closure with original/repaired byte hashes and executable modes. Execute original source plus only that overlay in a disposable workspace; preserve manifest/hook strings and all product/build inputs. Extra tests at the repair revision do not authorize execution or overlay of those tests, and do not by themselves disqualify the revision. Undeclared executable dependencies, traversal/symlink escape, mutable downloads or substituted binaries block before provider execution.
6. Authenticate the eventual **released recovery executable** separately from the original run's released hub/policy. Do not require new recovery code to exist in the historical release or pretend a newer installed policy equals the historical one. Retain accepted-caller gates and any current recovery authorization; a conflict is a blocker, never an env override or app exception. No new policy rule is authorized by this spec phase.

## Provider effects and receipts

- Resolve a unique provider app ID matching the bound bundle, the exact marketing version/build ID and eligible processing state, and a unique existing internal group ID under the same app matching the bound policy target. Missing, ambiguous, processing, expired or incompatible builds/groups are blocked/pending as supported by the read, never guessed or replaced by latest.
- Read the exact build/group relationship before a write. Present means read-only `already_assigned`; absent permits only adding that one relationship. Unreadable or malformed reads mean `unknown` and zero writes. A command-string keyword filter is not proof that reviewed hooks have no forbidden effects; review the executable closure.
- After any assignment call, read provider membership again. Exit zero is insufficient. Timeout/disconnect/crash or unconfirmed readback is `unknown`; never report assigned from local intent. A subsequent authenticated read may resolve unknown to verified assigned or proven absent.
- Persist intent before mutation and immutable terminal/unknown records afterward, with operation ID, prior-record link, original evidence hashes, both hub identities, policy/caller/manifest hashes, reviewed overlay hashes, provider IDs and sanitized before/after reads. Separate evidence, disposable hook output and receipt locations; hooks cannot write original evidence. Never rewrite the same receipt file from failed/unknown to success; append a linked reconciliation receipt.
- Restart and replay key off the original delivery and exact provider build/group identity, including across repaired-tool revisions. Before another write, reconcile provider membership and any in-flight intent under the existing serialization primitive. Already applied writes are not repeated; unresolved reads do not authorize retry. Original Actions state, receipts and completion verdict remain failed/unchanged.

## Historical dogfood: Tower

Authenticated GitHub reads on 2026-12-05 established:

| Evidence | Observed value |
|---|---|
| Repository / run / attempt | `delorenj/tower-of-lost-things` / `45499021259` / `1` |
| Original workflow / event / outcome | `.github/workflows/deploy.yml` / `workflow_dispatch` / completed failure |
| Dispatch SHA | `f3aad87fbcf0084d18974a7bd9412a78379e6b2e` |
| Plan job `138817231996` | real `0.3.30`, iOS build `35`, `Owner Testing`, build SHA prefix `6b17f329` |
| iOS job `138824322031` | hub `v1.2.48`, policy prefix `c4ea8dc2`, upload invoked, then assign exited `1` |
| Retained Actions artifacts | API returned `total_count: 0` |
| Reviewed-repair candidate | `b953115d8229e6cd61609dc80f8d8012bf48bfa2`: `tools/testflight.mjs` and three test/fixture paths changed |

These are not proof of Apple membership or full original artifact/upload binding. No Apple query/write, upload, rerun or artifact reconstruction occurred. The candidate revision is not an independent-review approval.

**Safe legacy path:** collect authenticated original-attempt logs and any retained original hub/export/store receipts or archives from their original trusted retention locations. Record their immutable identity, retrieval source and hashes in a new recovery evidence index. Join exact build SHA, original caller/manifest/hook contract, released policy, original store artifact and upload version/build/bundle using those historical sources, then require Apple's exact-build and group reads. Missing new upload JSON is allowed; newly authored metadata must cite originals, not impersonate a historical receipt. Conflicts, mutable local files, abbreviated SHAs alone or an unbound retained IPA cannot fill a join.

**Present eligibility:** `blocked_legacy_evidence` until the full build SHA, full authenticated historical policy and store artifact/upload provenance are demonstrated. Actions artifacts are absent; alternative retained evidence has not been investigated in this phase. List each missing join and permit read-only evidence collection, not an Apple mutation. Do not special-case Tower or demand historical evidence the original workflow could not create.

## Required hermetic tests

| ID / capability | Scenario and required result |
|---|---|
| AC-01 / CAP-1 | Mismatched repo/run/attempt, foreign caller, changed source/manifest/policy, mixed-attempt artifact, tampered archive or wrong store artifact: refuse before hooks/provider writes. Attempt 1 remains addressable after attempt 2 exists. |
| AC-02 / CAP-1 | Modern evidence and valid legacy evidence lacking new upload JSON bind equivalently; legacy with missing/conflicting joins returns named `blocked_legacy_evidence`, never fabricated success. |
| AC-03 / CAP-2 | Original tree plus reviewed closure runs; dirty local app cannot affect it. Omitted dependency, manifest/policy/caller/product override or escaping path refuses. Repair SHA containing unrelated test changes is allowed only when those tests are excluded from the executable overlay. |
| AC-04 / CAP-3 | Exact build absent, wrong app/version/build, ambiguous/noninternal/missing group or unreadable membership yields zero assignment writes; no group creation or external submission. |
| AC-05 / CAP-3 | Relationship already present: zero writes and verified `already_assigned`. Absent: one narrow assignment plus fresh membership readback; exit-zero with absent/unreadable readback is not success. |
| AC-06 / CAP-4 | Provider applies write but response times out: unknown record; restart reads present, appends reconciliation and performs no second write. Crash after intent/before call and crash after write/before receipt are both exercised. |
| AC-07 / CAP-4 | Concurrent requests, exact replay and changed repair revision cannot repeat assignment or overwrite receipts; unreadable provider on restart stays unknown. Original evidence hashes and failed run/completion remain unchanged. |
| AC-08 / CAP-5 | Unreleased executable, wrong original release/digest, unaccepted caller/foreign workflow and policy env override refuse. Distinct released recovery implementation plus authenticated historical policy can pass; no historical new-code requirement. |
| AC-09 / all | Instrument executable boundaries: zero upload/build/bump/tag/release/dispatch/rerun/install/restart/policy/group-creation calls, including malicious/incorrect hook fixtures; scratch/output/receipts cannot modify original evidence. |

## Phase gates and preserved-draft gaps

- **Now:** preserve draft and spec only. No source implementation changes beyond porting the five owned draft paths. Four existing draft tests and Node 24 syntax checks pass; this is not AC-01..09 coverage, full-suite proof or independent review.
- **Next implementation/review:** use only the five owned source paths unless scope is explicitly expanded; add the matrix and audit real hook effects. The draft currently demands historical upload JSON, excludes the candidate's test changes, assigns without membership precheck/readback, rewrites its receipt in place and does not support unknown restart reconciliation. Its installed-policy comparison also conflates historical policy with the new executable release. Do not treat these as accepted design.
- **Source acceptance:** focused tests, full `mise run check`, diff scope checks and independent correctness/safety reviews before a source commit. No commits were made in this phase.
- **Publication/operation:** later, separately authorized hub release/caller rollout and any necessary policy decisions; installation/restarts/deploy dispatch/rerun/upload/Apple assignment are not implied by source acceptance. This child never permits uploads or rebuilds, even in its eventual live operation.
