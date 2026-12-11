# Physical iPad touch (WebDriverAgent, existing hub Lease)

## Status and limits

Historical normal touch worked over Wi-Fi on 2026-12-05. The published proof below
used unsafe older helpers: it **does not qualify this repaired route**, pre-launch
save safety, or current exclusive ownership. Source regressions are not physical
acceptance. MOBI-57 still needs independent candidate review and a fresh supervised
physical proof; gameplay belongs to TOLT-258 / TOLT PM.

The native attempt against `16c9b4f` was rejected and independently recovered:
its raw executable-URL comparison missed a live process, so that S0 is **not a
qualified stopped baseline**, despite byte equality. Post-create identity failure
also exposed missing cleanup receipts. Do not reuse that attempt/session as proof;
the fixes below require a new reviewed candidate and fresh stopped S0.

This route controls only the installed `io.lasertoast.tolt` on QA iPad
`00008112-000138390CFB401E`. It never installs, builds the game, changes versions,
erases data, or touches `io.automaticai.towerofdumbthings`. It uses Node 24 ESM on
hub-mac and the **existing Mac-disk `mac-ios` Lease** from `hub-device lease ipad`.
There is no new lock or queue. The helpers read `liveLease` from
`tools/ci/lib/lock.mjs`, check Lease id/holder/local host/expiry/inode, and fence
in-flight calls and runner/session process lifetimes. Exported variables alone
are not authority. Do not copy just a shell script; use a reviewed hub checkout
with its `tools/ci/lib` dependencies. The `.zsh` files are thin compatibility
entrypoints with the same new arguments as the `.mjs` files.

The supervisor is the sole WDA HTTP sender for **all** requests, including
session deletion. A private per-runner Unix socket uses mutual HMAC challenges
bound to a random 256-bit instance key and high-resolution monotonic startup
value stored in private runner/session receipts. In addition, each iPad supervisor
and child identity is read from macOS `proc_pidinfo(PROC_PIDTBSDINFO)` as PID,
process state and kernel start seconds plus microseconds in the same observation.
The watchdog, client and supervisor all require the matching live identity; no
`ps lstart` fallback authorizes iPad work. Reused PIDs, zombies, malformed or
unavailable observations refuse. The shared lock library's identity format is
unchanged. Node 24 supplies socket and crypto primitives. On supported hub-mac,
`/usr/bin/xcrun clang` (provided by the already-required Xcode toolchain) compiles
the small embedded C helper to a private temporary directory once per process;
the helper is removed when that process exits. If compilation, execution or
identity lookup fails, iPad operations refuse; do not bypass it or use `ps`.
Abrupt process death may leave a private helper directory for later manual cleanup.
Protect the private state directory and receipts;
the key is an operational capability, not a defense against a hostile same-user
process that can read those files. The complete socket pathname must be at most
103 bytes; use a shorter private state directory if refused.

The supervisor checks the live Lease and runner child before dispatch and monitors
them during requests. Shutdown aborts in-flight work and closes IPC; abrupt death
closes the sender and prevents later dispatch. HTTP abort cannot retract a touch
or other command already received by WDA, and a death after session creation but
before its reply is recorded can leave an unjournaled WDA session. A successful
creation reply is journaled by the supervisor before post-response fence checks
or forwarding the reply. No source test substitutes for native Mac/device proof.

## Diagnose first (read-only, no Lease required)

```sh
ssh -o BatchMode=yes -o ConnectTimeout=8 hub-mac '
  xcode-select -p
  xcodebuild -version
  xcodebuild -checkFirstLaunchStatus
  D=00008112-000138390CFB401E
  xcrun devicectl device info displays --device "$D"
  xcrun devicectl device info lockState --device "$D"
  xcrun devicectl device info details --device "$D"
'
hub-device status --json
```

Healthy historical readings were `backlight is on and active` and device state
`connected`. Pairing/listing alone does not prove a working tunnel or app inquiry.
If disconnected, report the actual CoreDevice/tunnel error and stop. If first
launch/setup is incomplete, record the exact status; do **not** run
`-runFirstLaunch`, accept licenses, install packages, change signing/keychain,
pairing, permissions, credentials, Developer Mode or any iPad setting under this
handoff. Build/sign/setup is outside the already-built runner route below.

`Timed out while enabling automation mode` was previously blamed on Enable UI
Automation and Auto-Lock without checking either. Both settings were already
correct. Do not repeat that guess or claim a specific cause from that timeout
alone. `/wda/lock` also timed out historically; do not use it as a lock test.
Device-side diagnostics, if already captured: `xcrun xcresulttool export diagnostics
--path <Test-*.xcresult> --output-path <private-dir>` includes `testmanagerd.log`.

## Safe executable order (TOLT PM handoff)

