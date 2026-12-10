# MOBI-60: enrollment command contract checkpoint

Status: **specification boundary unresolved; no command consumer or schema shipped**.
For HOLOC-83 and independent review. Baselines fetched from `origin/main`: hub
`e5493acb503456bfc76199c3b76fffc4bd81cc39`; Bloodbank
`e892258ddf6940ea9fdb6895385332309639d095`.

## Scope and ownership

Build the enrollment adapter for any hub command producer, with HOLOC-83 as its
first consumer (`belsky-doctrine`, Dogfood Platform, LEGO). Bloodbank owns the
wire contract; the hub owns discovery, verification and Registry writes.
Holocene producer/UI work, iOS enrollment, installs and destructive actions stay
out. Do not copy the Registry, lock or queue into the adapter. A command outcome
journal is separate from device inventory and is allowed.

The shared checkout's untracked `tools/device/enroll-consumer.mjs` and its test
are historical drafts, not implementation: they keep an in-memory inventory and
outcome cache, never subscribe, and accept a code in durable command data. They
were left untouched. This checkpoint was made in an isolated worktree.

## Verified naming and existing facts

Bloodbank's `docs/event-naming.md` wins over the ticket's five-token type and old
assumptions about missing schemas. Exact addresses:

| Purpose | CloudEvents type | Subject |
| --- | --- | --- |
| Proposed command | `bloodbank.project.device.enroll` | `bloodbank.cmd.project.device.enroll` |
| Proposed reply | `bloodbank.project.device.enroll` | `bloodbank.rpy.project.device.enroll` |
| Registered add fact | `bloodbank.project.device.enrolled` | `bloodbank.evt.project.device.enrolled` |
| Registered readback fact | `bloodbank.project.device.verified` | `bloodbank.evt.project.device.verified` |
| Registered collision fact | `bloodbank.project.device.collision` | `bloodbank.evt.project.device.collision` |

The schema path to add is **Bloodbank repo-relative**
`schemas/bloodbank/project/device.enroll.json`, not a nested `bloodbank/schemas`
directory. Command and reply share one schema selected on `kind`, as
`artifact.create.json` already does. `1.0.0` is the proposed contract release;
existing envelope references use `.v1` and `/versions/1`, never an address token.
The initial schema must explicitly document how its release relates to those
references.

`collision` is already an authoritative, device-only noun exception in both the
naming document and validator (`PROJECT_DEVICE_ACTIONS` / `EVENT_NOUN_ACTIONS`).
Use it for a clash with an existing Registry identity, not for an arbitrary adb
readback mismatch. `mismatch` is not registered and canonical `bb-emit --check`
refuses it. No new action should be guessed.

Existing lifecycle data is narrow, with `ordering_key = device:<device_name>`,
no `data.project`, no `data.schema_version`, and no credential. `enrolled` means
the Registry accepted an add. `verified` describes readback of an **enrolled**
device and requires `device_id`; `result: failure` is legal. `collision` does not
require a new device id because a refused add created none.

## Decisions needed before implementation

### 1. Pairing-code custody versus durable transport (blocking)

AC3 requires the pairing code to exist only in flight, absent from files, logs,
outboxes and events, and cleared after the reply. But Bloodbank's
`compose/nats/streams.json` configures `BLOODBANK_COMMANDS` with `storage: file`,
`max_age: 7d`, and filters for **all** `bloodbank.cmd.>` and `bloodbank.rpy.>`.
A code in the command is already persisted before this consumer can scrub it.
Schema redaction, a secret hash, or removing it from the outcome journal does not
repair that violation. A vault reference would also create durable secret state,
not an in-flight-only code.

MOBI-8 does **not** supply a pairing handler: `hub-device.mjs` `enrollCommand`
accepts name/model/serial/udid/host/why/holder/json/verify, verifies an already
reachable phone with read-only `adb -s <serial> shell getprop`, then calls the
Registry API. `docs/mobi8-device-enrollment.md` explicitly limits it to that
Android path. The hub tools have no existing `adb pair` or pairing-code input
boundary to wrap.

