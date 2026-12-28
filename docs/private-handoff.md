# Private workflow handoff seam (MOBI-122)

This source seam is wired by MOBI-123 for internal workflow receipts and MOBI-124 for external evidence readers, but is not yet live-qualified or a replacement for the iOS delta or recovery. It holds one binary object for each `(repository, run, attempt, handoff name)`. It does not select an earlier attempt, delete, migrate, retry, deploy or publish a URL. The exact name is a producer/consumer contract, not a path supplied by an app hook.

## Trust and authorization

The implementing transport writes the existing `builds` bucket via the hub's policy-pinned **big-chungus loopback** endpoint and the existing MinIO builds-writer identity. The key starts `.private-handoffs/v1/`, outside app slugs and the current anonymous bucket resources; each operation checks the policy access model. It sends signed SigV4 GET or a signed `If-None-Match: *` PUT; MinIO authenticates and authorizes the existing writer principal. It does not grant per-repository isolation between principals: the existing writer can read and write the bucket. The security boundary is the trusted runner/host account and MinIO principal, not an app hook or a repository-specific MinIO role. Neither the object nor credentials belong in public pointers, logs, hook environment, argv, or a presigned URL. Cache control is `private, no-store`.

Loopback is private to the host, not encrypted. Cross-host integration must run this API on big-chungus and use the existing authenticated, host-key-verified SSH transport to send inputs/return outputs, with an appropriately trusted runner account; never expose the loopback endpoint. This API does not itself implement SSH or authorize an arbitrary remote caller. Host filesystem, MinIO administrators and authorized writer credentials are trusted for confidentiality. Bucket permissions and credentials are unchanged. `isAnonymous` checks the released policy model, not the live bucket policy: deployment must confirm the existing effective bucket policy has not drifted and the private prefix is not anonymously readable before use. Do not change permissions to make it work.

The entire object has a SHA-256 digest. **The producer's successful return digest must reach the consumer over a separately authenticated and integrity-protected channel**, bound to the same workflow job/run/attempt. A sidecar or manifest stored alongside the object is not that channel. The consumer must independently authenticate the expected identity and digest; values merely supplied by an app hook, untrusted workspace file, or the object itself do not establish provenance. Likewise the API validates identity shape and equality, but cannot attest that a caller's claims match GitHub or a released hub. Integration must authenticate GitHub run/attempt, dispatch/build revisions, resolved released hub tag and commit, policy bytes/digest, lane, version and digest from trusted workflow context/output or independently authenticated control-plane evidence before consuming. The identity schema includes all these bindings; it is not a signature of their truth. If that independent channel cannot be provided, do not use the seam for deployment.

A normal conditional-create success is immutable **among conforming clients**; MinIO's general writer can still overwrite/delete objects outside this interface. Independent digest verification detects altered content, but not deletion; admin or unrestricted writer compromise is outside the immutability boundary. Verify the installed MinIO supports atomic `If-None-Match: *` PUT under contention before wiring. A refused PUT is not success even for identical bytes. A lost response has an **unknown write outcome**: do not blindly retry or infer success. No automatic recovery is implemented here.

## Node API

```js
import { writerCredentials } from './lib/s3.mjs';
import { createPrivateHandoffStore, writePrivateHandoff, readPrivateHandoff } from './lib/private-handoff.mjs';

// Hub-owned code only; obtain credentials at call time, never inside a hook.
const store = createPrivateHandoffStore({ credentials: await writerCredentials() });
const identity = {
  repo: 'owner/repository', run: '123456', attempt: 1, handoff: 'plan-out',
  dispatch_sha: '<40 lowercase hex>', build_sha: '<40 lowercase hex>',
  hub_ref: 'v1.2.3', hub_sha: '<40 lowercase hex>', policy_sha256: '<64 lowercase hex>',
  lane: 'plan', version: '1.2.3',
};
const { sha256 } = await writePrivateHandoff({ identity, bytes: Buffer.from('example'), store });
// Carry sha256 and the independently authenticated identity through the trusted
// workflow/control-plane channel. Never obtain the expected digest from MinIO.
const verifiedBytes = await readPrivateHandoff({ identity, expectedDigest: sha256, store });
```

