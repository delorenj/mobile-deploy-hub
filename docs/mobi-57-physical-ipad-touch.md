# MOBI-57: physical-iPad touch prerequisite checkpoint

**2026-12-04 update. The reserved host setup is complete; the physical
device prerequisite remains unavailable. No working physical-touch route is
claimed.**

- Xcode first-launch status now returns **0** on `hub-mac` (selected
  `/Applications/Xcode.app/Contents/Developer`, Xcode 27.2 / 27B52).
- The Mac’s device inventory lists the physical iPad Pro 12.9-inch (6th
  generation) as paired and booted, but its connection state is
  `unavailable`, DDI services are unavailable, and `devicectl` reports
  `AMDevicePowerAssertionCreate ... has not responded`. Its last successful
  connection was 2026-11-30. The live hub has no active Mac locks, waiters
  or Reservations.
- The physical touch bridge, exclusive lease proof, fresh app identity,
  capture, save backup/journal and verified restoration have therefore not
  been run. The checkpoint in the sections below remains the evidence for
  AC2–AC4 and must be re-evaluated when the iPad is awake, unlocked and
  reachable on the home network.

The original 2026-11-30 diagnosis follows.

**2026-11-30, 17:36–17:46 UTC. Outcome: blocked at a demonstrated reserved
host package/license boundary. No working physical-touch route is claimed.**

Target: restore ordinary input for TOLT-258; neighbouring level: **every hub QA
consumer of the physical iPad** (`belsky-doctrine`). This is a read-only diagnosis
and resumption handoff, not an implementation, setup approval, or AC2–AC4 pass.

## Authority and scope

The dispatch permits diagnosis and ordinary hub source/docs commits, but expressly
reserves host package, license, permission, credential and access changes until
applicable explicit authority is established. The Linux `~/.agents/AGENTS.md`
standing source/release approval does not grant those reserved changes. The Mac's
instructions contain no applicable setup grant. Existing host/lease docs and
vendor documentation describe procedures; neither is approval to execute them.
No agent-authored comment is used as a grant.

Only this hub document is proposed for review. No policy, lock, CLI, host service,
app/game/Forge/root source, scheduler, release, install or other repository change
is proposed. Parent owns tickets and independent review; this worker made no
Plane writes and will not merge this checkpoint before that review.

## Fresh observations