The owner must choose and define one of these semantics:

- **Already-authorized-only command:** pair/authorize locally outside the bus,
  send no pairing code or secret reference, and have enrollment verify/register
  only. This narrows the ticket's authorize/pair scope; document that amendment.
- **Full pairing journey:** name the owner/interface of a non-persistent secret
  ingress and its opaque non-secret correlation handle, caller/host binding,
  expiry, one-time consumption, restart behavior and clearing point. The durable
  command carries only the handle. No new direct Holocene-to-hub backchannel is
  implicitly approved: Bloodbank's integration policy requires inter-service
  traffic through the bus, so any exception or ephemeral transport needs an
  explicit owner contract.

Do not put a code in JetStream, argv, an env file, a fixture receipt or the
command journal while deciding. No device permissions or pairing were changed
for this investigation.

### 2. Mismatch before registration (Bloodbank implementation work)

MOBI-8 verifies **before** writing. On serial/model mismatch it returns exit 1
and emits nothing; its existing tests require zero writes and zero facts.
The existing `verified` schema describes an enrolled device and requires its
Registry id; `collision` means a clash with an existing record. Neither should
be repurposed for a refused new enrollment or supplied an invented device id.

Independent review confirmed this is not a second owner question: contract
registration is already in the ticket's scope. The Bloodbank contract worker
must select and register the legal rejection fact, document its truthful
attempt identity, and add schema/invariant/negative tests before publishing.
The unregistered literal `device.mismatch` must not be emitted as-is.

### Additional adapter gaps (implementation work, not separate blockers)

- `enrollCommand` emits only `enrolled`, best-effort, with a newly derived
  correlation. It does not emit verified/collision, bind command causation or
  preserve a command's UUID correlation. Reuse/refactor its handler rather than
  duplicating enrollment logic; keep current CLI behavior covered.
- Registry registration currently assigns `display_name = name` and rejects an
  independent `display_name` field (`tools/registry/changes.mjs`). Supporting a
  human label needs an additive change to the existing Registry writer, not a
  consumer-owned metadata store. Runtime `kind` is currently phone/ios-lane;
  Android enrollment remains `phone`.
- The four required replies remain **proposed**, not registered:
  `pending` = accepted/in progress, `confirmed` = identity matched and Registry
  readback succeeded, `failed` = invalid/mismatched/failed attempt, `unavailable`
  = unsupported provider or required host/capability absent. iOS must return
  unavailable before discovery, verification, pairing or Registry writes and
  expose no Android/adb capability. No iOS consumer implementation exists here.
- `bin/bb-emit` already derives a device bucket from `data.device_name`, but
  `assert_project_invariants` routes only the three event types to the device
  branch. An enroll command currently falls into the generic project rule.
  A real schema change must add an explicit command/reply invariant branch,
  preserving command/reply actor and causation rules.
- Every durable command consumer must declare its staleness bound in
  Bloodbank `streams.json`; the bound must be checked before acting, with a
  terminal expired outcome rather than silently executing an old pairing intent.

## Implementation plan after decisions

1. Register the one command/reply schema in Bloodbank, with closed payloads,
   explicit `1.0.0` contract metadata, legal routes and device ordering. Enforce
   provider capability separation and prohibit pairing material at the durable
   boundary. Add canonical command/reply fixtures and negative probes; bind
   `causationid` to command identity and preserve correlation without rehashing.
2. Extract a reusable MOBI-8 handler, keeping Registry writes on
   `claims.registryWrite` -> Hub API `registerResource` -> `updateRegistry`.
   Extend the Registry's own input/planner for display labels if required.
   Keep mismatch-before-write safety and existing CLI tests.
3. Add the hub-host command subscriber, durable command outcomes and durable
   pending/final reply + lifecycle outbox. Serialize commands without a second
   device queue. Bind command id, idempotency key and correlation to a canonical
   non-secret request fingerprint; refuse changed-payload reuse. Journal before
   work, reconcile Registry acceptance after a crash, persist terminal outcome
   and envelopes before publish, ack only after required publication, replay
   exact final outcome after restart without adding a second record. Inject
   discovery/verify/transport seams into tests; do not bypass the real Registry.
