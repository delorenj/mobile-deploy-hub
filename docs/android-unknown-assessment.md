# Android unknown smoke assessment

An `adb` error after dispatch is not evidence that an activity failed to start or that its smoke passed. Do not rerun `recover-android`, delete or edit its journal, manually alter a pointer, or rerun the original workflow. The unknown transaction continues fencing future actions whether or not an assessment exists. This assessment does not settle delivery or change the original receipt.

After the reviewed release is installed on both hosts and old consumers have been excluded, obtain the exact request from the recovery checkpoint into a newly created private directory. Create the request with an exclusive file create (no pre-existing symlink or file), and use Node 24. Run only under the separate MOBI-101 handoff.

```sh
set -eu
umask 077
d=$(mktemp -d "$HOME/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/mobi102-handoff.XXXXXXXX")
chmod 700 "$d"
curl --fail --silent --show-error 'https://s3.delo.sh/projects/mobile-deploy-hub/2026-12-13/mobi101-recovery-checkpoint/request.json' | node -e 'const fs=require("node:fs"); const p=process.argv[1]; const fd=fs.openSync(p,"wx",0o600); process.stdin.pipe(fs.createWriteStream(null,{fd}));' "$d/request.json"
chmod 600 "$d/request.json"
node "$HOME/.local/share/mobile-deploy-hub/current/tools/catchup/catchup.mjs" inspect-android-unknown "$d/request.json"
node "$HOME/.local/share/mobile-deploy-hub/current/tools/catchup/catchup.mjs" assess-android-unknown "$d/request.json"
sha256sum "$HOME/.cache/mobile-deploy-hub/locks/recovery/bb5a3b72152516c7cdb916aa69b3a383651c49408e02597e4992996466ac98f5.json"
```

The file contains exactly `slug`, `repo`, `version`, `code`, `key`, `sha256`, `bytes`, `signer_sha256`, `commit`, `run_id` (string), `attempt`, `target`, `serial`, `port`, `user`. Both commands validate the exact request against the journal and validate the current pointer independently. The current Android pointer must either match the original failed/manual or exact scheduled block, or be a valid later release under the hub's version-then-code ordering. A later block is only an observation, not evidence of the original failed pointer or outcome. They require a private, owner-controlled regular request file, and refuse a symlink. The expected canonical digest is `eb8329aa37c8d39961cbc4cfd3705ae9b73227c986add721f5f023ad6c4009ed`.

`HUB_ANDROID_UNKNOWN_ASSESSMENT` with `outcome:unknown` and exit 0 is an assessment, **not success or recovery**. Inspect is advisory and does not acquire a target. Assess uses the existing target FIFO and S3 lock, creates a separate record, and never touches the device. Schema 2 preserves the complete first-observed document and its canonical digest alongside the Android block; repeats validate all three with the full pointer and policy validator and return the original record without rewriting it. The digest detects inconsistency, not coordinated tampering by someone able to rewrite the protected record. Legacy schema 1 has no saved full document: it is returned unchanged only when the fresh current document still hashes to its original digest and contains the same Android block. If it has advanced or otherwise changed, assessment refuses; never reconstruct an earlier document, overwrite the old record, or roll back a pointer. `HUB_ANDROID_UNKNOWN_REFUSED` exit 2 means invalid, unverifiable or conflicting evidence; `HUB_ANDROID_UNKNOWN_ERROR` exit 1 means an operational failure. Stop on either; never repair by editing original state.

## When the attempt's build is gone from the target

An unknown attempt keeps every later install of that app on that target out. Once another build of ours runs there, its outcome no longer matters, and one command records that (MOBI-117), with the same private request file:

```sh
node "$HOME/.local/share/mobile-deploy-hub/current/tools/catchup/catchup.mjs" supersede-android-unknown "$d/request.json"
```

It reads the target twice (version, code, APK sha256, signer, install generation) and refuses unless the installed build is newer than the attempt in both version and code, or older in both, and carries the policy's signer. An older build means the target was rolled back, for example an emulator started from a snapshot taken before the attempt: Android itself never goes back to an older build. It installs and launches nothing, and leaves the journal, the pointer and any failed receipt as they are. The record, `recovery-dispositions/<recovery id>.json` beside the journals, says `superseded, outcome unknown` (newer build) or `rolled back, outcome unknown` (older build), with `smoke_verified: false`: it never says the attempt worked or failed. It is bound to the journal's sha256, so a changed journal or a damaged record is fenced again. Repeating the command returns the first record (`created: false`). The next catch-up pass or deploy then goes ahead and keeps the old journal as `recovery/history-<recovery id>.json`.

A target that is not connected, or that still runs the attempt's own build, cannot be settled this way. The dedicated QA phones need no command: the next newer build replaces a launch check there that crashed or never answered, and the old transaction is kept in `recovery/history-<id>.json` as it was (MOBI-137). An install or event still in doubt stops there too.

## Read-only transport correlation

The [MOBI-101 recovery checkpoint](https://s3.delo.sh/projects/mobile-deploy-hub/2026-12-13/mobi101-recovery-checkpoint/README.md) contains the command log, journal snapshot, pointer observation and device-log excerpt. Preserve and hash the original files and any already-existing host ADB and device logs; record their source, collection time, completeness, truncation and clock domain. Verify the request, journal byte hash, recovery ID and original run/attempt/commit against the checkpoint. The pointer snapshot and pre-dispatch installed generation are historical observations, not proof of a completed smoke.

1. From preserved host evidence, identify the exact command invocation and start/end interval, its PID and parent, ADB client and server PIDs and executables, server host/port, serial, exit or signal, and transport connection identity **if actually captured**. Join a disconnect to that command only if the recorded connection and process identities uniquely establish it; proximity, port or serial alone is not enough. Record missing or rotated evidence as unavailable.
2. From preserved device evidence, identify the boot ID, Android user, production package/component, UID, process PID **and process-start identity**, and ordered activity/crash events. Separate other commands and the `.qa110` QA package/launch from the production attempt; PID reuse or a matching activity alone is not a join. Note missing baselines, gaps, concurrent launches and incomplete observation windows.
3. Establish host and device clock domains and uncertainty from contemporaneous evidence. If a future operator is **separately authorized** to make non-dispatch read-only device measurements, bracket a device wall/monotonic/boot reading with host wall and monotonic samples; compute an offset interval widened for timestamp resolution, transport and execution delay, and possible clock adjustment. Repeat to bound drift, and compare only within a demonstrated same boot and valid interval. A measurement taken later cannot reconstruct an unmeasured historical offset or prove past clock stability. This procedure authorizes no device access or dispatch.
4. Attribute a transport event only with an unambiguous command → client/server connection → device/user/component → process-start join, bounded time uncertainty and complete relevant original observation. Conflicting candidates, overlapping uncertainty, missing identifiers, clock changes or log gaps leave the correlation and cause **unknown**. Even a proven transport cause does not establish smoke success; never promote the assessment based on a later healthy process, `Starting: Intent`, a nearby disconnect, or absence of a logged crash.

For this checkpoint, ADB exited 255 after printing `Starting: Intent`; the nearby disconnect is plausible but not proven to have caused it. The host and device clocks were not bounded, and the QA launch was separate. The dispatch outcome and smoke result remain unknown.