| Read-only command / inquiry | Actual result |
| --- | --- |
| `ssh -o BatchMode=yes -o ConnectTimeout=8 hub-mac 'sw_vers -productVersion; xcode-select -p; xcodebuild -version'` | macOS **26.7.3**, selected `/Applications/Xcode.app/Contents/Developer`, **Xcode 27.2 / 27B52**. |
| `ssh -o BatchMode=yes -o ConnectTimeout=8 hub-mac 'xcodebuild -checkFirstLaunchStatus'` | **69**, no diagnostic text. Repeated with `-verbose` and at **17:43:04 UTC**, also **69**. This means first-launch tasks remain, not that one specific package is newly proved missing. |
| Installed `xcodebuild -help` | `-checkFirstLaunchStatus`: “Check if any First Launch tasks need to be performed”; `-runFirstLaunch`: **“install packages and agree to the license”**. |
| `mdfind 'kMDItemFSName == *Device*Hub*.app'`; DeviceHub `Info.plist` | Existing `/Applications/Xcode.app/Contents/Applications/DeviceHub.app`; `CFBundleExecutable=DevicesTrampoline`, bundle `com.apple.dt.Devices`, version **27.2**. The updater/trampoline is the existing vendor route to investigate after setup, not a newly implemented bridge. |
| `pgrep -fl '[D]evicesTrampoline|[D]evicesUpdater|[D]eviceHub|[D]evice Hub'` | **1**, no matching process, at **17:38:46** and **17:43:04 UTC**. No Device Hub was launched by this worker and no usable control window was demonstrated. |
| `xcrun devicectl help device`; `xcrun devicectl help device simulate` | Capture/copy/info/process commands exist. No ordinary touch/HID command is exposed; `simulate` lists only biometrics/location/statusBar. Neither advertised capability nor simulator operation is physical-touch proof. |
| `xcrun devicectl list devices --json-output - --timeout 10` | **0**, physical **iPad Pro 12.9-inch (6th generation), iPad14,5**, separate from two shutdown simulators. Paired, booted, Developer Mode enabled, iPadOS **27.2.1**; local-network tunnel **disconnected**, DDI services **false** at **17:38:13 UTC**. Listing is not a live input or application readback. |
| Target-only `devicectl device info apps --device <policy iPad> --bundle-id io.lasertoast.tolt --include-container-paths --json-output - --timeout 15` | **1**, `com.apple.dt.CoreDeviceError 4`, underlying `com.apple.dt.RemotePairingError 4`: **“The tunnel connection failed while the system tried to connect to the device.”** No app inventory beyond the requested target was sought. No pairing, permissions or networking changes attempted. |
| `node tools/device/hub-device.mjs status --json` | Initially Mac **available**, no holds/waiters/reservations. At **17:40:23 UTC**, Mac **available**, with a **blocking `mac-ios` deployment Reservation** for Green In Between [run 46474393449](https://github.com/delorenj/green-in-between/actions/runs/46474393449). Reservation was created **17:38:33.806 UTC**, its grace was running **17:40:01.146–17:50:01.146 UTC**. It was left untouched. The Reservation's reachability field said reachable at a different instant; that does not erase the failed app read or prove touch. |

Read-only package inventory finds bundled `CoreTypes.pkg`, `MobileDevice.pkg` and
`MobileDeviceDevelopment.pkg`, and existing CoreTypes/MobileDevice receipts.
**Package presence/receipts do not establish first-launch completion.** The prior
TOLT report's diagnostic electing CoreTypes/MobileDevice is historical: this
worker did not reproduce that native diagnostic by launching an installer. A
bounded four-day vendor-process log query yielded no matching first-launch
messages, so no new package-election claim is made.

The [dispatch's TOLT-258 report](https://s3.delo.sh/projects/tolt/2026-11-30/t258-physical-retry-2026-11-30/t258-physical-retry-2026-11-30.md)
was fetched with `curl`. Its **1.0.0 (38)** installed version and running-container
mismatch are earlier observations, **not freshly reverified here**, because the
new target-only read failed. Do not reuse that earlier running process as
candidate-runtime evidence.

## Exact reserved boundary and owner action

**Owner: Jarad / authorized Mobile Deploy Hub Mac host operator.** Establish an
explicit, applicable grant for the selected Xcode's package installation and
license acceptance, or have that authorized operator perform it. Proposed command,
**NOT EXECUTED**:

```sh
ssh -t hub-mac 'sudo /usr/bin/xcodebuild -runFirstLaunch'
```

The selected developer directory is already the intended Xcode. Do not change
`xcode-select`, add `-checkForNewerComponents`, install another package, reset
pairing, grant Accessibility/Screen Recording, or retrieve/change credentials as
an implied extension of that command. Coordinate any live hub Mac Reservation
before setup. Do not cancel or force-release another consumer to make room.

Apple's [component installation procedure](https://developer.apple.com/documentation/xcode/downloading-and-installing-additional-xcode-components)
specifies `xcodebuild -runFirstLaunch` to install required system components.
Its DocC JSON was read successfully when the HTML extraction returned empty.
The **installed tool's own help** explicitly establishes the package/license
side effects. Successful setup is only a prerequisite: it does not prove Device
Hub can control this physical iPad. The tunnel failure is a separate current
readiness failure; its cause was not established, and first-launch setup is not
claimed to cure it.

## Executable read-only verifier

Run from the hub checkout. These commands do not approve or perform setup,
launch, touch, screenshot, data copying, pairing or permission changes. Do not
publish raw device output. The Node projection exposes only the Mac state and
hold counts, not device identifiers or household inventory.

```sh
set -euo pipefail
node tools/device/hub-device.mjs status --json | node --input-type=module -e '
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const mac = JSON.parse(text).remote_hosts?.mac;
  if (!mac) throw new Error("Mac status missing");
  console.log(JSON.stringify({at: new Date().toISOString(), state: mac.state,
    reason: mac.reason, locks: mac.view?.locks?.length,
    waiters: mac.view?.waiters?.length,
    reservations: mac.view?.reservations?.length}, null, 2));
'
ssh -o BatchMode=yes -o ConnectTimeout=8 hub-mac '
  xcode-select -p && xcodebuild -version || exit $?
  xcodebuild -checkFirstLaunchStatus
  rc=$?
  printf "FIRST_LAUNCH_EXIT=%s\n" "$rc"
  pgrep -fl "[D]evicesTrampoline|[D]evicesUpdater|[D]eviceHub|[D]evice Hub"
  printf "DEVICE_HUB_PROCESS_SCAN_EXIT=%s\n" "$?"
  exit "$rc"
'
```

Expected after authorized setup: `FIRST_LAUNCH_EXIT=0`. Nonzero, missing status,
away, or a blocking consumer means readiness is not established. A process count
alone is never a working-window/touch assertion.

## Resumption gates and TOLT handoff

1. Re-read live hub status and honor active holds, waiters and Reservations. The
   existing authorities are `tools/device/hub-device.mjs`, `claims.mjs`, the Mac
   Host Agent and `tools/ci/lib/lock.mjs`. `lease ipad` takes **`ios-lane` /
   `mac-ios` on the Mac's disk**, not a Linux lock or another store. Do not set a
   caller-specific `HUB_LOCK_DIR`, use `--no-connect` to bypass iPad reachability,
   or take an ad hoc lock.
2. Only after setup authority/readiness and a permitted test target are settled,
   acquire through the existing CLI, checking success before evaluating exports:
   `vars="$(hub-device lease ipad --for 30m --wait 2m --why 'MOBI-57 physical-touch proof' --holder mobi-57)" && eval "$vars"`.
   Stop on failure; **never eval failure stdout**. Read back the exact granted
   Lease and expiry. Release only its id/resource after restoration is verified:
   `hub-device release "$HUB_LEASE_ID" --resource ios-lane --holder mobi-57`.
   These lifecycle commands are **instructions, not executed evidence**.
3. Before launching the app or giving input, define and back up every save path
   the permitted session can alter; record hashes, path presence/absence and the
   restoration procedure in a private journal. If safe coverage cannot be proven,
   stop. Never erase household data, uninstall, clear data, downgrade or reinstall.
4. Establish an actual supported Device Hub/control window and responsive,
   correctly oriented physical-device capture. Resolve any further package,
   permission, license or access request only under applicable authority. Do not
   use private HID calls or app/test hooks as an ordinary-input substitute.
5. Under that same live Lease and data guard, freshly launch the installed target;
   independently match installed bundle/build/container to the new process and
   startup identity. Measure the actual viewport/safe rectangle. Metadata,
   orientation sensor values and old captures are insufficient.
6. Demonstrate ordinary touch with before/gesture/after captures and an observable
   application response on that physical iPad, including any required drag.
   Restore all backed-up paths, verify hashes and absence records independently,
   and record the result before releasing the Lease. Keep unredacted saves,
   process paths and device ids private; publish only safe evidence.
7. Hand the **proven** route, exact device/app identity, Lease and restoration
   receipts, capture/coordinate instructions and known limitations to TOLT PM.
   TOLT PM owns Globe Chimney, Pancake Stack and Dandelion gameplay acceptance.
   **There is no working-route handoff yet.**

AC1 diagnosis and authority boundary are evidenced; the Xcode first-launch
prerequisite was subsequently completed on 2026-12-04. AC2 physical touch,
AC3 safe capture/fresh launch/backup/journal/restoration and AC4 working-route
handoff remain **NOT RUN / NOT SATISFIED**, not waived. The physical iPad is
currently unreachable from `hub-mac`, so no further guarded device work has
been performed. No Lease, app launch/termination, device input, screenshot,
save read/write, setup, license acceptance or access change was performed by
the hub PM worker; the prior separate operator setup is not represented as an
AC2–AC4 pass.

## Source safety and checks

Base: `ea4217ca2a6282171b61aaeab62ab237017fb3fd`. Own isolated Worktrunk branch:
`mobi-57-physical-touch-20261130`; no project Worktrunk hooks were configured.
Shared main's existing `.handback/` and all other workers' worktrees were left
alone. This document is a checkpoint pending parent-independent review, not a
landed implementation.

- `mise x node@24.15.0 -- node --test tools/device/lease-lane.test.mjs tools/ci/ios-contention.test.mjs tools/ci/reservation.test.mjs`:
  **exit 0, 45/45**, no fail/cancelled/skipped/todo. These hermetic tests exercise
  the existing shared Mac FIFO, deploy/catch-up exclusion and Reservation grace;
  **they are not real-device touch/exclusion proof**.
- `heavy mise run --tool node@24.15.0 check`: **exit 0**, actionlint clean;
  main suite **2521 tests, 2519 pass, 2 timing cases deferred, 0 fail**,
  **154349.207642 ms**; dedicated timing pass **2/2**, **1319.73654 ms**.
  All executable source is unchanged from that run. Private raw log is retained
  only in the active profile's scratch directory, not committed or published.
- An initial focused command named a nonexistent `tools/ci/lock.test.mjs`; Node's
  mixed-path invocation misleadingly ran the other 18 tests, and a separate
  invocation correctly refused that nonexistent path. The authoritative **45/45**
  rerun above uses the actual `reservation.test.mjs` path.
- The first macOS process-count attempt used unsupported `pgrep -c`; it is not
  evidence. The corrected actual executable-name scans above were executed.
- The documented read-only verifier was executed from its fenced block at
  **17:46 UTC**: Mac available, **0 locks / 0 waiters / 1 Reservation**,
  `FIRST_LAUNCH_EXIT=69`, no matching Device Hub process; the complete shell
  verifier propagated **69** rather than masking it behind the status command.
- Hindsight recall failed with **invalid API key**, including an explicit retry
  against `https://api.hs.delo.sh`; no credentials or configuration were changed.
  Diagnosis relies on current source/vendor output, not missing recall.