4. Implement only the approved pairing boundary (or clearly documented
   authorized-only scope). Treat codes as memory-only, never log an input/error
   body, and clear at the agreed reply boundary. Refuse iOS first.
5. Exercise canonical `bb-emit --check` for commands, replies and all facts,
   Bloodbank schema/naming gates, existing enrollment tests and full hub check.
   Run real canonical `bb-emit` -> subscriber -> Registry -> lifecycle/reply on
   the hub host with an explicitly temporary Registry and separate outcome
   journal, a unique broker consumer and correlation, an owned test adb seam,
   and restart/replay. Preserve handles (consumer, correlation, command/event
   ids, temporary root) and remove only probe-owned resources. Simulated adb
   evidence must be labelled as such, not physical pairing/device proof.
6. Independent review precedes landing. Runtime activation is separate: install
   the reviewed hub source through the normal hub release/host install path,
   arrange the event-driven consumer as the hub runner with the existing
   `HUB_LOCK_DIR`, activate the Bloodbank contract checkout and declared durable,
   and verify a real subscription. No timer or recurring clock is needed.

## Evidence collected (not feature acceptance)

- Fresh isolated worktrees were created with `wt` from the fetched baselines;
  Bloodbank strict-clean preflight passed before any edit.
- `mise exec -- node --test tools/device/enroll.test.mjs`: **8 passed, 0 failed**
  against a temporary Registry and injected verification/emission.
- Bloodbank `mise run smoketest:schemas`: **exit 0**; 233 schema files validated,
  227 schema/type consistency checks passed, 73/73 naming checks, 27 project
  contract tests (including the existing three device facts), and all remaining
  chained smoke suites passed. This is baseline health, not enroll acceptance.
- Canonical `bin/bb-emit --check` for `device.collision` with its narrow payload:
  **exit 0**, type/subject/device bucket and `.v1` schema reference confirmed.
- Canonical `bin/bb-emit --check` for `device.verified`, `result: failure`:
  **exit 0**. This proves shape only; an invented device id is not proof of
  Registry enrollment. Nothing was published.
- Canonical `bin/bb-emit --check` for `device.mismatch`: **exit 1**, unregistered
  action, registered actions exactly collision/enroll/enrolled/verified.
- Canonical `bin/bb-emit --check` for an enroll-shaped diagnostic payload:
  **exit 1** on the generic project/device bucket conflict; overriding the
  bucket to `project:mobile-deploy-hub` reaches **exit 1** for missing
  `schemas/bloodbank/project/device.enroll.json`. No command/reply schema exists.

There is no subscriber, registered command/reply, live-host enrollment receipt,
restart proof or pairing proof in this checkpoint. Do not close MOBI-60 or tell
HOLOC-83 that the command is ready. No Plane mutations, release, deploy, tag,
installation, production Registry write, live bus publish or device action was
performed.

## Reviewed handback and resumption

Independent reviewer (not the author) reproduced the enrollment baseline and
canonical contract diagnostics, confirmed the pairing custody conflict, and
corrected the mismatch disposition above. Existing hub full checks and
Bloodbank schema/naming checks are baseline evidence only. No MOBI-60
acceptance criterion is claimed complete; AC4 has proposed addresses only.

Responsible decision owner: Jarad for approving the new secret-ingress
boundary; Bloodbank owns its transport contract. Recommendation: define a
Bloodbank-owned authenticated, memory-only one-use ingress and place only its
opaque non-secret handle in the durable enrollment command. Do not silently
narrow away the required pairing journey.

Executable next action after that decision is recorded on MOBI-60:
`wt switch mobi-60-command-20261207` from the hub checkout, then resume the
implementation plan above with a supervised coding worker. Re-read live ticket
state/labels/comments and the approved ingress contract before editing. The
checkpoint branch preserves only this document, not a functional candidate.
Shared historical consumer drafts and all unrelated edits remain untouched.