Use the reviewed candidate on **hub-mac**. No device mutation is authorized merely
by reading this document: the parent arranges independent review before live proof.
The prebuilt WDA project is `~/code/_tools/WebDriverAgent/WebDriverAgent.xcodeproj`,
scheme `WebDriverAgentRunner`, historically derived data `/tmp/wda-dd`. If that
prebuilt runner is missing or demands setup/signing changes, stop and report it;
do not rebuild/reinstall or use `-allowProvisioningUpdates` as a workaround.

### 1. Acquire the existing iPad Lease, then transfer the successful exports

On the operator host, after checking status:

```sh
vars="$(hub-device lease ipad --for 40m --wait 2m --why 'MOBI-57 reviewed physical touch proof' --holder YOUR_HOLDER)" && eval "$vars"
```

Do not evaluate output on failure (exit 75 is `HUB_DEVICE_AWAY`, not shell code).
Forward the successful `HUB_LEASE_ID` and `HUB_DEVICE` to each Mac shell; do not
acquire a second Lease on the Mac. In **both** Mac shells use the exact holder:

```sh
export HUB_LEASE_ID='SUCCESSFUL_LEASE_ID' HUB_DEVICE=ios-lane HUB_IPAD_HOLDER='YOUR_HOLDER'
# cd to the reviewed mobile-deploy-hub checkout on hub-mac
export PROOF="$HOME/.local/state/mobile-deploy-hub/ipad-proof-$(date +%Y%m%d-%H%M%S)"
umask 077
mkdir -p "$PROOF"
```

Use the **same absolute `PROOF`** value in both shells. Keep private save bytes and
journals off public artifact storage and out of git. Do not override `HUB_LOCK_DIR`:
the Mac helpers must read the same root as the Mac hub runner/host agent. If the
installed runner uses an explicit root, use that exact root, never a new one.

### 2. PRE-LAUNCH baseline — before WDA, session creation, launch or input

```sh
node tools/device/ipad-tower-save.mjs backup "$PROOF/S0"
node tools/device/ipad-tower-save.mjs verify "$PROOF/S0"
```

The helper freshly resolves the bundle id to its installed container/version/build,
normalizes native `file:///...` executable URLs (including escaped names) to
validated absolute device paths, and terminates only processes in that exact bundle
path. Unrecognized/decorated/non-local paths refuse the whole inquiry, never imply
stopped. It **confirms stopped**, copies all five save/bookkeeping files, hashes
them, and confirms a second device read
while stopped before publishing `journal.json` and `SHA256SUMS`.
Files are `progress.json`, `discovery-identity.json`,
`native-launch-installation.json`, `native-launch-outbox.json`, `diag.log` under
`Documents/`; content caches are untouched. Successful S0 is read-only, and **any
existing destination (even incomplete) is refused**. Never retry into S0 or remove
it. A failed backup leaves its partial directory for diagnosis; choose a new path
only after the failure is understood. No usable journal means no launch.

If any original file is absent/unreadable, the route refuses before WDA starts.
Absence is preserved by **not launching and not restoring/deleting anything**;
it does not synthesize an empty file or guess that a copy error means absence.
A target requiring absent-file restoration is not qualified by this helper; stop
and retain the error instead of creating a save or deleting household data.

Keep a second private copy **off the Mac before continuing**, preserving S0 bytes
and verifying `SHA256SUMS` there (for example `scp -r` to a new private operator
path, then `shasum -a 256 -c SHA256SUMS` in that copy). Never replace the original
with the off-host copy as part of a routine retry.

### 3. Start one fenced foreground runner (Mac shell A)

```sh
node tools/device/ipad-wda.mjs runner "$PROOF/touch" "$PROOF/S0" \
  "$HOME/code/_tools/WebDriverAgent/WebDriverAgent.xcodeproj" /tmp/wda-dd
```

This starts only `xcodebuild test-without-building` after verifying S0 again.
Wait for `RUNNER READY`. Keep shell A open; no raw background xcodebuild, `pkill`,
global `/tmp/ipad-wda.sid`, URL override or unowned existing runner is supported.
A supervisor plus child watchdog kills its exact xcodebuild process group on
Lease expiry/replacement, signal or supervisor death. Runner records bind the
Lease and process start times, so stale state/PID reuse cannot authorize input.
The monitor is bounded to this invocation/Lease, not a recurring scheduler.

### 4. Fresh installed identity and physical before/action/after (Mac shell B)

```sh
node tools/device/ipad-wda.mjs launch "$PROOF/touch" "$PROOF/before.png"
# Inspect the private image and choose a normal, non-destructive point.
node tools/device/ipad-wda.mjs tap "$PROOF/touch" X Y "$PROOF/after-tap.png"
# Only if a drag is part of the approved physical proof:
# node tools/device/ipad-wda.mjs drag "$PROOF/touch" X1 Y1 X2 Y2 "$PROOF/after-drag.png"
```

