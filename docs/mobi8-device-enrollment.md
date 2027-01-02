# MOBI-8: device enrollment through the hub registry

`hub-device enroll` adds an Android phone to the Registry as a test target. It is a front door onto the Registry's one writer (the Hub
API's `POST /registry/resources`, the same call `registry add` makes), so no second store, queue or writer exists.

```
hub-device enroll --name N --model M [--serial S] [--host H] [--verify] [--why <text>] [--holder WHO] [--json]
```

## What it does, in order

1. **Validates** the input (`enroll-validation.mjs`): a name of letters, digits, `_` and `-` (at most 64, no reserved word, no shell
   metacharacters), identity fields of safe characters (at most 128), a holder and a why that are strings. A bad input is exit 2 and
   nothing is read or written. The Registry then applies its own rules (a slug name, a model for a phone, a host it knows).
2. **Verifies** (only with `--verify`, which needs `--serial`): reads that one phone over adb with
   `adb -s <serial> shell getprop` (read-only: nothing is installed, cleared or killed) and compares the serial and, when given, the
   model. A mismatch, a silent phone or an adb failure is exit 1 with `HUB_DEVICE_UNVERIFIED <name>: <why>`; nothing is written.
3. **Is idempotent**: the same name with the same serial already enrolled prints
   `HUB_DEVICE_ENROLLED <name> <id> already-enrolled` and exits 0; nothing is written or announced. Any other clash is the Registry's own
   refusal, exit 2: `HUB_REGISTRY_DUPLICATE` (another live Resource has this serial or udid) or `HUB_REGISTRY_NAME` (the name is taken
   or reserved).
4. **Writes** through `claims.registryWrite('add', ...)` with `kind: phone`. The record keeps `deploy_target: false`: the S26 stays the
   one deploy target and an enrolled phone is a test target only. Capabilities come from `generateCapabilities` (`android_wireless`,
   `usb_pairing`, `identity_verification`, plus `samsung_wireless` or `google_services` from the model). The Registry survives a
   release replacement because it lives in `registry.json` in the lock dir, not in a release.
5. **Announces** `bloodbank.project.device.enrolled` through the hub's one emitter (`announce.mjs` `bbEmit`, bb-emit `--strict`). The
   event is best effort: when the bus is down the enrollment stands, one line `HUB_DEVICE_ENROLL_EVENT_FAILED <id>: <why>` goes to
   stderr and the exit is still 0 (`--json` carries `event: false`).

The output is `HUB_DEVICE_ENROLLED <name> <id>` and `HUB_DEVICE_REV <n>`, or with `--json` the Registry's 201 body plus `enrolled`,
`already_enrolled` and `event`. The verify step reads only `ro.product.model`, `ro.product.manufacturer` and `ro.serialno`; producers
must not place pairing material or credentials in permitted free-text values, which are not classified for secrets.

## Scope

- **Android only.** An iPad or iPhone is not enrolled here; the iOS lane stays a seeded Resource.
- **No HTTP enrollment route.** A separate read-only `POST /identity/verify` is documented in `hub-api-contract.md`; it does not enroll. Holocene's add-device wizard (HOLOC-25, HOLOC-83) asks over Bloodbank instead (MOBI-60, below). Both
  front doors share `enroll.mjs` `enrollDevice`, which writes through the Registry route; there is no second writer.
- **Bloodbank schemas.** `bb-emit` holds an event to the schemas of the Bloodbank checkout (`schemas/bloodbank/project`). The
  `bloodbank.project.device.enrolled`, `.verified` and `.collision` types are registered there since Bloodbank `f751859` (schemas
  `device.*.json`, `assert_project_device_invariants`): `data` is exactly the event's `published` object, the bucket is
  `device:<device_name>` (bb-emit derives it), and `collision` is the one noun action the contract allows. The checkout is the
  install, so a merged schema is live once the checkout is on that commit. The CLI emits `enrolled`; the command consumer also emits
  `verified` for a verified Registry resource and `collision` for a Registry clash. A dead bus still reports
  `HUB_DEVICE_ENROLL_EVENT_FAILED` and the enrollment stands.

## The Bloodbank command (MOBI-60)

