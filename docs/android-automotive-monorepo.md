# Android Automotive and monorepo onboarding

## Contract

Android apps keep the same schema-2 manifest and canonical caller, whether their
sources are at the checkout root or under `apps/auto`. Only the hub policy chooses
the installation target. An omitted `apps.<repo>.android.target` keeps the existing
S26 lane. An explicit target names one AAOS Resource declared in
`tools/ci/devices.json`; an undeclared target refuses, never falls back to a phone.
This does not provision or start an AAOS emulator, create a Play app, or grant any
new signing permission.

### App-owned monorepo files

Copy `templates/deploy.yml` verbatim to `.github/workflows/deploy.yml`, retaining
`@v1`. Move an existing web workflow to a different name first. No other workflow
may reference the hub action or reusable workflow at any ref. No new caller hash,
AAOS exception, alternate manifest location or custom workflow is needed.

The manifest remains at `tools/ci/mobile-deploy.json`. Hooks run with the
**repository root** as their working directory, not the directory containing the
manifest or the Android project. Artifact and receipt paths are repository-relative.
There is no `root`, `cwd`, `version.path` or manifest `android.target` field.

This is the shape of an app-owned manifest; the hook filenames below describe the
required interface, not files this hub candidate creates in Holocene:

```json
{
  "schema": 2,
  "project": { "slug": "holocene-auto", "name": "Holocene Auto" },
  "version": {
    "read": "node apps/auto/tools/hub-version.mjs",
    "bump": "node apps/auto/tools/hub-version.mjs bump"
  },
  "android": {
    "package": "io.automaticai.holocene",
    "export": "mise run auto:hub-apk",
    "artifact": "apps/auto/app/build/outputs/apk/release/app-release.apk",
    "signer_sha256": "90d276cb82ddb16e72386c5d07c32de35396dc12723c61d9b9e5329703bfca17"
  }
}
```

Before adopting that signer, verify the **actual release APK** with `apksigner
verify --print-certs`: the evidence below proves an existing AAB certificate, not
an as-yet-unbuilt APK. Its package, versionName and versionCode must also match the
policy and planned version. `auto:hub-apk` must build and sign an APK without
bumping, tagging, publishing or installing. The existing `auto:release-bundle`
produces an AAB and cannot satisfy `android.artifact`. No `bundle`,
`bundle_artifact`, `bundle_signing`, Play listing or `--play` is required for
sideload onboarding.

The version hooks must:

- Read the Auto version authority, not the web/package workspace version. Print
  JSON on their last stdout line, for example
  `{"version":"0.2.11","android_code":13}`. The version must be exactly `X.Y.Z`;
  `0.2.11-internal` does **not** satisfy this contract. Holocene must choose how its
  release version authority and built APK become consistent; the hub does not
  silently strip suffixes.
- Accept the hub-appended `patch`, `minor` or `major` argument on `version.bump`,
  update only the version authority files, and return the same fields plus
  `"files":["apps/auto/app/build.gradle.kts"]` (or the exact actual changed files).
  Android code must increase. Hooks never run git, create releases or install.
- List repository-relative files without absolute or `..` paths. The hub compares
  the changed tracked files to this list and owns the commit/tag transaction.
  A dry run rehearses the bump/commit/tag/atomic push with `--dry-run`, then rewinds
  its local checkout; it spends no remote version.

The schema parser refuses unknown fields, escaping artifact/receipt paths,
non-APK artifacts and invalid signer formats. The gate also refuses package,
signer or slug pins differing from policy before it can reach the bump. Hook
commands are trusted committed code, not a sandbox; keep the hook implementations
and their own output-file handling within the checkout.

### Hub-owned target declaration and policy

After read-only identity verification on the runner host, declare one entry under
`devices.json.android_targets`, keyed by `res-<slug>` (at most 32 characters, with a
broker-safe slug). Its exact keys are:

