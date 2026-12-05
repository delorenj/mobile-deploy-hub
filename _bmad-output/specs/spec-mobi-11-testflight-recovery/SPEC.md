---
id: SPEC-mobi-11-testflight-recovery
parent: MOBI-11
companions:
  - acceptance.md
sources: []
---

# MOBI-11 child: same-build TestFlight assignment recovery

## Why

Recover Tower's failed first TestFlight delivery through a general hub recovery path for any policy-enrolled iOS app (`belsky-doctrine`), without spending another version or uploading again. The preserved draft is a starting point, not an accepted implementation. This child defines the implementation/review contract; publication and live recovery are separate phases.

## Capabilities

- **CAP-1**
  - **intent:** An operator can identify the exact failed historical delivery and its original inputs.
  - **success:** Authenticated run/attempt, dispatch/build source, caller, manifest/hooks, released policy, artifacts and upload evidence form an auditable binding; any missing or conflicting join blocks execution before hooks run.
- **CAP-2**
  - **intent:** An operator can use reviewed repaired tooling without substituting a newer app build or changing its deployment contract.
  - **success:** Only the reviewed, fixed-revision dependency closure overlays the original build tree; byte/mode hashes are recorded and undeclared dependencies or changes to caller/manifest/policy/product inputs refuse execution.
- **CAP-3**
  - **intent:** An operator can finish assignment of the original Apple build to its existing authorized internal group.
  - **success:** Exact app/bundle/version/build and internal group IDs are read from Apple; membership is read before any write, already-assigned performs no write, and a new assignment succeeds only after fresh provider membership readback.
- **CAP-4**
  - **intent:** An operator can resume ambiguous or interrupted recovery without duplicating effects or altering history.
  - **success:** Append-only intent/outcome receipts remain separate from immutable original evidence; timeouts, crashes and unreadable state produce explicit unknown; restart/replay reconciles provider state before any further write and concurrent attempts cannot duplicate assignment.
- **CAP-5**
  - **intent:** Recovery can obey the hub's release and caller authority independently of source publication.
  - **success:** Tests refuse unreleased executable revisions, unaccepted/foreign callers and mutable policy overrides; the original policy is authenticated separately from the eventual released recovery implementation, and source acceptance cannot dispatch or publish anything.

## Constraints

- Preserve exact original run **and attempt**, gate dispatch SHA versus plan/iOS post-bump build SHA (per `buildReceipt`), manifest bytes and original upload/assignment hook command strings, successful original upload-hook result rather than intent alone, original released hub revision and policy digest, store/device artifact identities/digests and the reviewed app-tool revision. For export and Mac-only store layouts, every present export field or inspected IPA fact must agree with the bound bundle/version/build/signing profile. See `acceptance.md` for joins and legacy evidence. Authenticated evidence is data, not executable adapter code; only declared reviewed ESM dependencies may load.
- Never require evidence introduced after the historical run. An absent new `testflight-upload.json` is not itself a blocker; unresolved original provenance is. Never fabricate missing receipts or silently weaken a join.
- Recovery is assignment-only: no upload, build, bump, tag, release, workflow dispatch/rerun, install, host restart, group creation, tester invitation, external review submission, policy edit or completion/event rewrite.
- Only an existing policy-authorized internal group is eligible. Do not reinterpret an external group as internal or expand assignment scope; unsupported policy targets block without a write.
- Local committed-object reads must be offline before the adapter sandbox too: never load app repository configuration or inherit environment-selected Git programs/configuration; missing commit/tree/blob objects refuse locally without lazy fetch, transport, pager or hook execution. Authenticate the raw typed object chain after reading. A clean private bare reader uses only the app's object directory, not its Git configuration.
- Historical deploy/export version is distinct from an explicit/minor TestFlight marketing train. Bind hub/app export receipt versions to the deploy, while store IPA/upload/artifact identity and exact provider build selection bind to the marketing version. Contradictory top-level and store failure reasons refuse; absent legacy subreason fields are not fabricated.
- Provider relationships require complete typed JSON:API identities (build app = `apps`, build train = `preReleaseVersions`, group app = `apps`), not matching IDs alone. Missing or conflicting resource types cannot authorize assignment.
- New hub code is Node 24 ESM. Tests use `hermetic()` and injected/fake providers; no live Apple, build bucket or host/device state. Reuse existing lock primitives if serialization is needed, not a second lock/queue/device store.
- The offline adapter is a reviewed ESM protocol limited to declared files, data reads and path/URL helpers, frozen environment data and JSON output. VM, module-loader/process escape routes and equivalent dynamic-code facilities are excluded; runtime restrictions are defense in depth, not an absolute secure-JavaScript sandbox claim. Authenticate commit-to-tree-to-blob hashes, not a leaf blob against a trusted-local tree assumption.
- Source changes are authorized in the owned worktree and may be committed as a scoped candidate. Independent specification/quality review gates source landing; the PM owns ordinary source delivery under standing authority. Source approval and delivery do not authorize a hub release, installation/restart, deploy dispatch/rerun or provider recovery. Normal release policy and TOLT-128's same-candidate released-path qualification remain separate operation gates.

## Non-goals

- General same-version rebuild recovery, a durable TestFlight polling service, automatic reruns or automatic publication.
- Proving testers can install, Beta App Review approval, changing completion policy or retroactively making the original Actions run green.
- Implementing a provider-capable app-hook runner or a new recovery platform. App tooling is an offline evidence Adapter; only the hub-owned Apple Strategy can assign.

## Success signal

A hermetic acceptance matrix demonstrates exact original-input binding, bounded repaired tooling, zero forbidden effects, read-before-write/readback, and safe restart/replay. Tower run `45499021259` with repair `b953115d8229e6cd61609dc80f8d8012bf48bfa2` must either use authenticated retained legacy evidence or report the exact missing joins with zero Apple writes; a historical artifact format upgrade is never demanded retrospectively.

Current source checkpoint after the R4 independent rejection: focused 129/129 and one full gate exit 0 (main suite 2,652 passed / 0 failed / 2 skipped; both isolated timing tests skipped for host oversubscription). See `CHECKPOINT.md` for exact durable logs and prior failed-gate evidence. These checks do not replace fresh independent review, released-executor qualification, historical provenance or live provider membership proof.

## Open Questions

- Can retained original receipts, artifacts or attempt logs establish Tower's full build SHA, full original policy digest and artifact-to-upload binding now that Actions lists no artifacts? Live eligibility remains blocked until demonstrated; provider membership has not been queried.
