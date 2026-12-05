# Recovery acceptance and legacy evidence

This companion is normative. Parent: MOBI-11. Phase: source implementation candidate; independent specification/quality review still gates landing, release and later live proof.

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

## Phase gates and current candidate

- **Now:** repair R1–R6 in the owned worktree, hermetic checks, then scoped source commit. Parent obtains independent specification/quality review before landing. No board writes by worker.
- **Executable boundary:** `tools/testflight.mjs recover REQUEST.json` is the sole front door. JSON contains evidence locators and immutable revisions, never policy or commands. Released executor bytes/modes are checked against GitHub's full immutable tree; original policy is fetched separately from the release commit authenticated by the attempt's `referenced_workflows` (floating `v1` or original exact tag). `HUB_REF` is not release proof. An unsupported historical schema refuses; only parser-required registry/signals/capacity/api sections absent in pre-operation policies can be supplied from the authenticated executor for validation, never as historical evidence or target authority.
- **Adapter/Strategy:** the app repair adds or repairs an explicit offline ESM evidence adapter; no historical `state` hook is required, and original upload/assign commands are preserved as evidence but never executed. Build the original tree plus reviewed closure from Git objects (no checkout filters/hooks); permit unrelated repair test changes but do not overlay or execute them. Bubblewrap plus Node 24 permissions expose only the declared module closure and read-only `HUB_OUT/ios/<original filename>` evidence, no HOME, credentials, subprocesses or host network. Linux with working bubblewrap/user namespaces is required; absence refuses, no unsandboxed fallback. Only the hub-owned Apple Strategy has credentials. It issues exact reads and one POST of one existing build relationship to one existing internal group; no external group, group creation, invite, upload or review method exists.
- **Evidence strategies:** modern upload intent is digest-bound to the original failed receipt. Legacy receipts need the original successful upload/failed-assign join and store IPA/export digest; they do not need new upload JSON. Optional historical export fields stay optional; conflicting present values refuse. The bound failed receipt, plan, exact source/manifest hooks and store artifact digest establish upload provenance, not Apple acceptance. Apple's independent exact-build read establishes acceptance. Missing original artifact archives/digests still block; authenticated logs/other retention formats without equivalent joins are not implemented as a metadata override.
- **Serialization:** canonical append-only fsynced hash-chain receipts live under the existing runner `HUB_LOCK_DIR/testflight-recovery/<repo-run-attempt digest>` and the existing `withLock` primitive. `receiptDir` is an optional separate export sink, never authority. This runs on the authoritative Linux runner account/root, not parallel independent hosts. The fixed delivery key ignores repair revision/artifact ID/export directory. Every restart reads exact provider state. Present reconciles without POST; prior intent plus absent/unreadable state remains unknown without another POST, including crash-before-call. No automatic retry of an uncertain request; explicit operator reconciliation is outside this capability. Corrupt/torn history refuses before a write. Original Actions outcome and artifacts remain unchanged.
- **Source acceptance:** focused tests and `heavy mise run check` with actual durable log/exit, followed by independent correctness/safety review. A source commit is a checkpoint, not approval or release.
- **Publication/operation:** later, separately authorized normal hub release/caller rollout and any necessary policy decisions; installation/restarts/deploy dispatch/rerun/upload/Apple assignment are not implied by source acceptance. TOLT-128's release owner must later prove this same candidate through the released front door. This child never permits uploads or rebuilds, even in eventual operation.

### Request and evidence-adapter protocol

Request keys: `repo`, `runId`, numeric `attempt`, `appDir` (absolute committed object store), full `reviewedSha`, `files` (1–32 ESM paths under tools/scripts), `adapter` (one member), exact `executorRelease`, `artifacts`, and optional absolute `receiptDir`. `artifacts` maps `ios-out`, `gate-out`, `plan-out` and (export apps) `ios-receipt` to `{id, archive}` with absolute archive paths. Every archive requires GitHub's authenticated `sha256:` digest; local hashes alone cannot substitute. Inner receipt identities bind attempt 1 even if newer attempts exist. No arbitrary extracted evidence directory is consumed.

The offline adapter emits exactly `{schema:1,bundle,version,build,artifact_sha256,groups}` matching the authenticated binding, reads originals at `$HUB_OUT/ios`, and has no provider capability. All executable module paths must be declared, including unchanged imports; missing dependencies fail under Node permissions. An original executable that needs secrets, subprocesses, packages or network cannot be reused directly; a reviewed bounded offline adapter is required. This is not a promise that Tower's existing repair SHA alone is eligible.

CLI exit: 0 for verified assigned/already assigned, 3 for unknown, 1 for refused, 2 for usage. Provider reads and immutable linked intent/outcome records are distinct from original failed delivery receipts.