| Key | Evidence required |
| --- | --- |
| `name` | Display name, at most 40 characters |
| `serial` | Physical `ro.serialno`, or exact emulator adb id (`emulator-N`) |
| `adb_port` | Actual local adb server port, integer 1024–65535 |
| `user` | Actual foreground Android user, nonnegative integer |
| `avd` | Required for an emulator: exact `adb -s <id> emu avd name` result; forbidden for physical targets |
| `model` | Optional exact `ro.product.model`; omit rather than infer it from an image |

A duplicate phone/target serial or unknown declaration key is refused. These are
shared device declarations, not the private QA file. The Registry seeds the entry
as a deploy-target Resource, with the **same Resource id as lock name**, and an
`automotive` capability. It stays out of the default `phone` Pool. Do not register
a second runtime Resource for the same device or create another lock directory.

The policy app entry is Android-only (`lanes: ["android"]`), with the verified
repository, agreed slug, APK package/certificate, and `android.target` naming that
Resource. The policy parser accepts no extra app/Android keys. The manifest cannot
override the target. There is intentionally **no enabled Holocene entry or target
in this candidate**: a fictitious serial, user or port is not an onboarding proof.
Both files must be reviewed and released together after the prerequisites below.

The device's adb server must live on big-chungus under the runner account and use
the existing `HUB_LOCK_DIR`, so broker Leases, gate Reservations, plan, Android
installation and catch-up all share the current FIFO. Policy-target Leases use the
same deploy-target duration cap. No new lock, queue, scheduler or device store is
introduced.

## Routing and refusal guarantees

- Target adb clients pin the declared server port and remove inherited serial,
  socket and server-address overrides. Emulator discovery checks exact adb id
  **and AVD**, optional model, `android.hardware.type.automotive == true`, and exact
  foreground user. Physical discovery checks serial and optional model before the
  same AAOS/user checks. Identity/configuration failures fail closed; absence is
  pending. Blank/malformed user output is never treated as user 0.
- Plan reads the selected device's installed version under its Resource lock.
  During someone else's Lease it does not touch the AAOS server: version is
  honestly unknown, and the installation-time downgrade guard remains mandatory.
- Android installation uses `adb install -r --user <pinned-user>` with APK
  package/version/signer verification before installation, then version and
  user-scoped base.apk SHA-256 readback. Newer installed codes refuse; an equal
  code with a conflicting versionName refuses. No uninstall, data clear or
  downgrade flag is used. Absent/busy targets remain pending on their own lock.
- Delayed catch-up groups builds by policy target and repeats target identity and
  user checks. A missing declaration leaves them pending with an error, never on
  S26. Dedicated-phone QA and phone Quickdrop exclude target apps. Attribution,
  pending/delivered events, delivery metadata and Reservation release name the
  selected Resource. The front-door advisory checks S26 only when pinned policy
  explicitly routes to the default phone; unreadable policy is not a phone guess.
- Broker takes connect to the target's declared adb server; read-only presence
  queries that port without starting a server. A push from the ordinary phone adb
  track cannot impersonate a target reading. Presence is transport reachability,
  not release identity approval; the held discovery checks remain authoritative.
- Existing phone apps keep `adb`, S26 markers, phone Pool membership, QA and
  Quickdrop behavior. The deploy path still imports no Registry/service modules.

## Holocene evidence and checkpoint (2026-11-29)

Read-only inspection of `/home/delorenj/code/33GOD/holocene` and GitHub remote main:

| Fact | Evidence |
| --- | --- |
| Repository | origin `git@github.com:delorenj/holocene.git`; remote `main` `7db09d610cb2d4c1b2d408637abec38142edfc57` |
| Android package | `apps/auto/app/build.gradle.kts`: `io.automaticai.holocene`; namespace `sh.delo.holocene.auto` |
| Current app version | code `13`, name `0.2.11-internal` (needs the release-version decision above) |
| Automotive compatibility | Auto Android manifest and app simulator tooling; a live target feature check is still required |
| Release tooling | `apps/auto/tools/build_release_bundle.sh` calls `bundleRelease`; output `app/build/outputs/bundle/release/app-release.aab`, 743853 bytes when inspected |
| Public AAB certificate | `keytool -printcert -jarfile` SHA-256 `90d276cb82ddb16e72386c5d07c32de35396dc12723c61d9b9e5329703bfca17`, subject `CN=Holocene Android Auto Release, O=AutomaticAI, C=US` |
| Simulator evidence | `apps/auto/tools/sim_env.sh` names `HOLOC_9_Honda_API33`, `emulator-5554`; Honda API33 x86_64 image is present. Defaults do not prove a production server, foreground user, model or readiness. |
| Adoption | Remote main still has the **web** workflow at `.github/workflows/deploy.yml`; `tools/ci/mobile-deploy.json` returns HTTP 404. No live Holocene conformance or hub dry run can be claimed. |

The proposed slug is `holocene-auto`; it is not yet verified against an adopted
app manifest. No signing password, key bytes or credential value was read for this
checkpoint. No live emulator, install, deploy, permission change or release was
performed.

### Outside prerequisites / ownership

1. **Holocene / HOLOC-51:** rename the web workflow and repair its path filters;
   adopt the canonical caller, schema-2 manifest, repo-root deploy/ship tasks and
   deploy sentence; retire conflicting out-of-hub version/release/install paths.
   Resolve Auto's `-internal` version authority without bumping the web app.
2. **Holocene:** add a deterministic signed release APK export (not just AAB),
   then verify the APK package/version/code and certificate match the intended
   pins. Reusing the AAB signer is a proposal until the APK proves it.
3. **Target owner:** verify the actual AAOS server port, serial/adb id, AVD (if
   emulator), automotive feature and foreground user. Confirm availability under
   the shared broker/runner account; do not infer user 10 from a script fallback.
4. **Hub parent/reviewer:** independently review this exact candidate; after the
   above facts exist, add the actual policy/device pins and tests, run live
   conformance including Holocene, and own the release/readiness decision.

This checkpoint is a bounded source candidate, not completed onboarding. MOBI-22
advisory scanner scope is unchanged; no scanner rules or bypasses were added.

## Candidate verification

On 2026-11-29 in branch `mobi-54-aaos`, based on
`9285df40dbca45026fdb53d21854b4ab69d9cf62`:

- Before repair, the independent `c18c50c` probes reproduced all three defects:
  warm `/status` waited 5004 ms on a hung target, a delayed target batch installed
  while a newer deploy was in flight, and an equal global code with no package
  for user 10 attempted to hash a null APK path. The probe's 4/4 result confirms
  those deliberately asserted bad outcomes, not correctness.
- The repaired host gather observes declared target servers in parallel through
  the existing off-thread snapshot boundary. Warm status reads cached per-server
  observations without freshening their timestamps; ordinary phone tracking
  cannot replace target observations. Status projects the live Registry, retaining
  runtime QA Resources and their serial redaction.
- Catch-up rechecks inflight under each Resource lock and after artifact
  preparation immediately before installation. Both direct and catch-up lanes
  handle absent user-scoped APK paths without hashing null, install in place,
  and refuse missing-user or wrong-byte readback. Tests use bounded policy/device
  fixtures and compare existing policy apps dynamically, not a frozen digest.
- Focused AAOS/snapshot/event-loop/runtime-QA leak suite: **58/58** passing,
  exit 0, duration 15489 ms (`mobi54-repair-focused4.log`). The actual service
  request listener served three concurrent warm `/status` requests plus `/health`
  in **1 ms each** during one hung-target background refresh. Separate real
  worker and `createAsyncAdb` child-cancellation tests passed; these are hermetic
  source proofs, not live target acceptance.
- `heavy mise run --tool node@24.15.0 check`: exit 0, actionlint clean,
  **2282/2282 tests passing**, Node **v24.15.0**, duration 152800 ms
  (`mobi54-repair-full2.log`). The first repaired full run exposed a seed-only
  status projection that hid a runtime QA Resource; the live-Registry projection
  fixed it, and the existing leak sweep passed without modifying that test.
