# Mobile Deploy Hub: features

Repo: https://github.com/delorenj/mobile-deploy-hub (public). Local checkout: `~/code/mobile-deploy-hub`. pjangler project `mobile-deploy-hub`, Plane board `MOBI`. Full reference: [README.md](../README.md); design of record: [design-hub-v1.1.md](design-hub-v1.1.md).

What it is: one shared deploy pipeline (a reusable GitHub workflow, a composite action, Node tools and one policy file) that every mobile app calls. The policy apps are Tower of Lost Things, Green In Between, Gruvato, Navi, Earshot, Shortwave and Holocene Auto (activation candidate; [readiness holds](android-automotive-monorepo.md#mobi-54-activation-candidate-2026-11-30)). Each app carries only a thin caller (`.github/workflows/deploy.yml`), a manifest (`tools/ci/mobile-deploy.json`) and the `mise run deploy` task.

## Deploying

- **One front door per app:** `mise run deploy` (dry run) and `mise run deploy --dry-run false` (real). It dispatches the workflow, watches it and ends `DEPLOY_GREEN`, `DEPLOY_RED` or `DEPLOY_UNKNOWN`.
- **Version bump:** patch, minor or major, committed and tagged on `main` by the hub only. A version is never reused, and a red run after its bump is finished with `gh run rerun <id> --failed`.
- **Android:**
  - build and signer pin check;
  - `adb install -r` on the S26, or the verified Resource/user selected by policy `android.target`, then readback of version, code and APK sha256;
  - Quickdrop copy (only when the S26 syncs from the LAN);
  - private GitHub Release `vX.Y.Z`.
- **iPad:**
  - the Mac builds and signs (development);
  - `devicectl` install, with readback;
  - over-the-air install link (`manifest.plist`).
- **TestFlight:** upload and assign to the app's beta groups (policy `testflight.groups`, default Owner Testing). Owed by every deploy of an app whose manifest declares `ios.store` (policy `completion.required.testflight: store`, MOBI-52): a real run that leaves the iOS lane out is refused before a version is spent, and `--testflight false` changes nothing. An unavailable iOS lane (Mac offline or over its metered budget) still skips TestFlight with it, because `lane_unavailable` is `skip`. README, "Deploy policy", has the completion block.
- **Play internal track:** upload with `--play`, keyless via Workload Identity Federation. The upload is checked byte for byte against Play's own sha256 of what it stored (`HUB_PLAY_BUNDLE_VERIFIED`), the exact AAB is retained (the app's private Release, else `play-bundle` on big-chungus's disk for 14 days), and `play_readback=<versionCode>` on a dispatch is a read-only readback (the bundle's sha256 and the Google-generated universal APK as a run artifact; nothing on Play changes).
- **Away devices are `pending`, not failures:** a catch-up job installs the build when the device comes back. It runs every 2 min for the S26 (big-chungus) and every 5 min for the iPad (the Mac), and never while the app is on screen.
- **Mac awareness:** home, metered or offline is decided at the gate. The iPad lane is skipped when the Mac is offline or a metered link would exceed its data budget. A watchdog cancels an iPad job stuck waiting for its runner.
- **Downgrade guards:** never installs an older build over a newer one; never uninstalls or clears data on a phone. A hub-owned emulator (an `android_targets` entry with an `avd` and an `emulator-N` serial) under a foreign signer is migrated by catch-up itself: uninstall, install, read back (MOBI-62).
- **One Bloodbank event per run attempt** (`bloodbank.project.deployment.completed`/`.failed`) with each device's status. ntfy notifications carry the install links.
- **`deploy:train`** (in the hub): follows policy order (Tower, Green In Between, Gruvato, Navi, Earshot, Shortwave, Holocene Auto), stopping at the first red run. Auto remains held until its documented activation prerequisites are complete.

## Rules (the policy)

- **One policy file**, `tools/ci/policy.json`, read from the pinned hub tag: the apps and their pinned package, bundle and signer; bump levels; event rules; delivery targets; Mac data budget; catch-up cadence.
- **Caller allowlist:** an app's `deploy.yml` must be a verbatim copy of `templates/deploy.yml`, checked by hash.
- **Conformance:** no app may bump, tag, `gh release create`, upload to TestFlight or install a release build outside the hub.
- **Releases of the hub itself:** `mise run release -- X.Y.Z` tags, moves `v1`, and proves the release with one dry run per app; `v1` moves back on red.

## Hub status and capacity

- **Signals:** the Hub API's `/status` and stream frames carry the hub's `starving`, `pending`, `away` and `retire` judgements. Thresholded entries include absolute times; `hub-device status` displays entries due by its own clock and exposes the served signals in JSON. The hub, not each client, computes the judgement. See [the API contract](hub-api-contract.md).
- **Capacity estimate:** `GET /capacity` and `hub-device capacity` answer how much waiting one more device could save for a Pool or Resource over a window, using the Event Log. The answer includes measured figures, a replayed range, sample and flags; a modelled point is included only when its assumptions hold. See [the capacity release notes](hub-releases.md#v1265).
- **Health probe:** a one-shot probe reads the Hub API's `/health` and `/status` and writes bounded Prometheus gauges to a node-exporter textfile. Candybar's `mobile-deploy-hub-health` job schedules the installed probe every two minutes; the manifest creates the job paused, and it must be resumed only after a release containing the probe is installed. An unavailable API produces `up 0`; a failed textfile write fails the probe. See [the job desk](../.candybars/mobile-deploy-hub-health/README.md).
- **Host smoke:** `mise run hosts:smoke` has default-on signals, capacity and probe phases, individually skippable with `--no-signals`, `--no-capacity` and `--no-probe`. Signals checks both status surfaces on a test phone; capacity compares API and CLI answers; probe checks the existing textfile without running the probe. The capacity and probe phases are read-only. See [the smoke implementation](../tools/hosts/smoke.mjs).

## The build directory (what https://s3.delo.sh/builds shows)

- Written by the run's `deliver-android` and `deliver-ios` jobs to the MinIO bucket `builds`. Device statuses are later updated by the catch-up jobs.
- `builds/index.json` and `index.html` cover every app; `builds/<slug>/latest.json` is the per-app delivery contract (version, commit, run, each platform's artifact, sha256 and device status); `builds/<slug>/index.html` holds the install buttons and history.
- TestFlight and App Store Connect state (processing, review, availability) is **not** recorded there today.

## Shared phones and emulators

- **`hub-device`:** FIFO leases on the shared S26 and S24 (`lease`, `release`, `run`, `status`), plus a throwaway emulator pool with identity-checked teardown. A waiting `lease` prints the wait line (`HUB_LOCK_WAIT ... position=<n> eta=<lo>-<hi>`) on stderr; `status` shows every waiter (Lease, deploy job, catch-up) with its position and live ETA, and a RESERVATIONS section for the runs holding a place; `release job:...` is refused with the run to cancel. `discover [--json]` lists the devices the host can see that no Resource names (the hub's adb server over its read-only wire on Linux, never started or connected; `devicectl` on the Mac). `lease|run --match key=value[,key>=n]` takes a phone by Capability through the one pure matcher (`tools/registry/match.mjs`): one Pool request that holds a place in every match's queue (`phone` does too: the identical ticket in each phone's queue, the winner withdraws the rest, one wait line with the earliest ETA, `status` lists it once with `positions`), a dedicated-QA phone only when named or asked for, `HUB_NO_MATCH` (2) at once when nothing fits and `HUB_DEVICE_AWAY` (75) when every match is away.

## Implemented but not activated by the current policy (hub `main`)

- `mise run ship`: dry run, then real run on the same commit, then a completion verdict. The released policy's `completion` block (`devices: never`, `testflight: store`, `lane_unavailable: skip`, `reruns: 0`) owes TestFlight for `ios.store` apps but not device arrival, and runs no automatic rerun.
- The rest of the strict `completion` contract (`devices: lanes`, `lane_unavailable: refuse`, `reruns: 1`) is implemented and tested but not turned on: it is a policy decision. The stricter evidence checks drafted on the TOLT-76 branches (exact-build Store proof, run-bound completion proof at release, no empty strict completion) were never landed; they stay on the unmerged `tolt-76-*` branches pending that decision (MOBI-69).
- Store preflight (when TestFlight is requested) and duplicate App Store upload avoidance on rerun.
- **Per-app TestFlight policy (JIMB-466, hub `main`; reaches apps with the next `v1` release):** the `apps.<repo>.testflight` block names the beta `groups` an app's `assign` hook gives each build to (default Owner Testing, passed to hooks as `HUB_TESTFLIGHT_GROUPS`) and the `train` of its iOS marketing version (`patch`, the default, or `minor`: `0.3.7` ships to TestFlight as `0.3.0` while the build number keeps climbing, so Apple's per-version Beta App Review is not repeated for patch deploys). The plan prints `HUB_TESTFLIGHT_PLAN` and records `ios_version` and the groups in its receipt; the iOS hooks see `HUB_IOS_VERSION`. An optional `ios.store.review` hook records Apple's beta review state in the store receipt and the completion reason. README, "TestFlight groups, the iOS version train and the 90-day clock", has the contracts and the 90-day build-expiry rebuild cadence.

## Not built

- A status CLI (`mhub status`) listing every managed app's platforms, versions and TestFlight/App Store review state.
- Durable TestFlight tracking after the run (processing to valid to assigned, review status in `latest.json`, the event and the completion verdict: "uploaded" is not yet told apart from "testers can install" there; the review state is in the run's receipt only).
- A Candybar job that rebuilds an app's TestFlight build before its 90-day expiry (the cadence is documented; the clock is not created by the hub).
- Catch-up heartbeats, so "pending" proves the catch-up is actually running.


### macOS builds

Policy-approved desktop apps publish separately from mobile lanes. From big-chungus run `mise -C /home/delorenj/code/mobile-deploy-hub run publish:mac -- --slug wingman --dmg /absolute/path/Wingman.dmg --version 1.2.3 --build 1 --commit <full-git-sha> --min-macos 13.0 --arch arm64`. Add other apps to `desktop` in `tools/ci/policy.json` through a hub policy release; regenerate the bucket policy with `node tools/bucket-policy.mjs write`, then apply it through the normal release procedure. DMGs and desktop pointers are intentionally anonymous; no bucket listing is granted. Publication validates the DMG trailer, enforces forward-only versions and immutable current object bytes, verifies anonymous SHA-256 readback, renders the shared index under its lock, and keeps only the current DMG. It does not verify Apple signatures or notarization; the producer must do that. `index.json` retains its mobile fields and adds `desktop`.
