# MOBI-8: device enrollment through the hub registry

`hub-device enroll` adds an Android phone to the Registry as a test target. It is a front door onto the Registry's one writer (the Hub
API's `POST /registry/resources`, the same call `registry add` makes), so no second store, queue or writer exists.

```
hub-device enroll --name N --model M [--serial S] [--udid U] [--host H] [--verify] [--why <text>] [--holder WHO] [--json]
```

## What it does, in order

1. **Validates** the input (`enroll-validation.mjs`): a name of letters, digits, `_` and `-` (at most 64, no reserved word, no shell
   metacharacters), identity fields of safe characters (at most 128), a holder and a why that are strings. A bad input is exit 2 and
   nothing is read or written. The Registry then applies its own rules (a slug name, a model for a phone, a host it knows).
2. **Verifies** (only with `--verify`, which needs `--serial`): reads that one phone over adb with
   `adb -s <serial> shell getprop` (read-only: nothing is installed, cleared or killed) and compares the serial and, when given, the
   model. A mismatch, a silent phone or an adb failure is exit 1 with `HUB_DEVICE_UNVERIFIED <name>: <why>`; nothing is written.
3. **Is idempotent**: the same name with the same serial or udid already enrolled prints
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
`already_enrolled` and `event`. Nothing in the output or the event carries a credential or a pairing code; the verify step reads only
`ro.product.model`, `ro.product.manufacturer` and `ro.serialno`.

## Scope

- **Android only.** An iPad or iPhone is not enrolled here; the iOS lane stays a seeded Resource.
- **No HTTP enrollment route yet.** Holocene's add-device wizard (HOLOC-25) does not call one, and the Registry already has a writer
  route (`POST /registry/resources`). The interface stays unavailable until that consumer is ready, and when it is, it calls the
  Registry route with the validation of `enroll-validation.mjs` in front of it, not a second writer.
- **Bloodbank schemas.** `bb-emit` holds an event to the schemas of the Bloodbank checkout (`schemas/bloodbank/project`). The
  `bloodbank.project.device.enrolled`, `.verified` and `.collision` types are registered there since Bloodbank `f751859` (schemas
  `device.*.json`, `assert_project_device_invariants`): `data` is exactly the event's `published` object, the bucket is
  `device:<device_name>` (bb-emit derives it), and `collision` is the one noun action the contract allows. The checkout is the
  install, so a merged schema is live once the checkout is on that commit. Only `enrolled` is emitted by `enroll` today; `verified`
  and `collision` have builders and schemas, ready for the callers that announce them. A dead bus still reports
  `HUB_DEVICE_ENROLL_EVENT_FAILED` and the enrollment stands.

## Files

- `tools/device/hub-device.mjs`: the `enroll` verb (`enrollCommand`) and its flags.
- `tools/device/enroll-validation.mjs`: name, identity and input rules, the read-only adb identity check, capabilities.
- `tools/device/enroll-events.mjs`: the event envelopes and `emitBloodbankEvent`, which never throws.
- `tools/device/enroll.test.mjs`: hermetic tests through `main()` (an in-process Hub API, no adb, no bb-emit, no real registry).

## Tests

`node --test tools/device/enroll.test.mjs`. The adb read and the emitter are the two seams `main` takes as `enroll: {verify, emit}`.