Holocene enrolls a phone by publishing the command `bloodbank.project.device.enroll` (subject `bloodbank.cmd.project.device.enroll`,
schema `schemas/bloodbank/project/device.enroll.json` in Bloodbank since `1e2f35b`). The hub answers with replies of the same type on
`bloodbank.rpy.project.device.enroll`, correlated to the command (`correlationid`) and caused by it (`causationid = command_id`).

```
bb-emit --type bloodbank.project.device.enroll --kind command --strict \
  --data '{"platform":"android","device_name":"pixel-lab","model":"SM-S948U","serial":"QAENROLL001","requested_by":"holocene"}'
```

Command data (closed: any other key, a pairing code or secret reference supplied as a separate field included, is refused `invalid_request`
and not stored; permitted strings are not generically classified as secrets, so producers must never put pairing material in them): `platform`
(`android`|`ios`), `device_name` (a Registry slug), `model`, `serial` (Android), `udid` (iOS), optional `display_name` (at most 80,
kept on the Registry record), `kind`, `host`, `why`, `requested_by`.

`kind` (MOBI-99) is `phone` or `tablet`; anything else is `invalid_request`. The Registry keeps it for good. Left out, a new device is a
`phone` and an enrolled one keeps the kind it has. A command that names the other kind for an enrolled device is answered `failed` with
`error {code: kind_conflict, message, retryable: false, stored_kind, requested_kind}`: nothing is written and no fact is sent. The
idempotency key does not include the kind, so this also holds for a command that reuses the key, under a new correlation or under the one
that enrolled the device. To change a kind, retire the device and enroll it again. `hub-device enroll` always enrolls a phone; from the
command line a tablet is `hub-device registry add --kind tablet`.

The consumer is `tools/device/enroll-consumer.mjs`, run on big-chungus by the user unit `mobile-deploy-hub-enroll.service` from the
installed release (`hosts:install` renders, restarts and reads it back). It pulls the durable `mobile-deploy-hub-enroll` on
`BLOODBANK_COMMANDS`, one message at a time with explicit acks, and per command:

0. **Holds the command to Bloodbank's own contract first.** `bb verify-envelope --schema` (the installed `~/.local/bin/bb`, or
   `HUB_BB`) runs the full envelope JSON Schema and contract checks. A refusal is answered `failed invalid_request` ("Bloodbank refused
   the command: …", in fixed words: a known field name at most, never a key or value the command carried) before anything is read
   from a phone or written to the Registry. A command this journal already accepted (started, or answered) keeps that judgement
   (`HUB_ENROLL_ACCEPTED_EARLIER`), so a stricter check never strands an in-flight Registry write. A check that cannot run (no `bb`,
   a missing or unreadable registered schema, a crash, a timeout: `bb verify-envelope` exit 2 or anything but PASS/FAIL) logs `HUB_ENROLL_VALIDATOR <command_id>: <why>`, records nothing and naks,
   so the command waits in the stream; a missing verifier is never a pass.
1. **Refuses at once**, with no `pending`, what it cannot run: unknown keys or a bad request (`invalid_request`), a command older than
   900 s (`failed expired`, retryable; the bound Bloodbank's `streams.json` declares), iOS (`unavailable platform_unavailable`:
   the pairing below is Android only) and another host (`unavailable host_unavailable`).
2. Publishes **`pending`**, then runs `enrollDevice` with `verify` (the read-only adb identity check) and `via: control-surface`.
3. Answers **`confirmed`** with `device_id`, `already_enrolled` and produced fact IDs, or **`failed`** with a typed error.
   A successful verification of an enrolled resource produces `device.verified`, and a new record also produces `device.enrolled`.
   Every mismatch emits **`device.mismatch`** (registered in Bloodbank since `399877b`), correlated to the command and caused by it
   (`data.command_id` = `causationid`): `against: device` when the phone reports another model or serial than the command, `against:
   registry` when the enrolled record disagrees with the command; `mismatches` lists each field with its expected and observed value
   (null when the phone did not report it), never the adb diagnostics text or a filesystem path. It is decided from the readback
   itself: an adb failure (whatever its words) is `device_unreachable`, retryable, with no mismatch fact. A failed verification also emits `device.verified` when the
   requested name and serial already identify a live Registry resource. A Registry identity clash emits `device.collision`.

Delivery is at least once. The private journal (0600, atomic, fail-closed on corruption) keys a logical operation by correlation, fingerprints
its idempotency key and full command data, and records command-specific replies. A new command with the same correlation and same payload
reuses the outcome; changed content receives `invalid_request`. Facts retain the first command as causation; each reply has its own command
as causation. Reply and fact IDs are deterministic. Finished entries are kept at least eight days, without count-based eviction.

Before the Registry POST the journal records that verification succeeded and the write may be sent. On ambiguity, the consumer naks; a
negative read is not proof of failure. Redelivery reconciles by the first command's request ID or repeats the identical add through the
Hub API without another device read. A later refusal cannot fence an earlier in-flight request, so the operation stays unresolved. Legacy
in-flight entries without the verified-write marker also remain unresolved unless their Registry record is found. The journal does not
store the command payload; reconstructing a retry requires a matching redelivery. Retry has no delivery-count limit, but the command stream
expires after seven days and there is no independent startup replay. A message that cannot be answered is terminated. The consumer writes
`status.json` (ref, pid, subscription time) beside the journal once its durable exists; `hosts:install` reads it back.

A command refused before it could start (Bloodbank-invalid, outside this consumer's rules, or expired while nothing is started under its
correlation) is recorded under its own command id (`invalid:<command_id>`) and never claims the correlation, so a corrected command under
the same correlation is acted on. A correlation an earlier release recorded with such a refusal is released the same way when a new valid
command arrives, but only when every record under that correlation (legacy command-keyed ones included) is such a refusal: each
moves under `invalid:<its command_id>` (`HUB_ENROLL_RELEASED <command_id>: ...`), where a resend of that
command is still answered from it. A correlation with a started operation is never released.

A command id is matched against every journal record before its time chooses a key, so a resend of one command with a corrected or broken
time (or an upper-cased uuid) is answered from the record it already has: one command id gets one terminal outcome, and never runs twice. The started state
(`pending`) is saved before the `pending` reply is published, so a crash right after saying `pending` finishes the command on redelivery
instead of answering it `expired`. A record this command's own add made but that has since been retired (or gone seed-missing) is answered
`failed registry_refused`, never confirmed.

### A corrupt journal

The consumer refuses to start without its prior outcomes. It logs `HUB_ENROLL_JOURNAL_CORRUPT <path> ...`, sends one `ntfy-alert`, and
exits 78; the unit's `RestartPreventExitStatus=78` keeps it stopped instead of restarting it every 5 s. Commands wait in
`BLOODBANK_COMMANDS` (seven days) on the durable. To restore:

1. Keep the evidence: `cp ~/.local/state/mobile-deploy-hub/enroll/journal.json{,.corrupt-$(date +%s)}` (outside any repo).
2. Repair it if the damage is a torn tail (it is one `{"version":1,"entries":{...}}` object), or move it aside to start empty. An empty
   journal is safe for commands whose Registry add has not happened; for one that was in flight, the request id (the first command id)
   still finds its Registry record, so the add is not repeated, but its earlier replies may be published again.
3. `systemctl --user restart mobile-deploy-hub-enroll.service` and check `journalctl --user -u mobile-deploy-hub-enroll -n 20` for
   `HUB_ENROLL_READY`.

## Pairing a phone first (MOBI-82)

A phone this host's adb has never seen is paired over Wireless debugging, then enrolled. These are two commands, and enrolling did not
change.

**Running on big-chungus since 2027-01-01**, proved with made-up secrets only. No real phone has been paired this way yet.

1. On the phone, open Wireless debugging, then "Pair device with pairing code". It shows six digits and advertises a pairing service
   named `adb-<serial>-<suffix>` with an address and a port.
2. The caller sends the code with `bb-emit --secret-stdin` or `--secret-tty` and the command `bloodbank.project.device.pair`. The scope
   names the service (`resource.id`), `address` and `port`. The code travels over an encrypted connection straight into the memory of
   Bloodbank's ingress; the stored command holds only a one-time handle.
3. `tools/device/pair-adapter.mjs` checks that adb lists exactly one pairing service with that name, at that address and port. It checks when
   the code arrives and again just before use. Then it asks the adb server to pair, once.
4. The reply is `success`, or `execution_uncertain` for everything else that got as far as adb: a wrong or expired code, another phone
   answering, adb never answering. Look at the phone, or at `adb devices`. If it is not there, open the dialog again and send a **new**
   command with the new code. A command never runs twice, and a restart does not repeat one.
5. Enroll it: `hub-device enroll ... --serial <serial> --verify`, or `bloodbank.project.device.enroll`.

The handle, its binding, expiry and single use, the journal and the replies are Bloodbank's
([README](https://github.com/delorenj/bloodbank/blob/main/services/ephemeral-ingress/README.md),
[contract](https://github.com/delorenj/bloodbank/blob/main/docs/contracts/ephemeral-secret-ingress.md)). The hub owns only the adapter, a
program the ingress runs once per question or effect. It gets the code on its standard input and answers with its exit code. It talks to
adb's socket and starts no program, so the code is in no argv, and it cannot start an adb server that would end with the service.

### Where it runs

`bloodbank-ephemeral-mobile-deploy-hub-pair.service` on big-chungus runs Bloodbank's `service.py` with the installed hub's
`tools/device/pair-adapter.mjs`. Its unit, configuration and credential references are in Bloodbank's `ops/systemd/ephemeral-ingress/`;
[Bloodbank's README](https://github.com/delorenj/bloodbank/blob/main/services/ephemeral-ingress/README.md#the-deployment) says how to change
them. Two callers may send: `holocene` (HOLOC-83) and `big-chungus`, the command line on that host. With the pairing dialog open and its
row in `adb mdns services`:

```sh
D=~/code/33GOD/bloodbank/ops/systemd/ephemeral-ingress
op run --env-file=$D/mobile-deploy-hub-pair.caller-big-chungus.env.op -- bb-emit --secret-tty --host 127.0.0.1 --port 4223 \
  --secret-route ~/.local/state/bloodbank/ephemeral/mobile-deploy-hub-pair/routes/big-chungus.json \
  --kind command --type bloodbank.project.device.pair \
  --data '{"scope":{"operation":"wireless_pair","resource":{"kind":"android_adb_pairing_service","id":"adb-<serial>-<suffix>"},"parameters":{"address":"<address>","port":<port>}}}'
```

Pair one real phone and record the result before telling Holocene (HOLOC-83) that it works.

## Files

- `tools/device/hub-device.mjs`: the `enroll` verb (`enrollCommand`) and its flags. `enroll` takes an Android phone by `--serial`;
  `--udid` is refused (it would register an iOS device with Android capabilities): add an iOS device with `hub-device registry add --udid`.
- `tools/device/enroll.mjs`: `enrollDevice`, the one enrollment path both front doors call.
- `tools/device/enroll-consumer.mjs`, `enroll-journal.mjs`, `lib/nats.mjs`: the Bloodbank command consumer (MOBI-60), its journal and
  the JetStream client (vendored from pilot).
- `tools/device/enroll-validation.mjs`: name, identity and input rules, the read-only adb identity check, capabilities.
- `tools/device/enroll-events.mjs`: the event envelopes and `emitBloodbankEvent`, which never throws.
- `tools/device/pair-adapter.mjs`: pairs a phone for Bloodbank's ephemeral ingress (MOBI-82).
- `tools/device/enroll.test.mjs`: hermetic tests through `main()` (an in-process Hub API, no adb, no bb-emit, no real registry).

## Tests

`node --test tools/device/enroll.test.mjs tools/device/enroll-consumer.test.mjs`. The consumer tests run the real enrollment path
against an in-process Hub API and hold every reply and fact they build to `bb-emit --check` when a Bloodbank checkout is present. The adb read and the emitter are the two seams `main` takes as `enroll: {verify, emit}`.

`node --test tools/device/pair-adapter.test.mjs` runs the adapter against a fake adb server. Its last test sends codes through Bloodbank's real
ingress (Bloodbank's `try_program.py`, with a private TLS broker) and enrolls the phone it paired. That test skips without a Bloodbank checkout
(`HUB_BLOODBANK`, default `~/code/33GOD/bloodbank`), nats-py, nats-server or openssl.