- `mise x node@24.15.0 -- node tools/conformance.mjs`: exit 0, all six enabled
  apps (`tower-of-lost-things`, `green-in-between`, `gruvato`, `navi`, `earshot`,
  `shortwave`) reported `CONFORMANCE_OK`
  (`mobi54-repair-conformance-final.log`). This is **not** Holocene conformance.
- `git diff --check`: clean. Canonical caller/template, workflows, production
  policy/device files and conformance scanner are unchanged. Production activation
  remains held on the prerequisites above; no main merge or release is part of
  this repair.

### Polling cancellation follow-up

The source repair `b09994108fd547e191446f14a56cb74607346f5f` keeps cancellation
inside the existing `pause`/`realSleep` abstraction and forwards the CLI signal
through absent-target polling. Before repair, the three permanent regressions
failed: the default timer and real CLI SIGINT/SIGTERM waits each lasted about
3000 ms. After repair, the real child CLI returned 130/143 in 4 ms each in the
latest full run, with its Resource and queue released, no lease exports and no
subsequent discovery attempt. These hermetic fixtures are not live target proof.

Saved evidence for that exact source commit (under the active profile's scratch
directory):

- `mobi54-b099941-focused.log`: 117/117, exit 0, including phone CLI, AAOS,
  snapshot/event-loop and runtime-QA leak coverage.
- `mobi54-b099941-review-probes.log`: both independent absent-poll/CLI probes
  passed, exit 0. The CLI abort originally reproduced a 3002 ms delay with the
  Resource still held at 250 ms.
- `mobi54-b099941-conformance.log`: six enabled apps passed, exit 0; Holocene
  is still not enabled or adopted.
- `mobi54-b099941-check.log`: full Node v24.15.0/actionlint gate exited 1,
  2284/2285. The untouched emulator force-release fixture failed because its fake
  adb server exited while binding port 25205. That file passed 20/20 in isolation
  (`mobi54-b099941-emulator-isolated.log`).
- `mobi54-b099941-check-final.log`: full gate exited 1, 2284/2285, this time at
  the untouched emulator FIFO fixture's `one is queued` assertion. That case
  passed in isolation (`mobi54-b099941-emulator-fifo-isolated.log`). All three
  polling regressions passed in both full runs. **Neither full gate is green.**
- A private controlled bind collision (`mobi54-b099941-bind-attribution.log`)
  reproduced EADDRINUSE and verified failed-second cleanup and an unchanged first
  fixture's record/processes. It does **not** establish the historical bind
  failure's cause. No unrelated emulator source or fixture was modified.

The polling repair is preserved on `origin/mobi-54-aaos`. Full-green acceptance
remains unproven and must be resolved separately from the passing polling proof;
do not conceal the failed gates with isolated results. Production activation,
main merge and release remain held.

### Final green source review (2026-11-29)

The subsequent exact candidate `c05fe5ebe9bad1d7204b52ad388a4b7bb5783b5d`
passed `heavy mise run --tool node@24.15.0 check`: **2285/2285**, exit 0,
actionlint clean, 150906.71028 ms (`mobi54-c05fe5e-check.log`). Focused
AAOS/phone CLI/snapshot/event-loop/runtime-QA coverage passed **117/117**, exit 0
(`mobi54-c05fe5e-focused.log`); both original abort probes passed, and all six
enabled apps passed conformance (`mobi54-c05fe5e-conformance.log`). Real CLI
SIGINT/SIGTERM exited 130/143 in 5/4 ms with Resource cleanup in that full run.

Independent review of that exact candidate found no actionable source blockers;
the parent accepted the source evidence and directed ordinary reviewed
integration. This supersedes the earlier full-green/source-landing hold and AC5
source-check status above, without erasing the historical red gates. This
append-only documentation follow-up does not change the reviewed executable
source. Production activation, Holocene adoption/APK/target verification,
post-adoption conformance and release/deploy acceptance remain separate holds;
this is not completed onboarding or permission for a release/install.

