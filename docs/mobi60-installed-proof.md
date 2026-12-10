# MOBI-60 installed subscriber proof

This is an isolated real-host integration proof, not a physical-device test. The
Node process is the installed v1.2.92 subscriber entrypoint; the API listener and
Registry writer are the installed release's real implementations. An owned fake
`adb` answers only `devices` and one read-only `getprop`. The temporary Registry,
journal, broker and evidence are confined to an owned scratch directory. The
broker has the canonical stream names and subject sets but test retention; no
production stream, service or inventory is touched. Valid commands are checked
and published through canonical `bb-emit`; the deliberately invalid first command
is published raw only to the private broker after `bb verify-envelope --schema`
refuses it. Every captured reply and fact is checked both as the actual envelope
by `bb verify-envelope --schema` and via `bb-emit --check` reconstruction.

## Repeat on big-chungus

Requires bubblewrap with a working isolated network namespace, the installed
v1.2.92 release, Node 24.15, Bloodbank checkout, and a local `nats-server` binary.
The installed consumer pins the API port and bb-emit defaults to NATS port 4222;
**never run the harness on the host network**, even if an alternate broker is
available. It checks that `HOSTNET` differs from its own network namespace and
requires a fresh directory under the PM profile scratch. The read-only bind of
`/` and the single writable scratch bind prevent accidental writes to host state.

From this checkout, use a fresh directory each run (substitute the local NATS
binary path):

```bash
BASE=/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch
ROOT=$(mktemp -d "$BASE/mobi60-proof-XXXXXXXX")
cp /path/to/nats-server "$ROOT/nats-server"
HOSTNET=$(readlink /proc/self/ns/net)
bwrap --unshare-net --die-with-parent --ro-bind / / --bind "$ROOT" "$ROOT" \
  --proc /proc --dev-bind /dev /dev --setenv PROOF_ROOT "$ROOT" \
  --setenv PROOF_ISOLATED yes --setenv HOSTNET "$HOSTNET" \
  /home/delorenj/.local/share/mise/installs/node/24.15.0/bin/node \
  tools/device/enroll-installed-proof.mjs > "$ROOT/run.log" 2>&1
printf 'exit=%s\n' "$?" >> "$ROOT/run.log"
```

The namespace must have loopback enabled; refuse a failed namespace setup, do
not retry without `--unshare-net`. The harness shuts down only its own broker,
subscriber and API listener; the scratch directory remains as evidence. It
retains the broker stream files, status, consumer log, fake-adb calls, journal,
Registry and `evidence.json`. It emits no pairing codes. A malformed request is
deliberately injected raw because bb-emit rejects invalid envelopes; its reply,
and the corrected command sharing its correlation, travel through the subscriber.

## 2026-12-10 handback

Run: `/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/mobi60-ac6-run7/`.
`run.log` exit 0; `evidence.json`, `consumer.log`, `state/status.json`,
`locks/registry.json` and `adb.log` retain the supporting data. Scratch is subject
to the profile's idle pruning. Subscriber PID 1066450 subscribed to the private
broker, PID 1066251. Both owned processes exited. Production service remained
active with PID 113479. Bloodbank contract checkout `3b111f86f52d4c3236f5c1eaa0f84613baa20d90`,
with no edits to contract paths.

- Enroll `2e0102a8-f6de-4b9c-835a-b07cc11cd0fe`: pending, confirmed;
  enrolled and verified facts. Replay `6006d5ed-846a-4cdf-80f3-c09d5984f410`
  shares correlation `95e62bd5-5ef1-4db0-8131-6cf58de69cc8`, confirms the
  same resource, and leaves one Registry row.
- Invalid-first `d95816d9-a746-4b27-b852-e32c260df0fa` failed
  `invalid_request`; corrected `44f22a82-d8f1-444e-a867-b764814e7104`
  under `e6288981-e5d5-4721-b26f-7de1df477870` confirmed.
- Fake-adb model mismatch `ae661883-b1ca-4712-b5ff-029c9caa07e6` failed
  `identity_mismatch` with a correlated mismatch fact and no Registry row.
- iOS `1f7d2aff-6ae6-4a1c-9dd1-8395bd78031b` returned
  `platform_unavailable` with no additional fake-adb calls.
- `node --test tools/device/enroll.test.mjs`: 8 passed, 0 failed; log
  `/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/mobi60-ac6-enroll-unit.log`.
  Bloodbank `mise run validate:schemas`: 235 validated, exit 0; log
  `/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/mobi60-ac6-schemas.log`.

No release, installation, physical device operation or live stream mutation was
performed. The previously existing private broker was not touched. A stopped,
network-disabled Docker container created solely to copy the local NATS binary
is retained as `mobi60-ac6-binary-20261210`.