`run` is a positive decimal string and `attempt` a positive safe integer. Every field is mandatory; unknown fields are refused. `handoff`, `lane`, and `version` are bounded ASCII atoms. Object payloads are buffers up to 512 MiB; the format includes bounded JSON identity, length and payload digest, and the external digest covers the complete encoded object. The consumer requires the entire expected identity, checks the independent whole-object digest first, then header, exact identity, length and content digest before returning a copy. Missing, wrong attempt, mismatched identity, corrupt data, denied requests and errors fail closed. Values are not printed by this module.

`createPrivateHandoffStore` accepts `{ credentials, fetchImpl?, now?, timeoutMs? }`; it always reads the installed policy, and defaults to global fetch and a 30 minute deadline. `fetchImpl`/clock are integration-test seams: production must use the trusted network implementation and never source policy from inputs, environment or hooks. The API requires the released policy and actual caller identity to be established by the integrating workflow, and its transport to be invoked outside app hooks with credentials never exposed to them. A consumer may construct a separate store instance in a different trusted process; no shared process state is needed.

## Workflow integration (MOBI-123)

The composite action consumes before invoking `hub.mjs` and publishes after it. Its authenticated job output carries the producer ticket, including the independent object digest and identity, through `needs`; the object itself is not an authority for its own digest. The adapter must verify repository, run, dispatch and build revisions, released hub and policy identity, lane, version, producer attempt and digest before materializing receipts. Missing, malformed or inaccessible required handoffs fail the consuming step; no GitHub-artifact fallback is permitted.

| Producer | Private handoff | Consumers |
| --- | --- | --- |
| gate | gate-out | preflight-ios, plan, delivery, announce |
| plan | plan-out | android (including reruns and release), ios-export, ios, delivery, announce |
| android, once after Play and Release | android-out | deliver-android, announce |
| ios-export | ios-receipt | ios, deliver-ios, announce |
| ios | ios-out | deliver-ios, announce |
| deliver-android | deliver-android-out | announce |
| deliver-ios | deliver-ios-out | announce |

Preflight's existing authenticated receipt output remains separate. Skipped lanes have no handoff; a failure is not permission to accept a missing required ticket. A failed-job rerun may reuse a successful producer's GitHub job output from an earlier attempt. The ticket identifies that original producer attempt, and the consumer verifies that the current attempt is not earlier: it must never discover or choose arbitrary earlier objects. Android restores the verified plan before lane or Release work, not via an artifact fallback. The private Xcode delta and IPA paths are unchanged. Recovery artifacts remain under MOBI-125 ownership.

## External evidence readers (MOBI-124)

After a hub release containing the reader is installed on big-chungus, ship, autoship and release qualification read completion through its fixed, host-key-verified SSH entrypoint. The host independently authenticates the GitHub workflow and job-step ticket before reading private storage. Only a positively identified old artifact-based workflow may use legacy completion downloads; missing or invalid private evidence never triggers fallback.

For a configured Play run, use `node tools/read-external.mjs owner/repo RUN play-listing` to print the verified listing receipt, or `node tools/read-external.mjs owner/repo RUN play-readback ./output.apk` for the verified receipt and APK. The APK is streamed, bounded to 512 MiB, checked against the authenticated receipt and published without overwriting an existing path. These commands require authenticated SSH to the trusted host, its installed released hub and authenticated GitHub access; they do not qualify those services or modify credentials. A failure or unavailable evidence is not a successful result.

After independent review and a normal hub release/install, an operator can inspect the **existing** Tower run without starting a deployment or selecting an attempt. The fixed reader selects the latest provider attempt; run this only on a trusted host with the installed reader and authenticated GitHub access:

```sh
printf '%s\n' '{"repo":"delorenj/tower-of-lost-things","run":"50834850441","job":"announce"}' |
  ssh -o BatchMode=yes -o StrictHostKeyChecking=yes big-chungus \
    .local/share/mise/installs/node/24/bin/node \
    .local/share/mobile-deploy-hub/current/tools/ci/external-reader.mjs
```

A `private` response is validated evidence, not itself an authorization to clear custody; a refusal or unavailable evidence remains unknown. The reader independently checks the retained ticket against GitHub's origin attempt and intervening attempt projections, matching execution times and exact ticket, then separately authenticates the completion producer. Contradictions, unavailable history or more than 100 carried attempts fail closed. This is inspection, not a supported command to clear an unknown receipt: preserve Tower's RECOVER fence and the Holocene journal, schedules and release custody. Reconcile only through the owning supported recovery workflow after evidence and authorization; never edit the fence, fabricate an attempt, create a new app version or blindly retry. Real provider behavior and the installed release must still be qualified; the source tests alone do not establish live success.

These are source wiring and hermetic tests only. MOBI-126 must qualify real Actions outputs and failed-job reruns, authenticated SSH and MinIO behavior, policy/access and atomic create before deployment. The pinned action references change only in the normal hub release; source changes alone do not update an already pinned run.

## Recovery and custody gap (MOBI-125, incomplete)

The local candidate adds authenticated historical plan and Android producer-ticket lookup to `recover-release.mjs`. For newly published workflows with the Android metadata markers, the operator path checks the private receipt bundles against authenticated GitHub job identity and digest, then uses exact host-retained APK/AAB evidence for the recorded Android producer attempt. Missing, inaccessible, conflicting or unverifiable private evidence refuses; it does not fall back to artifacts. Existing private runs whose workflow did not publish Android markers cannot use this path. The current candidate explicitly refuses legacy Release recovery rather than accepting unverifiable archives. TestFlight assignment recovery authenticates the historical reusable workflow source before accepting its existing digest-verified legacy archives; private or unknown workflow transport is explicitly refused before archive reads. It is not migrated to private handoffs. Multi-edition Release recovery is not supported. Source tests do not qualify live operations.

The workflow currently pins `actions/hub@v1.2.110`, which does not contain this candidate's Android marker output, receipt digests, or suspended pruning. The workflow as checked in therefore does not run the new implementation and must not be treated as protecting custody. Only the normal hub release process may repin the action to a real released version containing these changes; do not invent a tag or infer release readiness from source tests.

No private-object lifecycle or deletion API is implemented. Automatic host run-evidence age-only pruning is suspended in this candidate because age and run success do not prove recovery custody or exclude writers. This is a safety stop, **not bounded retention**: host and private objects can grow without limit. Preserve existing private objects, legacy recovery artifacts, Mac Xcode run folders, and exact release/delivery bytes. A safe bounded production collector needs a configurable minimum no shorter than the provider rerun period, authenticated disposition of recovery and release custody, exclusion shared by all writers and recovery readers, and exact-scope deletion. The mutable `play-bundle` name is not an original-attempt authority. MOBI-95 owns Mac run-folder cleanup; MOBI-125 must coordinate custody and writer exclusion without changing that cleanup. Do not enable a lifecycle rule or delete live evidence to substitute for those prerequisites.

## Downstream ownership

MOBI-123 owns producer/consumer workflow wiring and authenticated independent digest and identity transfer, including cross-host dispatch and no fake Actions context. MOBI-124 owns external readers and their authorization. MOBI-125 owns retry/recovery, legacy custody and retention; this interface provides no implicit fallback. MOBI-126 owns end-to-end qualification, including live MinIO atomic conditional PUT and access policy, actual authenticated channel, account isolation and normal workflow behavior. The hermetic contract tests validate only this source interface, not live services or deployment.