| Acceptance criterion | Candidate status |
| --- | --- |
| AC1 verified policy onboarding | Partial: repo/package and public AAB signer evidence recorded; strict optional target policy tests preserve existing apps. Production slug/APK signer/target activation held on actual adoption and target verification. |
| AC2 schema-2 monorepo contract | Shared hooks/path/pin refusal fixtures and this contract complete. App-owned version/export hooks remain HOLOC-51 work. |
| AC3 AAOS delivery and unchanged phones | Shared routing, Resource FIFO, user-scoped install/readback, downgrade/absent/busy refusal, delayed/QA/preflight isolation covered hermetically; real device proof not performed. |
| AC4 canonical conformance | Acceptance and caller/extra-workflow refusals covered; no bypass. Live six-app check passed. Holocene adoption/conformance held. |
| AC5 regression and full checks | F1–F4 full gate passed previously; polling regressions/focused checks pass, but the latest full source gates are red on untouched emulator fixtures as recorded above. Full-green acceptance and all-policy-app conformance after adoption remain owed. |
| AC6 release procedure | Procedure and activation ordering documented; no hub release, live dry run, publish or install performed. Parent owns independent review and live readiness. |

## Release and acceptance procedure (parent-controlled, not executed here)

1. Review the source candidate and app adoption together. Keep the six existing
   policy entries and accepted caller hashes unchanged. Add only verified target
   and app pins; add release notes for the version selected by the release owner.
2. On Node 24 run `mise run check`, then `mise run conformance`. The latter must
   report every policy app, **including Holocene** once enabled. It must still
   reject a modified caller or a hub reference in the renamed web workflow.
3. From a clean reviewed main checkout use `mise run release -- X.Y.Z`. This
   executes checks/conformance, tags the exact hub version, moves `v1`, and runs
   one strict `--dry-handoff true` dry run for **every policy app**, not only Auto.
   A red proof rolls `v1` back; an unknown outcome is unproven, not green. Preserve
   the per-app run ids and rollback target recorded by `tools/release.mjs`.
4. For Auto, inspect the gate/plan/android receipts and compare their repository,
   slug, package, signer, `devices.android_target`, next version/code and exact
   Auto-only bump file list against the reviewed policy and target declaration.
   Correlate the selected Resource with its pinned adb server/AVD/user and the
   passing held target checks in the run; receipts do not independently record
   every adb identity property. An absent target is pending,
   not a live identity proof. A dry-run APK is built and verified but **never
   installed**; local bump rehearsal is rewound, no app version/tag is pushed, and
   no build, Release, Quickdrop file, Play upload or deployment event is published.
5. Install reviewed hub host tooling through the existing host release procedure
   so delayed catch-up and broker consumers use the same target-aware version.
   Confirm the Registry seed shows the real target and the default phone Pool is
   unchanged. Do not let an older catch-up read an enabled target-app policy: it
   predates target routing. Keep activation held until the target-aware catch-up
   and broker pin are installed. No new recurring task is needed.
6. Only after the parent accepts all receipts may an authorized real Auto deploy
   use `mise run deploy --dry-run false`. That is a separate live acceptance gate;
   this source work does not authorize or claim it. Verify in-place user-scoped
   readback and absence of any S26/QA/Quickdrop installation. Failed runs rerun the
   same version; never spend a second version to mask a failed delivery.

Hermetic coverage lives in `tools/ci/aaos.test.mjs`: strict policy/declarations,
canonical-caller refusals, monorepo bump rewind, APK identity/signer/version,
AVD/feature/user refusal, no phone fallback, absent/busy target, Resource FIFO and
Reservations, broker port isolation, delayed catch-up and QA/Quickdrop exclusion.
Fixture APK/adb/signing tools are explicit fakes; they are not live Holocene build
or device evidence.