Replace X/Y with integer **window points**, not pixels. Historical window was
768x1024 and screenshots were 1536x2048 (2x); a landscape iPad may return a
rotated portrait app image. Determine orientation from the fresh image, not an old
coordinate. Normal W3C touch actions use pointer type `touch`; `/wda/tap/0` was not
available in the historical runner.

`launch` checks the stopped S0 before session creation. On successful creation it
immediately records the valid session id and current Lease/runner lifetimes as a
**cleanup-only** `touch/session.json`. Failed later identity/foreground/capture
checks leave that receipt usable by `end`, but never by input or capture commands.
Only after all launch checks/capture succeed is it promoted to a ready receipt
with fresh installed bundle container/version/build and process identity.
Every gesture/capture checks that same process, WDA app state `4`, and active app
bundle/PID. Transport, HTTP, JSON, WDA protocol/session/gesture or foreground errors
are failures; a later screenshot cannot mask them. Evidence filenames must be new.
There is one launch per runner state; to repeat, finish restoration first and use
a new runner directory with the same untouched S0. A launch itself can rewrite
bookkeeping, even if no gesture succeeds. TOLT-258 alone owns gameplay acceptance.

### 5. End session, stop runner, restore S0, verify BEFORE releasing Lease

```sh
node tools/device/ipad-wda.mjs end "$PROOF/touch"
```

Run `end` even when `launch` failed after session creation: it deletes only the
recorded owned session, without requiring the identity checks that just failed.
It still requires the same live Lease and runner lifetimes and acknowledged WDA
deletion; an empty/invalid receipt is not cleanup authority.

Then Ctrl-C the supervisor in shell A and wait for it to exit; the expected
`REFUSED: ... interrupted` is a nonzero shutdown, not touch success. Never kill
unrelated xcodebuilds. In shell B, while the **same Lease is still valid**:

```sh
node tools/device/ipad-tower-save.mjs restore "$PROOF/S0"
node tools/device/ipad-tower-save.mjs verify "$PROOF/S0"
```

Restoration validates the entire original file set/journal/hashes **before any
termination or save write**, rechecks installed identity, requires confirmed
termination, writes only validated snapshot bytes (no content removal), and reads
every file back while stopped. `VERIFY OK` requires equality for all five files.
Do not fresh-launch after this final verification: launch changes bookkeeping.
If a visual comparison is needed, perform it before a final stop/restore/verify.

On **any** failure after launch: stop input, retain S0, end session if possible,
stop this runner, and restore/verify while owned. If ownership expired/changed,
helpers refuse further writes: coordinate a fresh normal queued Lease, recheck
installed identity and restore the validated original before any further test.
Never force-release a new owner, override a Reservation, delete files, reinstall,
or silently call a partial restore success. Device I/O cannot be transactional;
a failed copy may leave a partial restore, requiring the original S0 and retry
under exclusive ownership. Leave this visible to the parent/next operator.

Only after stopped verification and runner shutdown, release from the operator
host:

```sh
hub-device release "$HUB_LEASE_ID" --resource ios-lane --holder YOUR_HOLDER
hub-device status --json
```

## Independent/live proof still required

- Review the exact candidate and run `mise x node@24 -- node --test
  tools/device/ipad-safety.test.mjs`; full `heavy mise run check` must pass.
- Before and during the proof, retain redacted `hub-device status --json` showing
  the same Mac `mac-ios` Lease. Demonstrate supported deploy/Reservation exclusion
  through the hub's existing queue (no actual deploy/reinstall/version bump; no
  bare mkdir/second root/forced release). Source FIFO tests alone are not live proof.
- Retain fresh installed identity/session receipt, physical before/normal-touch/after
  images, pre-launch private S0 and a second off-host copy, and stopped final
  verification. Keep save bytes private; publish only redacted evidence through the
  normal artifact route. Independently compare the final journal/readback.
- Give TOLT PM the reviewed hub SHA, this executable sequence, device/bundle/Lease
  names, private recovery location and safe failure procedure. Do not hand off a
  reusable stale session or claim TOLT-258 gameplay passed.

## Historical evidence (not repaired-route acceptance)

- https://s3.delo.sh/projects/tower-of-lost-things/2026-12-05/mobi57-ipad-save-restore-proof/index.html
- https://s3.delo.sh/projects/tolt/2026-12-05/mobi57-ipad-touch-proof/index.html

These show earlier captures/restoration claims. Independent review found the old
backup retry, identity/termination, lease and WDA error boundaries unsafe, and
its launch preceded S0. Do not use those assets as proof of the repaired sequence.
