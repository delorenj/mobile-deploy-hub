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

The file contains exactly `slug`, `repo`, `version`, `code`, `key`, `sha256`, `bytes`, `signer_sha256`, `commit`, `run_id` (string), `attempt`, `target`, `serial`, `port`, `user`. Both commands validate the full request against the actual journal and current pointer. They require a private, owner-controlled regular request file, and refuse a symlink. The expected canonical digest is `eb8329aa37c8d39961cbc4cfd3705ae9b73227c986add721f5f023ad6c4009ed`.

`HUB_ANDROID_UNKNOWN_ASSESSMENT` with `outcome:unknown` and exit 0 is an assessment, **not success or recovery**. Inspect is advisory and does not acquire a target. Assess uses the existing target FIFO and S3 lock, creates a separate record, and never touches the device. A repeat returns the original record. `HUB_ANDROID_UNKNOWN_REFUSED` exit 2 means invalid or conflicting evidence; `HUB_ANDROID_UNKNOWN_ERROR` exit 1 means an operational failure. Stop on either; never repair by editing original state.

The checkpoint's nearby ADB disconnect is only a plausible explanation for exit 255. Host/device clocks are uncorrelated and the QA launch is a separate package. Matching timestamps, a PID or `Starting: Intent` alone do not prove causation or smoke success.
