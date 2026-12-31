# Hub API contract

Status: contract 1, 2026-11-25

Behaviour note, 2026-11-28 (Story 11.9, AD-64, FR-11): the Hub API's `POST /reservations/{run_key}/force-release` is forwarded by its body's `name`. A `name` that resolves to a Resource of another host (`mac-ios`, the iPad lane on the Mac) is sent to that host's Host Agent as the door `api` with the body as received (`why`, `holder`, `actor`, `name`, the `actor` defaulted to `{holder, via: 'api'}` when the body has none) and no `resource` record, and the Mac's answer, success or problem, is relayed as it came; a `name` of this host's lock, an absent `name` and a name that resolves to nothing run here as before. A Mac that does not answer is `HUB_DEVICE_AWAY` (503, exit 75, `reason: host-unreachable`) and, once marked unreachable, fails before any call. The Host Agent's public route stays gated (`HUB_WRONG_HOST` for another host's lock) and `hub-device force-release --reservation` still acts on its own host. `control-surface` is documented as an actor `via` (the page's). No route, shape field, error code or body key changed, so `contract` stays 1.

Additive note, 2026-11-29 (Story 12.5, AD-55, FR-19, FR-21): `GET /capacity?from&to[&pool|&resource]` is a Hub API route of contract 1 (see `Capacity`), the capacity estimate that was reserved for v1c. It answers, for every Pool and live Resource or for the one named, how much waiting one more device would save over a window, replayed from the Event Log: measured figures, a replayed range at one more Resource, a modelled point only where the math is valid, and the sample, method and flags that say how far to trust it. The Host Agent has no such route and answers 404 `HUB_NO_ROUTE`. `HUB_USAGE` gains the reasons `bad-window` and `bad-target`, and `HUB_HOST_UNKNOWN` covers the route like `/utilisation`; no error code was added, no existing route or field changed, and `contract` stays 1.

Additive note, 2026-11-26 (Story 10.4): contract 1 is frozen in `tools/hub-api/contract-freeze.json`, which `contract.test.mjs` holds as a floor (a route, shape field, error code or problem extension member listed there can never leave this document; additions pass). Every route row gained a `Calls` cell, a route name is reserved for v1c (see Reserved), and a `Lease` on a `dedicated_qa` Resource serves `env.ANDROID_SERIAL` as `null`. No route or shape changed, and the `null` is AD-30's existing redaction rule (keys stay, values `null`) applied to the Lease, so `contract` stays 1.

Additive note, 2026-11-28 (Story 11.2): every waiter row of the `Status` and `HostView` shapes gains `claimant_kind`, the ticket's value as written (`null` when it has none). `contract` stays 1 and old readers ignore the field. A reader builds the Claimant of a row as `{kind, holder, repo, run}` where `holder`, `repo` and `run` are the row's (`null` when missing) and `kind` is: the row's `claimant_kind` when it is a non-empty string; else `hub-job` for a `hub-job` row and `deploy` for any other non-Lease row; else `null` for a Lease row (a missing, `null` or empty `kind` counts as a Lease). `claimantOf` in `tools/registry/signals.mjs` is the hub's own implementation of this rule.

Additive note, 2026-11-28 (Story 11.3, AD-58): every `timeout` event `queuedLock` writes gains `holds`, the Holds that blocked the wait, and `holds_more` when entries were cut off. Each entry is `{role, place (ahead only), kind, holder, lease_id, why, since, until}`: the holder first (`role: holder`), then each waiter ahead (`role: ahead`) with its `place`. `holds` names at most the first 8 entries, and each `why` longer than 120 code points is cut to its first 120 plus an ellipsis (a non-string `why` stays as it is); `holds_more` is the positive count of the entries cut off, and the key is absent when none were. `holds` is always present on a `queuedLock` timeout, even as `[]`. An event line over 4 KiB shrinks its `holds` before any free text is touched: every entry's `why` goes `null`, then trailing entries drop one at a time into `holds_more`, then both keys are deleted together; only after that does the existing free-text cut run, and the line is skipped only when nothing fits. `blocked_by` and `reason` normally keep their values, but oversized lines can cut string `blocked_by` as well as `why` and `reason` to fit; the `HUB_LOCK_TIMEOUT` error's `.holds` (and the lane receipts' `contention.blocked_by` built from it) stays uncut. `contract` stays 1, old readers ignore the fields, and a `timeout` event without `holds` (an older pin's, a Lease or Pool timeout, or a line the 4 KiB shrink emptied) keeps `blocked_by` as its only naming.

Additive note, 2026-11-28 (Story 11.5, AD-59): every Reachability reading gains `since`, how long its state has held: the ISO `ts` of the first `reachability` event of the current unbroken run of the same state in the owning host's own Event Log, or `null` when the log has no event for that state (and for an own reading while the service is still reading its log after a start). A reading of the same state after a restart (`from: null`), and any run of `to: unknown` events between two events of the same state, whatever their reason (`track-lost`, `probe`, `track`), do not break a run; a different state starts a new one, and while the state is `unknown` it is the time the gap began. The Mac's Host Agent now keeps its own readings cache over its lanes and writes the `reachability` events of its lanes to the Mac's own log, so a pushed reading carries `since` from that log and the Hub API serves it as received (a push without `since` is still accepted and reads `null`). `contract` stays 1 and old readers ignore the field.

Additive note, 2026-11-28 (Story 11.4, AD-58): the catch-up writes one new Event Log event, `delivered`, on the device's lock (`adb`, `mac-ios`) for every build its live pass installs or confirms, with `claimant.kind: hub-job`, `delivery {repo, run, version}` (the build) and `by` (`catch-up` for an install, `manual` when the device already ran the exact bytes). A failed write never changes the install. `contract` stays 1 and old readers ignore the event: it adds no route, shape field or error code. The Hub API keeps an in-memory pending fold over its own log (`tools/hub-api/pending.mjs`, not served until Story 11.7): a `timeout` event with `reason: delivery-pending` opens an entry, and only a `delivered` of the same repo and lock whose run is at least the entry's, a same-repo `refused` on the lock, or a same-repo deploy `acquire` on the lock closes it; a `hub-job` acquire, time and `latest.json` never do.

The fold primes from `signals.pending_lookback_days` (currently 30 days), then advances without expiring entries; restarting can therefore drop an older still-open entry. This policy threshold is separate from catch-up's fixed six-hour search before a build's `device.since` for its matching `delivery-pending` timeout when explaining a newer-build refusal. The latter is an attribution search window, not the fold's retention threshold, and remains an implementation constant rather than a signals policy setting. If no matching timeout is found, attribution starts at `device.since` (or the current time when it is invalid).

Additive note, 2026-11-28 (Story 11.7, AD-57, AD-41, AD-50): `GET /status` gains `signals`, the hub's v1c judgements, computed once per render at the same instant as `stale` and `checked_at` and never cached, so every answer and every `ready`, `status` and `reset` stream frame is self-consistent. It holds four lists: `starving` (every waiter whose Claimant kind is `deploy`, `agent` or `person` — never a `hub-job`, never one of unknown kind — with `starving_at` the waiter's `since` plus the policy's `signals.starvation_wait_min` minutes), `pending` (the open deliveries of the pending fold, the 2026-11-28 Story 11.4 note), `away` (a live Resource whose reading is `offline` or `absent` from a source other than `host`, with `flag_at` the reading's `since` plus the policy's `signals.away_flag_min` minutes) and `retire` (a runtime, `seeded: false`, Resource reading `absent`, with `suggest_at` the reading's `since` plus the policy's `signals.retire_suggest_absent_days` days). The thresholds themselves are never served: a reader compares only the served absolute times with its own `now` and flags when it reaches one. Every threshold time is derived from a `since`, so a document rendered again at the same instant is byte-identical and the change feed's steady compare (which re-renders at the previous frame's instant) sends no frame for a change only time causes (a waiter crossing `starving_at`, a reading passing `flag_at`). The lists are ordered: `starving` in `hosts` key order, then each view's `waiters` order; `pending` by `at`, then `event_id`; `away` and `retire` in Registry order. Host reachability is never a signal: a host marked unreachable (see Forwarding) contributes no `away` or `retire` entry (its Resources' readings are the `source: host` overlay), its waiters stay listed under `starving`, and `stale.<host>` stays the one place the mark is read. `away[].view_at` and `retire[].view_at` are the reading's `checked_at` — for a track-live reading, the render's own instant. The Host Agent's `GET /status` (a `HostView`) carries no `signals`. `contract` stays 1 and old readers ignore the key.

The Hub API is the one writer of the Registry (design v1.1, AD-42). Holocene's page and every other client code against this document. `tools/hub-api/contract.test.mjs` parses it and fails when a route or a field exists in only one of this document and `tools/hub-api/routes.mjs`, so a route-adding story updates both.

## Base URL

`http://127.0.0.1:8794`, loopback only, no path prefix. The port is `api.hub_api_port` in `tools/ci/policy.json`. There is no authentication: the socket is not reachable from another host.

## Conventions

- Every response carries `Cache-Control: no-store`.
- Keys are `snake_case`.
- A success is `application/json; charset=utf-8`. An error is `application/problem+json` with exactly the `Problem` fields below.
- Paths match exactly: no trailing-slash folding, and the query string is ignored for routing. A `{name}` segment in a path below is a parameter: one non-empty segment, URI-decoded (a bad escape is no route). A literal path wins over a parameterised one, and the literal routes are then the whole answer for a path they match: a method none of them has is 405 with an `Allow` naming only the literal routes' methods, even when a parameterised route would have taken it.
- In a shape's field list, `a.b` is a key of the object `a`; `a[].b` is a key of the objects in the array `a`; `a.*` is an open object whose keys this document does not list (a client reads what it knows and ignores the rest); `a.{name}` is an object keyed by values such as host keys, and every value of it has the fields listed under `a.{name}.` (`hosts.{host}.phones[].device` is the `device` of each phone of each host in `hosts`). An array of plain values is listed as the array itself.
- The contract is additive only: a later release adds routes and fields, never removes or renames one, and never changes what a field means. A client ignores fields it does not know. `contract` in `/health` is the version, and rises only on a change that cannot be additive.
- `exit` in an error is the exit code a CLI front door uses for the same error, so `hub-device` and a Holocene button agree.
- An error the Claims library throws has no HTTP status of its own: it takes its `status` (and, for busy, away, no-match and host-unknown, its `reason`) from the library's one table (`HTTP_ANSWERS` in `tools/device/claims.mjs`), so every service answers the same error the same way. An error code the table does not know is a bug of the service: 500 `HUB_API_ERROR`.

## Routes

| Method | Path | Shape | Added | Calls |
|--------|------|-------|-------|-------|
| GET | `/health` | Health | 6.4 | `store.registryState` |
| GET | `/resources` | ResourceList | 6.5 | `store.readRegistry` |
| GET | `/resources/{id}` | Resource | 6.5 | `store.readRegistry` |
| GET | `/pools` | PoolList | 6.5 | `store.readRegistry` |
| GET | `/discovery` | Discovery | 6.10 | `claims.discover` |
| POST | `/identity/verify` | IdentityVerification | MOBI-98 | `enroll.verifyAndroidIdentity` |
| GET | `/status` | Status | 8.1 | `claims.statusView` |
| GET | `/stream` | StreamFrame | 8.4 | `claims.statusView` |
| GET | `/history` | History | 10.2 | `events.readEventsFrom` |
| GET | `/utilisation` | Utilisation | 10.3 | `events.readEventsFrom` |
| GET | `/capacity` | Capacity | 12.5 | `capacity.estimate` |
| POST | `/agent/push` | AgentPushAck | 9.5 | `replica.createReplicas` |
| POST | `/registry/resources` | Resource | 6.6 | `store.updateRegistry` |
| POST | `/registry/resources/{id}` | Resource | 6.7 | `store.updateRegistry` |
| POST | `/registry/resources/{id}/retire` | Retirement | 6.7 | `store.updateRegistry` |
| POST | `/leases` | Lease | 7.1 | `claims.serviceLease` |
| GET | `/leases/{id}` | Lease | 7.2 | `claims.findLease` |
| POST | `/leases/{id}/extend` | Lease | 7.3 | `claims.serviceExtend` |
| POST | `/leases/{id}/release` | Release | 7.3 | `claims.serviceRelease` |
| POST | `/leases/{id}/force-release` | ForceRelease | 7.6, 7.8 | `claims.serviceForceRelease` |
| POST | `/requests/{id}/cancel` | Cancel | 7.5 | `claims.cancel` |
| POST | `/reservations/{run_key}/force-release` | ReservationForceRelease | 7.7 | `claims.forceReleaseReservation` |
| GET | `/install/{slug}/android` | InstallApkRedirect | 13.1 | `s3.readObject` |

`Calls` names the one library export a route runs, as `<module>.<export>`, so a client reads what a route does from the code that does it. The modules are `enroll` (`tools/device/enroll-validation.mjs`), `claims` (`tools/device/claims.mjs`), `store` (`tools/registry/store.mjs`), `events` (`tools/ci/lib/events.mjs`), `replica` (`tools/hub-api/replica.mjs`), `receipt` (`tools/ci/lib/receipt.mjs`), `capacity` (`tools/registry/capacity.mjs`), `s3` (`tools/ci/lib/s3.mjs`) and `sigv4` (`tools/ci/lib/sigv4.mjs`). `contract.test.mjs` checks each cell equals the route's `calls`, that the export is a function and that a service module imports it.

## Reserved

No name is reserved. `GET /capacity`, which this section held for v1c, became a route of contract 1 in Story 12.5 (see Routes and `Capacity`). A later release that reserves a name lists it here, so nothing else uses it until the release adds it.

## Shapes

### Health

- `ok` always `true`
- `service` always `mobile-deploy-hub-api`
- `contract` the contract version of this document
- `hub_version` the hub release the service runs from (`v1.2.60`), or `unknown`
- `ports.hub_api` the Hub API's port
- `ports.host_agent` the Host Agent's port
- `registry` `ok`, or `unreadable` when `registry.json` exists and cannot be read; a missing file is `ok` (the in-memory seed answers). Read fresh on every call.

### ResourceList

`GET /resources`: every Resource a reader shows (`visible`, or `retiring`), in the Registry's order. A retired or seed-missing Resource that is neither held nor waited on is left out. The Registry is read fresh on every call.

- `rev` the Registry's revision (`0` when the in-memory seed answers)
- `source` `file` (the Registry file), or `seed` (no readable file: the in-memory seed of `devices.json`)
- `resources[].id` the Resource's id, never reused
- `resources[].lock` the lock a Hold takes
- `resources[].name` the word a Claimant says
- `resources[].kind` `phone`, `tablet` (MOBI-99), `ios-lane` or `emulator-pool`
- `resources[].host` the host key the Resource lives on (`linux` or `mac`)
- `resources[].identity.*` what names the hardware (`serial`, `udid`, `adb_id`, `model`), or `null`. For a `dedicated_qa` Resource `serial`, `udid` and `adb_id`, where the record has them, are `null` (the key stays); `allowed_users` is never served.
- `resources[].capabilities.*` the Resource's Capabilities (`{}` when none); `allowed_users` is never served
- `resources[].deploy_target` `true` for a Resource deploys install to
- `resources[].seeded` `true` for a Resource `devices.json` derives, `false` for a runtime Resource
- `resources[].seed_missing` `true` when a seeded Resource is no longer in `devices.json`; always a boolean
- `resources[].created_at` an ISO time, or `null` (the in-memory seed has none)
- `resources[].retired_at` an ISO time, or `null`
- `resources[].visibility` `visible`, or `retiring` (retired or seed-missing but still held or waited on)
- `resources[].reachability.state` `reachable`, `unauthorized`, `offline`, `absent` or `unknown`. `unknown` means nobody checked (or the transport could not say); it is never shown as `reachable`. `stale` is never served: a reader derives it from the age
- `resources[].reachability.checked_at` an ISO time, when the service's probe took the reading, or `null`. A reader never computes an age from it
- `resources[].reachability.age_ms_at_receipt` the reading's age in ms as of this response, or `null` when there is no reading
- `resources[].reachability.received_at` the service's clock when it answered, in ms since the epoch, or `null` when there is no reading
- `resources[].reachability.since` an ISO time, when the reading's state began to hold (the `ts` of the first event of its unbroken run in the owning host's Event Log), or `null` when no event says so (Story 11.5)
- `resources[].reachability.source` `probe` (the service read it from the host's adb server), `track` (the service's one `host:track-devices-l` socket on that server pushed it), `host` (the Hub API has marked the Resource's host unreachable, Story 9.6: state `offline`, `checked_at` the failure; see Forwarding), or `null` when there is no reading

`reachability` is on this list only: the `Resource` of the other routes has no such field. A reading is never waited for: a request answers from the service's cache at once. While the service's track socket is open, every own-host phone's reading is current (`source: track`, `age_ms_at_receipt` 0): adb pushes every change, so a silent socket means the state holds, and a push is one `reachability` event with `reason: track`. When the socket closes the service writes one `reachability` event per tracked Resource (`to: unknown`, `reason: track-lost`), drops those readings and probes again, and only the next request opens a new socket (never a timer). Without a live reading, a missing or stale reading (older than `registry.reachability_max_age_s`, 60 s) starts one refresh in the background (at most one at a time), so the first read after a start shows `unknown` with every other field `null`. Only the Resources on the service's own host are probed. An `ios-lane` is never probed from here: its reading is what the Mac's Host Agent last pushed (`POST /agent/push`, Story 9.5), re-stamped with `receive` on arrival (so the reading's age grows on this clock from the push), and it reads `unknown` until a push carries one; a pushed `unknown` drops the stored reading. While the Hub API holds its host marked unreachable (Story 9.6), every Resource the Registry places on that host (the `ios-lane` and any other) reads `offline` with `source: host`, derived when the list is built from the mark and never written into the readings: when the mark clears the stored reading shows again, with its honest age. The `emulator` Pool reads `unknown`. A change of state of an own-host phone is logged once as a `reachability` event; a pushed reading writes none (only a host's own service logs one). The service remembers what it logged only for as long as it runs, so the first reading after a service start is logged with `from: null`.

The age rule: a reader on the service's host computes `age_ms = age_ms_at_receipt + now - received_at` on its own clock. A client on another host first re-stamps the reading with `receive` (`tools/registry/reachability.mjs`), which keeps `age_ms_at_receipt` and sets `received_at` to the client's own clock, so neither clock's skew can make a reading look fresher than it is.

### Resource

`GET /resources/{id}`: one Resource, found by `id` only. An unknown id is 404 `HUB_RESOURCE_NOT_FOUND` with `reason: unknown`; a retired or seed-missing Resource that is idle is 404 with `reason: retired`.

`POST /registry/resources` answers the same shape with status 201: `rev` is the Registry's revision after the register, `source` is always `file`, and `resource` is the new Resource as a reader serves it (a `dedicated_qa` Resource's `serial`, `udid` and `adb_id` are `null`). The request body is under "Request bodies".

`POST /registry/resources/{id}` (an edit, added in 6.7) answers the same shape with status 200: `rev` is the Registry's revision after the edit (the current one when the edit changed nothing), and `resource` is the edited Resource as a reader serves it. A retired Resource is never answered here: see `Retirement`.

- `rev` the Registry's revision
- `source` `file` or `seed`
- `resource.id` as in `ResourceList`
- `resource.lock` as in `ResourceList`
- `resource.name` as in `ResourceList`
- `resource.kind` as in `ResourceList`
- `resource.host` as in `ResourceList`
- `resource.identity.*` as in `ResourceList`
- `resource.capabilities.*` as in `ResourceList`
- `resource.deploy_target` as in `ResourceList`
- `resource.seeded` as in `ResourceList`
- `resource.seed_missing` as in `ResourceList`
- `resource.created_at` as in `ResourceList`
- `resource.retired_at` as in `ResourceList`
- `resource.visibility` as in `ResourceList`

### Retirement

`POST /registry/resources/{id}/retire`: status 200. Retiring sets `retired_at` and changes nothing else: a Hold the Resource has stays, its queued waiters are served, and a new take is refused (`HUB_RESOURCE_RETIRED`). Retiring a Resource that is already retired answers the same shape with the stored `retired_at` and the unchanged `rev`.

- `rev` the Registry's revision after the retire (unchanged for a Resource that was already retired)
- `source` always `file`
- `id` the Resource's id
- `retired_at` the ISO time the Resource was retired
- `visibility` `retiring` (the Resource's lock is held or waited on) or `hidden` (idle: no list shows it any more)

### PoolList

`GET /pools`: every Pool of the Registry, in its stored order.

- `rev` the Registry's revision
- `source` `file` or `seed`
- `pools[].name` the Pool's name (`phone`, `emulator`)
- `pools[].kind` `named` (a list of Resources) or `gate` (one lock, no list)
- `pools[].members` for a `named` Pool the ids a lease of it would try, in order (`[]` when none can serve it); always `[]` for a `gate`
- `pools[].gate` the gate's lock name, or `null`

### Discovery

`GET /discovery`: the devices on the hub's adb server that no live Resource of the Registry names (FR-4, FR-5), so a freshly paired phone shows up before anyone registers it. Read only: it asks `host:version` and `host:devices-l`, plus one serial read for each `host:port` id in `device` state, and never starts a server, connects or pairs. A Resource that is retired or seed-missing no longer names its phone. A device the private QA file names is left out, so no QA serial appears in the body. An adb server that is not running is `note: no adb server` with `devices: []`, still 200. An unknown host key is 503 `HUB_HOST_UNKNOWN`. `/status` and `/discovery` take the host observations (the process inventory, the adb listing and the process starts of the lock owners) from an in-memory snapshot gathered in a worker thread, which a read refreshes at most once per 2 s pass; the first read after a start waits for the first gather, and a failed gather logs `HUB_API_OBSERVE_FAILED` and keeps the last snapshot.

- `format` always `1`
- `host` the host key the service runs on: `linux` (the Hub API on big-chungus). A service on the Mac's key answers `host: mac`, `via: devicectl`, `port: null`
- `via` how the host was asked: `adb` on `linux`, `devicectl` on `mac`
- `port` the adb server port that was asked, or `null` on a host that does not use adb
- `note` `null`, `no adb server` (none is running) or `adb did not answer` (it is wedged or not adb)
- `devices[].serial` the phone's serial, or `null` when it could not be read (an `unauthorized` or `offline` `host:port` id)
- `devices[].model` the model adb lists, or `null`
- `devices[].id` the adb id: the serial over USB, the mDNS service name, or `host:port`
- `devices[].state` the state adb lists it in (`device`, `unauthorized`, `offline`, ...)

### IdentityVerification

`POST /identity/verify` accepts only `{platform, serial, model, transport_id?}`. Android requires both serial and model with enrollment identity validation; iOS returns `platform_unavailable`. For a discovered host:port transport whose id does not encode its serial, pass its `id` as `transport_id` (ASCII letters, digits, dots, underscores or hyphens for the host, followed by `:` and port 1–65535; at most 128 characters; IPv6 is not supported). The hint selects exactly one transport only if it appears in a fresh adb listing, never initiates a connection to the endpoint, and is not identity evidence: the hub reads and compares serial and model afresh. Without the hint, serial and mDNS selection is unchanged; the hub does not scan host:port devices. Each call makes one bounded listing and at most one bounded getprop read. It queries the hub's existing adb server via a read-only socket and compares a fresh getprop read using the enrollment verifier. It never starts adb, registers, persists a choice, takes or changes a lease, pairs or modifies a device. Private QA identities from the private QA file and Registry `dedicated_qa` records are suppressed, including an identity unexpectedly read from another target. The Registry and QA list are read again after the device read; if either cannot be read the result is `unavailable` with no observed identity. Known adb transport authorization and offline/not-found failures are classified as `unauthorized` and `unavailable`; other transport or shell failures are `readback_failed`. A 200 is an operation result, not necessarily a verification success; invalid object fields return `invalid_request` in the same shape, while a non-object body is a 400 problem.

- `outcome` `verified`, `identity_mismatch`, `missing_fields`, `readback_failed`, `unavailable`, `unauthorized`, `platform_unavailable` or `invalid_request`
- `verified` true only when this call compared both requested fields against a successful readback
- `checked_at` completion time on the hub clock as ISO 8601 for an attempted Android check; null when refused before checking. This is not an expiry or a promise of current identity.
- `observed.serial` serial read back, or null
- `observed.model` model read back, or null
- `observed.manufacturer` manufacturer read back, or null

Discovery and prior verification responses are not verification for a later operation. Enrollment with verification independently reads the phone again; its existing ambiguous-write recovery rules remain unchanged. When no matching serial or serial-encoded mDNS transport is listed, enrollment can resolve already-connected, authorized host:port transports by fresh property reads: it scans at most eight, with a one-second deadline per scan read, refuses ambiguous matches or read faults, and re-reads the selected transport before writing. It never connects or pairs. If a direct serial/mDNS transport is listed, its mismatch or read failure never triggers endpoint fallback. Consumers should treat the preliminary result as point-in-time only.

### Status

`GET /status`: every Resource's Reachability, Hold and Queue in one document (FR-14, AD-41), so a reader never recomputes a queue. `hosts` holds one view for each host the service has: its own first (`linux`), then one for each spoke host that has pushed (the Mac's, `mac`, Story 9.5: `POST /agent/push`), embedded unchanged; a second spoke host adds its key with no change to any key here. A host's view is exactly what `hub-device status --json` would print on that host for a service reader: the v1a lists (`phones`, `locks`, `waiters`, `reservations`, `inventory`, `emulators`), each row naming its `resource`, `deploy_target` (a Resource deploys install to is visibly marked) and `reachability`. A Resource's Registry fields (names, Capabilities, retired and seed-missing visibility) are under `registry` only, never in a view. Nothing derived from time is cached: every answer is derived from the lock dir, the Registry file, the Event Log and the clock at the moment of the request (and from the host snapshot described under `GET /discovery` for the inventory, the adb listing and process starts; while the service's track socket is open its adb listing is the socket's latest push, so a phone's `reachability` here is current), so a Lease past its `expires_at` reads `stale: true` and has no `expected_end` with no file changed. That holds for this service's own view only: a pushed view (`hosts.mac`) is embedded unchanged, so its time-derived fields (`stale`, `expected_end`, queue positions) are as of its push, which is why `stale.<host>` flags it once it is older than `registry.reachability_max_age_s`. While the Hub API holds a spoke host marked unreachable (Story 9.6), its pushed view is shown as a copy in which every row that has a non-null `reachability` reads `offline` (`checked_at` the failure, `age_ms` on this clock); the pushed view itself is never changed, so it shows again unchanged once the mark clears. For a `dedicated_qa` Resource the `serial`, `udid` and `adb_id` of its rows, and a Lease's `phone` and `device` serial and adb id, are `null` (the keys stay). An unknown host key is 503 `HUB_HOST_UNKNOWN`.

- `format` always `1`
- `contract` the contract version of this document
- `checked_at` an ISO time, the service's clock when it built the document
- `stale.*` the views the service shows from an earlier push, keyed by host key, each `{since, unreachable}`: `since` an ISO time, when this service received the view (`null` when the host has no view), `unreachable` `null` or `{since, reason}` (an ISO time and one word, `refused`, `timeout` or `ssh-error`) while the Hub API holds the host marked unreachable. A host has a key when its pushed view is more than `registry.reachability_max_age_s` (60 s) old, judged on this service's clock when the document is built (exactly the limit is still current), or when it is marked unreachable (a marked host that never pushed has the key with `since: null` and no `hosts` entry); a host that has not pushed and is not marked has no key, and this host's own view is read fresh, so it never has one. `stale` is derived on every answer and never pushed or stored, and no frame is sent when a view turns stale (time alone causes no frame)
- `signals.starving[].host` the host key whose view the waiter queues on
- `signals.starving[].resource` the Resource id of the lock, or `null`
- `signals.starving[].pool` the Pool a Pool request waits on, or `null`
- `signals.starving[].lock` the lock the waiter queues on, or `null`
- `signals.starving[].lease_id` the waiter's request id, or `null`
- `signals.starving[].request` a Pool request's id, or `null`
- `signals.starving[].claimant.kind` the Claimant's kind: `deploy`, `agent` or `person` (a `hub-job` or a waiter of unknown kind is never listed)
- `signals.starving[].claimant.holder` who waits, or `null`
- `signals.starving[].claimant.repo` the Claimant's repo, or `null`
- `signals.starving[].claimant.run` the Claimant's run, or `null`
- `signals.starving[].since` an ISO time, when the waiter took its place
- `signals.starving[].starving_at` an ISO time, `since` plus the policy's `signals.starvation_wait_min` (15) minutes: the waiter is starving when a reader's `now` reaches it (no hub timer flips a flag)
- `signals.pending[].host` the host key whose own Event Log the entry was folded from, or `null`
- `signals.pending[].event_id` the opening `timeout` event's id, or `null`
- `signals.pending[].at` the opening event's `ts` (ISO), or `null`
- `signals.pending[].lock` the lock the delivery waits on
- `signals.pending[].resource` the Resource id, or `null`
- `signals.pending[].repo` the repo the delivery is owed to
- `signals.pending[].run` the run that timed out
- `signals.pending[].job` the job name, or `null`
- `signals.pending[].holds.*` the Holds that blocked the timeout, as the 2026-11-28 Story 11.3 note lists them, or `null`
- `signals.pending[].holds_more` the count of blocking Holds cut from `holds` (`0` when none were)
- `signals.pending[].blocked_by` the timeout's `blocked_by`, or `null`
- `signals.away[].host` the host key the Resource lives on
- `signals.away[].resource` the Resource id
- `signals.away[].state` `offline` or `absent`
- `signals.away[].since` an ISO time, when the state began to hold
- `signals.away[].flag_at` an ISO time, `since` plus the policy's `signals.away_flag_min` (30) minutes: the Resource is away when a reader's `now` reaches it
- `signals.away[].view_at` an ISO time, when the reading was taken (the render's own instant for a track-live reading), or `null`
- `signals.retire[].host` the host key the Resource lives on
- `signals.retire[].resource` the Resource id
- `signals.retire[].absent_since` an ISO time, when the `absent` state began to hold
- `signals.retire[].suggest_at` an ISO time, `absent_since` plus the policy's `signals.retire_suggest_absent_days` (14) days: retiring the Resource is suggested when a reader's `now` reaches it
- `signals.retire[].view_at` as for `signals.away[].view_at`
- `hosts.{host}.phones[].device` the word a Claimant says for the phone
- `hosts.{host}.phones[].lock` the lock a Hold takes
- `hosts.{host}.phones[].deploy` `true` for the phone deploys install to
- `hosts.{host}.phones[].name` the phone's display name
- `hosts.{host}.phones[].model` the phone's model, or `null`
- `hosts.{host}.phones[].serial` the phone's serial, or `null` (always `null` for a `dedicated_qa` phone)
- `hosts.{host}.phones[].held` `free`, `lease` or `lock` (a Job Hold)
- `hosts.{host}.phones[].holder` the Lease's holder, or `null`
- `hosts.{host}.phones[].lease_id` the Lease's id, or `null`
- `hosts.{host}.phones[].why` the Lease's `why`, or `null`
- `hosts.{host}.phones[].expires_at` the Lease's expiry (ISO), or `null`
- `hosts.{host}.phones[].adb_id` the adb id recorded on the Lease, or `null`
- `hosts.{host}.phones[].repo` the repo of a Job Hold, or `null`
- `hosts.{host}.phones[].run` the run of a Job Hold, or `null`
- `hosts.{host}.phones[].presence` what adb says: `reachable`, `unauthorized`, `offline` or `absent`
- `hosts.{host}.phones[].usb.attached` the phone's USB evidence (MOBI-53): `true` when the phone's serial is among the host's USB devices (sysfs), whatever any adb server says, `false` when it is not, `null` when the host cannot read its USB devices (a Mac) or the phone has no serial
- `hosts.{host}.phones[].usb.holders` for an attached phone: every running adb server that holds its USB interface (lists its serial as an id, not `detached`; the hub's own server included), each `{port, pid}` (`.usb.holders[].port`, `.usb.holders[].pid`; read over the read-only wire, never started); empty otherwise
- `hosts.{host}.phones[].usb.unread` the ports of the running adb servers that could not be read for `holders` (a service reads only the servers its gather observed)
- `hosts.{host}.phones[].resource` the Resource id
- `hosts.{host}.phones[].deploy_target` `true` for a Resource deploys install to
- `hosts.{host}.phones[].reachability.state` `reachable`, `unauthorized`, `offline`, `absent` or `unknown`
- `hosts.{host}.phones[].reachability.checked_at` an ISO time, when the host read it, or `null`
- `hosts.{host}.phones[].reachability.age_ms` the reading's age in ms as of this document, or `null`
- `hosts.{host}.phones[].reachability.stale` `true` when the reading is older than `registry.reachability_max_age_s` or there is none: a reader never shows a stale reading as current
- `hosts.{host}.locks[].lock` the lock
- `hosts.{host}.locks[].device` the word for the phone it stands for, or `null`
- `hosts.{host}.locks[].kind` `lease` or `lock` (a Job Hold)
- `hosts.{host}.locks[].stale` `true` for a Hold the next taker reclaims (a Lease past its `expires_at`, a dead job)
- `hosts.{host}.locks[].lease_id` the Lease's id, or `null` for a Job Hold
- `hosts.{host}.locks[].holder` the Claimant of a Lease, or `null`
- `hosts.{host}.locks[].why` what the Lease is for, or `null`
- `hosts.{host}.locks[].repo` the repo of a Job Hold, or `null`
- `hosts.{host}.locks[].run` the run of a Job Hold, or `null`
- `hosts.{host}.locks[].pid` a Job Hold's process, or `null`
- `hosts.{host}.locks[].holder_pid` the process a Lease is tied to, or `null` (an API Lease has none)
- `hosts.{host}.locks[].started_at` an ISO time, when the Hold was taken, or `null`
- `hosts.{host}.locks[].expires_at` the Lease's expiry (ISO), or `null` for a Job Hold
- `hosts.{host}.locks[].phone.*` the phone a Lease holds (`serial`, `adb_id`, ...), or `null`
- `hosts.{host}.locks[].emulator.*` the emulator a Lease holds, or `null`
- `hosts.{host}.locks[].resource` the Resource id, or `null` for a lock that is no Resource
- `hosts.{host}.locks[].deploy_target` `true` for a Resource deploys install to, or `null` with no Resource
- `hosts.{host}.locks[].reachability.*` the Resource's Reachability as for a phone, or `null`
- `hosts.{host}.locks[].expected_end` an ISO time: when the Hold is expected to end, from the one ETA (`tools/ci/lib/eta.mjs`), never later than the Lease's `expires_at`; `null` for a stale Hold, when the upper bound is unknown or when the ETA cannot be computed
- `hosts.{host}.waiters[].lock` the lock the waiter queues on
- `hosts.{host}.waiters[].device` the word for the phone, or `null`
- `hosts.{host}.waiters[].position` its place in that queue (1 is next; a Reservation is not counted)
- `hosts.{host}.waiters[].lease_id` the request id, or `null`
- `hosts.{host}.waiters[].holder` who waits, or `null`
- `hosts.{host}.waiters[].why` what for, or `null`
- `hosts.{host}.waiters[].since` an ISO time, when it took its place
- `hosts.{host}.waiters[].stale` `true` for a ticket nobody serves any more
- `hosts.{host}.waiters[].kind` `lease`, `job` or `hub-job`
- `hosts.{host}.waiters[].repo` a deploy job's repo, or `null`
- `hosts.{host}.waiters[].run` a deploy job's run, or `null`
- `hosts.{host}.waiters[].job` a deploy job's job name, or `null`
- `hosts.{host}.waiters[].eta.*` the live ETA `{lo_ms, hi_ms, low_data}`, or `null`
- `hosts.{host}.waiters[].claimant_kind` `agent` or `person` from a Lease's ticket, `null` for a job or a hub-job or for a ticket written before v1.2.56; readers build the Claimant per the 2026-11-28 additive note (`claimantOf` in `tools/registry/signals.mjs` is the hub's own implementation of it)
- `hosts.{host}.waiters[].request` a Pool request's id; only on the row of a Pool request, which is listed once
- `hosts.{host}.waiters[].pool` the Pool the request waits on; only on the row of a Pool request
- `hosts.{host}.waiters[].positions.*` the request's place in each member's queue, by lock; only on the row of a Pool request
- `hosts.{host}.waiters[].resource` the Resource id, or `null`
- `hosts.{host}.waiters[].deploy_target` `true` for a Resource deploys install to, or `null`
- `hosts.{host}.waiters[].reachability.*` the Resource's Reachability, or `null`
- `hosts.{host}.reservations[].lock` the lock the Reservation holds a place on
- `hosts.{host}.reservations[].device` the word for the phone, or `null`
- `hosts.{host}.reservations[].run_key` the run key (`owner--repo--run`)
- `hosts.{host}.reservations[].repo` the run's repo, or `null`
- `hosts.{host}.reservations[].run` the run's id, or `null`
- `hosts.{host}.reservations[].place` its place in the queue
- `hosts.{host}.reservations[].blocking` `true` while it holds the lock back from the waiters behind it
- `hosts.{host}.reservations[].grace.*` where its grace period stands (`state`, `ends_at`, ...)
- `hosts.{host}.reservations[].reserved_at` an ISO time
- `hosts.{host}.reservations[].expires_at` an ISO time, its ceiling
- `hosts.{host}.reservations[].stale` `true` once past its ceiling
- `hosts.{host}.reservations[].resource` the Resource id, or `null`
- `hosts.{host}.reservations[].deploy_target` `true` for a Resource deploys install to, or `null`
- `hosts.{host}.reservations[].reachability.*` the Resource's Reachability, or `null`
- `hosts.{host}.inventory.adb_servers.*` the adb servers running on the host
- `hosts.{host}.inventory.emulators.*` the emulator processes running on the host
- `hosts.{host}.inventory.xvfb.*` the Xvfb displays running on the host
- `hosts.{host}.emulators[].lease_id` the emulator Lease's id
- `hosts.{host}.emulators[].slot` the slot lock (`emulator-<n>`)
- `hosts.{host}.emulators[].profile` `default` or `playstore`
- `hosts.{host}.emulators[].serial` the adb serial (`emulator-<console port>`)
- `hosts.{host}.emulators[].console_port` the console port
- `hosts.{host}.emulators[].adb_server_port` the emulator's own adb server port
- `hosts.{host}.emulators[].avd` the AVD's name, or `null`
- `hosts.{host}.emulators[].created_at` an ISO time
- `hosts.{host}.emulators[].pids.*` the recorded processes (`role`, `pid`, `alive`, ...)
- `hosts.{host}.emulators[].resource` always `emulator`
- `hosts.{host}.emulators[].deploy_target` always `false`
- `hosts.{host}.emulators[].reachability.*` the Pool's Reachability (`unknown`: it has no transport yet)
- `registry.rev` the Registry's revision (`0` when the in-memory seed answers)
- `registry.source` `file` or `seed`
- `registry.resources[].id` as in `ResourceList`
- `registry.resources[].lock` as in `ResourceList`
- `registry.resources[].name` as in `ResourceList`
- `registry.resources[].kind` as in `ResourceList`
- `registry.resources[].host` as in `ResourceList`
- `registry.resources[].identity.*` as in `ResourceList` (QA redacted)
- `registry.resources[].capabilities.*` as in `ResourceList`
- `registry.resources[].deploy_target` as in `ResourceList`
- `registry.resources[].seeded` as in `ResourceList`
- `registry.resources[].seed_missing` as in `ResourceList`
- `registry.resources[].created_at` as in `ResourceList`
- `registry.resources[].retired_at` as in `ResourceList`
- `registry.resources[].visibility` as in `ResourceList`

`registry.resources` is the same list `GET /resources` serves (visible and retiring Resources, in the Registry's order), with no `reachability`: a Resource's Reachability is in its host's view only.

### AgentPushAck

`POST /agent/push` (Story 9.5, AD-49; the Event Log replica is Story 10.1): a spoke host's Host Agent tells this service what changed on its host. It is the only route the agent calls on the Hub API besides `GET /resources`, always through `hub-client` (the agent never opens a socket of its own). The body is under "Request bodies". The answer is 200 in both cases:

- `applied` `true` when the push was applied, `false` when its `(boot, seq)` had already been applied (the same `boot` and a `seq` not above the applied one): nothing changed and no frame was scheduled
- `host` the pushing host's key, as sent
- `boot` the agent's boot id, as sent
- `seq` the push's sequence number, as sent
- `replica.*` the settled sizes of the Hub API's replica of the pushing host's Event Log (Story 10.1), keyed by month (`2026-11`): the byte size of each `replicas/<host>/<YYYY-MM>.jsonl`, `{}` before anything was replicated. The agent keeps no cursor of its own: it resumes from these sizes, including at its start, and a duplicate's answer reports them too

### StreamFrame

`GET /stream`: the change stream of the status document (FR-14, AD-43), the Candybar SSE wire. It is not JSON: the response is `text/event-stream` with `Cache-Control: no-store` and `X-Accel-Buffering: no`, and it stays open until the client or the service ends it. Loopback only, like every route.

- The first bytes of every connection are `retry: 3000` (a client reconnects after 3 s). A frame is `id: <boot>-<seq>`, `event: <type>` and one line `data: <JSON>`, ended by a blank line. The id matches `^[0-9a-f]{12}-[0-9]+$`: `<boot>` is 12 hex characters the service mints at each start, `<seq>` counts the frames of that boot from 1. The data starts with `type`, `seq`, `key` and `at`.
- Types. `ready` is the opening of a new connection (no `Last-Event-ID`) and carries the whole `/status` document in `status`. `status` is the whole document again (absolute: a client that has one needs no earlier one). `event` is one Event Log line, `event` with its id as `event_id` (its id in the Event Log, whichever way a client read it: a client dedupes on it). `reset` is the opening of a connection that cannot resume, with `reason: unresumable` and the whole document, and the client then refetches `GET /history` (the Event Log's read route, see `History`).
- An opening frame (`ready` or `reset`) is per connection: its id is `<boot>-<cursor>` (the last seq emitted, `<boot>-0` before the first frame), it takes no seq of its own and is never replayed to another client.
- The service keeps the last 1024 frames of its boot. A `Last-Event-ID` of this boot whose seq is still covered by them (at least the oldest kept seq minus one, at most the cursor) resumes: the connection gets `retry: 3000` and then every frame after that seq, with no opening frame and no document. Any other id (another boot, so after a restart; a malformed id; an evicted or future seq) gets `reset`.
- A comment line `: keepalive` (no id) is sent after `api.stream_keepalive_s` (15 s) of silence on a connection, whatever else the other connections got. A client that falls far behind (more than 8 MiB buffered for it) is disconnected and reconnects with its last id; the replay of a connection's opening is not held to that bound.
- When the service stops, every stream ends, and a `GET /stream` that arrives while it stops is 503 `HUB_API_RESTARTING` (`retry: requeue`). A connection that needs the document (no `Last-Event-ID`, or one that gets `reset`) on a host that does not know its key is 503 `HUB_HOST_UNKNOWN`, with no stream; an exact resume never builds the document and does not read the host key.
- Live frames come from the change feed (Story 8.5, `tools/hub-api/changes.mjs`). The service watches (`fs.watch`, never `recursive`) the lock dir, `emulators/`, every `<name>.lock`, `<name>.queue` and `<name>.reservations` directory and the Event Log dir, and re-arms those watches on every notification, so a directory created or replaced later is watched from then on. Whatever name or kind of change the OS reports is ignored: any notification, from any writer (`hub-device`, a deploy job, the service itself), schedules one re-read after a fixed window of 250 ms from the first notification of a burst, so a change reaches a subscriber in well under 2 s. The re-read sends one `event` frame per new Event Log line (a month that rolls over is followed into the next file), then one `status` frame when the document changed.
- Nothing is emitted for a change that only time causes (a Hold's expiry, a grace end, a reading going stale, a heartbeat touching a lock's `alive` file): a re-read renders the document again as of the previous frame's instant, and sends no `status` frame when it is the same. A reader derives those fields from `at` and its own clock.

The fields of a frame's data:

- `type` `ready`, `status`, `event` or `reset`
- `seq` the frame's seq (for an opening frame, the cursor it resumes from)
- `key` `status` for a `status` frame, the event's id for an `event` frame, else the frame's type
- `at` an ISO time: when the frame was made, or the event's own `ts` for an `event` frame
- `reason` `unresumable`; only on a `reset` frame
- `status.*` the whole `/status` document, exactly the fields of `Status` above; on `ready`, `status` and `reset` frames
- `event_id` the Event Log line's id; only on an `event` frame
- `event.*` the Event Log line as its writer allowlisted it (no serials); only on an `event` frame

### History

`GET /history?resource&pool&claimant&repo&from&to&cursor&limit` (Story 10.2, FR-18, UJ-4, AD-40): the Event Log of both hosts, this host's own log and each peer host's replica (`replicas/<host>/`, Story 10.1), filtered, merged and paged. Everything is keyed by host key, so a further peer host needs no new field. It never compacts or deletes an event, and writes nothing of its own: its only writes are those of a peer call (the Story 9.6 mark, one `host-reachability` event in this host's log) and of the replica's own writer (settling a torn replica tail, and the pushes a sync causes).

Query. Every key is optional and none may repeat or be empty; any other key is 400 `HUB_USAGE` `bad-query`. The filters are ANDed.

| Key | Meaning |
|-----|---------|
| `resource` | a Resource id or name; an event matches by its `resource` field, or, when it has none (a v1a event), by its `lock` (`adb` is the S26, `emulator-<n>` the emulator Pool, a `res-*` lock its Registry record) |
| `pool` | a Pool name (`phone`, `emulator`); an event matches by its own `pool` (a Pool request's events) or when its Resource is a member of the Pool (a gate Pool: its lock's Resource); a name the Registry has no Pool for matches by the event's own `pool` only |
| `claimant` | an event's `claimant.kind` (`agent`, `person`, `deploy`, `hub-job`) or `claimant.holder` |
| `repo` | `owner/name`: the event's `claimant.repo` or `delivery.repo` |
| `from`, `to` | an ISO time (`2026-11-01T00:00:00Z`, or a date); an event matches when `from` <= its `ts` < `to`, and an event with no readable `ts` matches neither bound. A bad time, or `from` after `to`, is 400 `bad-range` |
| `limit` | a whole number from 1 to 1000 (default 100); anything else is 400 `bad-limit` |
| `cursor` | the `cursor` of an earlier answer, with the same filters; anything this API did not give out, or a position the log never had, is 400 `bad-cursor` |

Order and paging. Order is total per host: the month, then the byte offset of the line (the offset is in the event's `id`, `<host_id>/<YYYY-MM>/<offset>`, the same for a replica line as for its source line). Across hosts the entries are merged by `ts` (a tie goes to the host key that comes first (`linux`, then `mac`); a line with no readable `ts` first), and the answer says `cross_host_order: display-only`: a consumer never derives an order between two hosts' events from it. The `cursor` is opaque and decodes to `{<host key>: "<month>/<offset>"}` (base64url of that JSON): where each host's next read starts, so lines that did not match are never scanned twice. Paging through with `cursor` returns every line that matches exactly once, none is ever compacted or deleted, and an answer's `cursor` is also good after `more` is `false` (it picks up the events written since).

Gaps. A peer's replica holds what its Host Agent pushed, so a Mac that sleeps leaves it short. When a peer's `synced_through` is before the window's end (`to`, else the request's receipt time), the Hub API first calls that host's `POST /agent/sync` with the replica's sizes (behind the Story 9.6 marks: a host marked unreachable fails at once, with no call, and a call that fails at the ssh leg marks it), then reads the replica. A window the replica cannot be shown to cover is `partial: true`; time the peer was unreachable but later synced is complete.

- `format` always `1`
- `events[].id` the event's id (`<host_id>/<YYYY-MM>/<byte offset>`)
- `events[].host` the host key whose log it is (`linux`, `mac`)
- `events[].event.*` the Event Log line as its writer allowlisted it (no serials)
- `cursor` the opaque cursor to continue from, or `null` when no host has a log and the request had no cursor
- `more` `true` when matching lines remain after this page
- `partial` `true` when some peer's `synced_through` is `null` or before the window's end
- `synced_through.*` by host key: an ISO time, or `null`. The latest of the send time of a `/agent/sync` the agent answered `synced: true` (kept in memory by the service) and the `ts` of the replica's last complete line; this host's own is the request's receipt time
- `unreachable_ranges[].host` the peer host key
- `unreachable_ranges[].from` an ISO time, the start of a range the peer could not be asked, from the `host-reachability` events of this host's log (an `unreachable` opens it, the next `reachable` closes it), clipped to `max(from, synced_through)`
- `unreachable_ranges[].to` an ISO time, the end of the range (the window's end for one still open)
- `cross_host_order` always `display-only`
- `checked_at` an ISO time, the service's clock when it received the request

Since 2026-11-28 (Story 11.3, AD-58), a `timeout` event written by `queuedLock` carries `holds` (at most 8 `{role, place (ahead only), kind, holder, lease_id, why, since, until}` entries naming the blocking Holds, each `why` cut to 120 code points plus an ellipsis, always present, even empty, unless the 4 KiB shrink removed it) and, when entries were cut off, `holds_more` (their positive count). A client reads them through `events[].event` here and through `event.*` on the stream like any other additive field; a `timeout` event from an older pin, a Lease or Pool timeout, or a line the 4 KiB shrink emptied has neither, and its `blocked_by` remains its only naming of who held the lock.

Since 2026-11-28 (Story 11.4, AD-58), the catch-up's live pass writes one `delivered` event per build it installs (`by: catch-up`) or confirms (`by: manual`) on the device's lock, beside the `refused` event of a newer build. It carries `claimant.kind: hub-job`, `delivery` (`repo`, `run`, `version`) and `by`; the pass writes nothing in watch mode, for a skipped (`ahead`) or failed build, or for an iPad repair. A client reads it through `events[].event` here and `event.*` on the stream like any other additive field, and an older reader ignores it. A pending delivery, a `timeout` event with `reason: delivery-pending`, is closed in the Hub API's fold only by a matching `delivered` (same repo and lock, run at least the pending run), a same-repo `refused` on the lock, or a same-repo deploy `acquire` on the lock; nothing else closes it, so a pending delivery is never silently forgotten.

### Utilisation

`GET /utilisation?from&to` (Story 10.3, FR-18, AD-40): how each Resource spent the window `[from, to)`, as ms and as a share of the window, in five classes. Everything is keyed by host key and by Resource, so a further host, phone or `res-*` Resource is covered with no new field. It writes nothing of its own (only a peer call's mark and the replica writer's pushes, as `/history`).

Query. `from` is required, `to` is optional; no key may repeat or be empty, and any other key (or a missing `from`) is 400 `HUB_USAGE` `bad-query`. `from` and `to` are ISO times as for `/history`; a bad time, or `from` not before the effective `to`, is 400 `bad-range`. `to` defaults to the request's receipt time and is never later than it (a later `to` is clipped to it).

Classes. Each instant of the window is exactly one of these, checked in this order:

| Class | Meaning |
|-------|---------|
| `unknown` | the Resource's host has not synced that far (the instant is after that host's `synced_through`, or the host has none) |
| `held` | a Hold (a Lease or a deploy job's lock) covers it |
| `idle_while_reserved` | a deploy run's Reservation covers it and no Hold does |
| `idle` | the Resource reads `reachable` (an emulator slot has no readings: its free time is `idle`) |
| `away` | the Resource reads any other state (`absent`, `offline`, `unauthorized`, ...) |
| `unknown` | no Reachability reading covers it (before the first reading, after a probe's `registry.reachability_max_age_s`, after a `track-lost`, or a reading of `unknown`) |

(`unknown` past `synced_through` wins over a Hold and a Reservation; a Hold or a Reservation wins over having no reading.) A `track` reading holds until the Resource's next `reachability` event; a `probe` reading holds until its `checked_at` plus `registry.reachability_max_age_s`. A Hold runs from its `acquire` to its release, force-release or reclaim (never past what the event's `held_ms` says), or, while open, to its Lease's `expires_at` as extended; a Reservation runs from its claim to its release, expiry or force-release, or to its ceiling. A lock-only v1a event with no `resource` field counts for the Resource its lock stands for. The `emulator` gate lock is not a Hold: the Pool's time is its slots' (`emulator-<n>`).

The answer is built from one folded timeline per host source (this host's Event Log, each peer's replica) that the service keeps in memory and advances over only the bytes appended since the last request: it never walks the whole log per request. A restart forgets it and the first request rebuilds it. Gaps are as for `/history`: a peer whose replica may lack the window is asked to push first, and a window the replica cannot be shown to cover answers `partial: true`.

The Resources are the Registry's live ones, plus any retired at or after `from`, in the Registry's order. The emulator Pool's row is the sum of its slots' (its `span_ms` is `window_ms` times the number of slots). The slots are `emulator-1` to the host's Pool size and any other slot the log shows. A row names no identity, serial or UDID.

- `format` always `1`
- `from` an ISO time, the window's start
- `to` an ISO time, the window's end (clipped to the request's receipt time)
- `window_ms` the window's length in ms
- `resources[].id` the Resource's id
- `resources[].name` the word a Claimant says
- `resources[].kind` `phone`, `tablet` (MOBI-99), `ios-lane` or `emulator-pool`
- `resources[].host` the host key the Resource lives on
- `resources[].span_ms` the ms the shares are of: `window_ms` (the emulator Pool's: `window_ms` times its slot count)
- `resources[].ms.held` whole ms held
- `resources[].ms.idle_while_reserved` whole ms idle while reserved
- `resources[].ms.idle` whole ms idle
- `resources[].ms.away` whole ms away
- `resources[].ms.unknown` whole ms unknown; the five add up to `span_ms`
- `resources[].shares.held` `ms.held / span_ms`, unrounded (0 when `span_ms` is 0)
- `resources[].shares.idle_while_reserved` as above
- `resources[].shares.idle` as above
- `resources[].shares.away` as above
- `resources[].shares.unknown` as above
- `slots[].resource` the Resource id of the Pool the slot belongs to (`emulator`)
- `slots[].slot` the slot lock (`emulator-<n>`)
- `slots[].span_ms` `window_ms`
- `slots[].ms.held` as for a Resource
- `slots[].ms.idle_while_reserved` as for a Resource
- `slots[].ms.idle` as for a Resource
- `slots[].ms.away` as for a Resource
- `slots[].ms.unknown` as for a Resource
- `slots[].shares.held` as for a Resource
- `slots[].shares.idle_while_reserved` as for a Resource
- `slots[].shares.idle` as for a Resource
- `slots[].shares.away` as for a Resource
- `slots[].shares.unknown` as for a Resource
- `partial` `true` when some peer's `synced_through` is `null` or before `to`
- `synced_through.*` by host key, as for `History`: an ISO time, or `null`; this host's own is the request's receipt time
- `checked_at` an ISO time, the service's clock when it received the request

### Capacity

`GET /capacity?from&to[&pool|&resource]` (Story 12.5, FR-19, FR-21, AD-55): how much waiting one more device would save. For every Pool and live Resource (or the one named) over the window `[from, to)`, the hub replays the target's logged demand, as pinned and flexible requests with their waits and holds, at its current device count `c` and at `c + 1`, and serves the figures it measured, the range the replay gives, and a modelled point where the math is valid. Every number is computed in the hub; a client renders. Hub API only: the Host Agent answers 404 `HUB_NO_ROUTE`. It writes nothing of its own (only a peer call's mark and the replica writer's pushes, as `/history`).

Query. Every key is optional and no key may repeat and no value may be empty or longer than 256 characters; any other key is 400 `HUB_USAGE` `bad-query`. `from` and `to` are ISO times as for `/history`, floored to the minute; a bad time, or `from` not before the effective `to`, is `bad-range`. `to` defaults to the request's receipt time floored to the minute and is never later than it (a later `to` is clipped to it); `from` defaults to `to` less the policy's `capacity.default_window_days` (14) days. A window longer than the policy's `capacity.max_window_days` (30) days is `bad-window` (one of exactly that length passes). `pool` names one Pool and `resource` one Resource by id; both together is `bad-target`, and so is a name that is no Pool, or no Resource, of the Registry as of `to` (a Resource that did not exist yet at `to`, or was retired by then, is unknown). Every refusal is raised before the Event Log is read. With neither, the answer lists every Pool, then every Resource, in the Registry's order. A `to` before a Resource's `created_at` gives the estimate the hub gave before that Resource was added: nothing at or after `to` is read, and membership is the Registry as of `to` (a Resource created at exactly `to` is included).

Meaning of a target. `c` is the target's device count: a Pool's members, a single Resource's 1, an emulator target's slots. A request is pinned (it asked for one device) or flexible (any member could serve it); a single Resource is all pinned, so its saving is 0 and it carries `no-flexible-demand`. The measured figures (`measured`) come from the window's logged outcomes and never from a replay. `replay` is the hub's replay at `c` and at `c + 1`, each figure a `{lo, hi}` range (`lo <= hi`) and never a lone point: the optimistic scenario's minimum and the pessimistic scenario's maximum over the full window and every leave-one-day-out window. `savings_hours_per_week` is the range of the paired difference of replayed total waiting at `c` and at `c + 1`, in hours per week. `model` is Erlang C times Allen-Cunneen over the flexible demand, and is `null` on low data, on a pinned share at or over the policy's cap, or on fewer than 3 flexible arrivals; at an offered load of `c` or more it is an unstable object with no figure and the replay is `transient`. No Erlang A figure is ever served. `method.notes` says how membership is read (current Registry attributes, since a `registry-*` event names only the keys that changed) and that a no-wait try on a busy lock writes no event, so arrivals are undercounted while the device is busy.

Flags, from a closed set, in this order: `low-data` (fewer served holds than the one ETA low-data threshold), `no-flexible-demand`, `high-abandonment` (the measured abandoned share is over the policy's `capacity.abandon_flag_share`), `model-mismatch` (`fidelity`, the mid-scenario replayed wait over the measured wait, is outside the policy's `capacity.fidelity_band`), `transient`, `partial` (the answer is partial: a peer host's log may lack the window) and `ios-contention-revisit` (the policy's `capacity.contention_revisit_count` or more `ios-lane-contention` timeouts on the target's own locks within less than `capacity.contention_revisit_days` days of each other). The thresholds themselves are never served.

The answer is built from the capacity fold, which the service keeps in memory (never on disk, no timer): it reads each host's Event Log months once and afterwards only the bytes appended, memoizes finished targets by window, positions and Registry revision, and gives the event loop a turn between targets. A repeat of the same window over an unchanged log is a memo hit (a default `to` moves with the receipt minute); `partial` and `synced_through` are computed on every call and never memoized. Gaps are as for `/history`: a peer whose replica may lack the window is asked to push first, and a window the replica cannot be shown to cover answers `partial: true`. Each served answer logs one `HUB_CAPACITY target=<all|pool:<id>|resource:<id>> window=<from>/<to> ms=<n> cached=<true|false>` line.

- `format` always `1`
- `contract` the contract version of this document
- `window.from` an ISO time, the window's start (floored to the minute)
- `window.to` an ISO time, the window's end (floored, and never later than the request's receipt time)
- `checked_at` an ISO time, the service's clock when it received the request
- `partial` `true` when some peer's `synced_through` is `null` or before `to`
- `synced_through.*` by host key, as for `History`: an ISO time, or `null`; this host's own is the request's receipt time
- `targets[].target.kind` `pool` or `resource`
- `targets[].target.id` the Pool's name, or the Resource's id
- `targets[].target.host` the host key the target lives on, or `null` (a Pool with no match)
- `targets[].members` the Resource ids of the target (an emulator target's is the emulator Resource: its devices are slots)
- `targets[].c` the device count, the replay's baseline
- `targets[].sample.arrivals` the window's pinned and flexible arrivals
- `targets[].sample.holds` how many of them were served a Hold
- `targets[].sample.flexible` how many were flexible
- `targets[].sample.pinned` how many were pinned
- `targets[].sample.censored` how many were still waiting at the window's end
- `targets[].sample.excluded.hub_job` arrivals left out of the sample: a Hub job's
- `targets[].sample.excluded.internal` arrivals left out: the emulator gate's own lock
- `targets[].sample.excluded.smoke` arrivals left out: a smoke test's
- `targets[].sample.excluded.admin` arrivals left out: an administrative Hold's
- `targets[].sample.excluded.match` arrivals left out: a `match` request that is neither this target's nor wholly another's
- `targets[].pinned_share` the pinned share of the arrivals, or `null` with none
- `targets[].low_data` `true` when the served holds are under the one ETA low-data threshold
- `targets[].method.name` the method (`btr`)
- `targets[].method.warmup_h` the replay's warm-up in hours (the policy's)
- `targets[].method.traces` how many traces were replayed (the full window and each leave-one-day-out window)
- `targets[].method.scenarios` how many scenarios ran over each trace
- `targets[].method.notes` the method's notes, as text
- `targets[].measured.arrivals_per_week` the window's arrivals per week
- `targets[].measured.hold_mean_ms` the served holds' mean, or `null`
- `targets[].measured.hold_var_ms2` the served holds' sample variance, or `null` under two
- `targets[].measured.wait_mean_ms` the measured wait's mean, or `null`
- `targets[].measured.wait_p95_ms` the measured wait's 95th percentile, or `null`
- `targets[].measured.utilisation` the share of the window the target's devices were busy, or `null` with no device
- `targets[].measured.abandoned_share` the share of arrivals that timed out, or `null` with none
- `targets[].replay.c.wait_mean_ms.lo` the replayed mean wait at `c`: the range's low, in ms
- `targets[].replay.c.wait_mean_ms.hi` the range's high
- `targets[].replay.c.wait_p95_ms.lo` the replayed 95th percentile wait at `c`: the range's low
- `targets[].replay.c.wait_p95_ms.hi` the range's high
- `targets[].replay.c.abandoned.lo` the replayed abandoned share at `c`: the range's low
- `targets[].replay.c.abandoned.hi` the range's high
- `targets[].replay.c.transient` `true` when the model says the queue at `c` has no steady state
- `targets[].replay.c_plus_1.wait_mean_ms.lo` as for `replay.c`, at `c + 1`
- `targets[].replay.c_plus_1.wait_mean_ms.hi` as above
- `targets[].replay.c_plus_1.wait_p95_ms.lo` as above
- `targets[].replay.c_plus_1.wait_p95_ms.hi` as above
- `targets[].replay.c_plus_1.abandoned.lo` as above
- `targets[].replay.c_plus_1.abandoned.hi` as above
- `targets[].replay.c_plus_1.transient` as above
- `targets[].savings_hours_per_week.lo` the saving of one more device, in hours of waiting per week: the range's low
- `targets[].savings_hours_per_week.hi` the range's high
- `targets[].fidelity` the mid-scenario replayed mean wait over the measured one, or `null`
- `targets[].flags` the flags that apply, from the closed set above, in that order
- `targets[].model.name` the model (`erlang-c-allen-cunneen`); `model` is `null` where the math is not valid
- `targets[].model.offered_erlangs` the offered load, in erlangs
- `targets[].model.stable` `false` at an offered load of `c` or more (the figures below are then `null`)
- `targets[].model.c_min` the least device count with a steady state
- `targets[].model.ca2` the squared variation of the flexible arrivals' gaps, or `null`
- `targets[].model.cs2` the squared variation of the flexible holds, or `null`
- `targets[].model.wq_ms_c` the modelled mean wait at `c`, in ms, or `null`
- `targets[].model.wq_ms_c_plus_1` the modelled mean wait at `c + 1`, or `null`
- `targets[].series[].start` an ISO time, the start of a bucket (UTC-aligned)
- `targets[].series[].arrivals` the window's arrivals in the bucket
- `targets[].series[].wait_mean_ms` their measured mean wait, or `null` with none
- `targets[].series[].wait_p95_ms` their measured 95th percentile wait, or `null`
- `targets[].series[].starved` the starved entries whose `starving_at` falls in the bucket
- `targets[].bucket_ms` the bucket size: 3 600 000 (an hour) for a window of a day or less, else 86 400 000 (a day)
- `targets[].starved[].host` the host key the starving request queued on
- `targets[].starved[].resource` the Resource id of the lock, or `null`
- `targets[].starved[].pool` the Pool a Pool request waited on, or `null`
- `targets[].starved[].lock` the lock, or `null`
- `targets[].starved[].lease_id` the request's id, or `null`
- `targets[].starved[].request` a Pool request's id, or `null`
- `targets[].starved[].claimant.kind` the Claimant's kind: `deploy`, `agent` or `person`
- `targets[].starved[].claimant.holder` who waited, or `null`
- `targets[].starved[].claimant.repo` the Claimant's repo, or `null`
- `targets[].starved[].claimant.run` the Claimant's run, or `null`
- `targets[].starved[].since` an ISO time, when the request took its place
- `targets[].starved[].starving_at` an ISO time, `since` plus the policy's `signals.starvation_wait_min` minutes
- `targets[].starved[].ended_at` an ISO time, when the wait ended, or `null` while it goes on at `to`
- `targets[].pending[].host` the host key whose Event Log the entry was folded from
- `targets[].pending[].event_id` the opening `timeout` event's id, or `null`
- `targets[].pending[].at` the opening event's `ts` (ISO), or `null`
- `targets[].pending[].lock` the lock the delivery waited on
- `targets[].pending[].resource` the Resource id, or `null`
- `targets[].pending[].repo` the repo the delivery is owed to
- `targets[].pending[].run` the run that timed out
- `targets[].pending[].job` the job name, or `null`
- `targets[].pending[].holds.*` the Holds that blocked the timeout, as for `Status`, or `null`
- `targets[].pending[].holds_more` the count of blocking Holds cut from `holds` (`0` when none were)
- `targets[].pending[].blocked_by` the timeout's `blocked_by`, or `null`
- `targets[].pending[].closed_at` an ISO time, when a delivery, refusal or newer deploy closed the entry, or `null` while it is open at `to`

### Lease

`POST /leases`: status 200, the Lease that was taken (after a wait, when the body asked for one). For a phone it is the Lease `hub-device lease <word> --no-connect --json` would take; for an emulator (7.4) it is the Lease `hub-device lease emulator --json` would take, answered once the emulator is booted. It is the one view every service route that answers with a Lease uses (`leaseView` in `tools/device/claims.mjs`).

`POST /leases/{id}/extend`: status 200, the same shape for the Lease after the extension: `expires_at` is the later one (see "Request bodies").

`GET /leases/{id}`: status 200, the same shape for the Lease the id names, a phone's or an emulator's (a client whose connection dropped after the grant fetches its Hold here). A Lease that is still waiting for its lock holds nothing: 404 `HUB_LEASE_NOT_FOUND` with `reason: waiting` (so does an emulator that is still booting); an id nothing knows is 404 with `reason: unknown`.

- `lease_id` the Lease's id (the body's `id`, else one the lock layer minted)
- `resource` the Resource id the lock stands for (`emulator` for an emulator slot)
- `lock` the lock the Lease holds (`emulator-<n>`, the slot, for an emulator)
- `device` the word a Claimant says for the phone (what `hub-device lease --json` calls `device`), or `emulator`
- `holder` the body's `holder`
- `why` the body's `why`
- `claimant_kind` `agent` or `person`
- `started_at` an ISO time, when the Lease was taken
- `expires_at` an ISO time. An API Lease lives until then or until it is released: it is tied to no process, so a restart of the service never reclaims it
- `env.*` what a Claimant exports to use it: the same keys `hub-device lease --json` prints under `env`. A phone's are `HUB_LEASE_ID`, `HUB_DEVICE`, `ANDROID_ADB_SERVER_PORT`, and no `ANDROID_SERIAL`: a phone Lease taken here never finds the phone on adb. When the Lease recorded an adb id (a CLI Lease taken with a connect) and its Resource is `dedicated_qa`, the key stays and its value is `null`, because the adb id embeds the serial and a service never serves it (AD-30: keys stay, values become `null`; every `env` value equal to that adb id is `null` too); a Lease that recorded none has no `ANDROID_SERIAL` key, as before. A lane's (the iPad lane, Story 9.4) are `HUB_LEASE_ID` and `HUB_DEVICE` only: it is the lock and never adb. An emulator's are `HUB_LEASE_ID`, `ANDROID_ADB_SERVER_PORT` (the emulator's own adb server) and `ANDROID_SERIAL` (`emulator-<console port>`)
- `emulator.*` `null` for a phone. For an emulator an object with exactly `slot` (the slot lock, as `lock`), `serial` (the adb serial), `profile` (`default`, `playstore`), `console_port` and `adb_server_port`

### Release

`POST /leases/{id}/release`: status 200, what the release did with the id. It is `hub-device release <id>`: idempotent, so an id that holds nothing and waits for nothing is `outcome: none`, not an error.

- `lease_id` the id that was released
- `outcome` `released` (the Lease held its lock and gave it back), `cancelled` (the id was only a waiter: its place in line is withdrawn and it never held anything) or `none` (nothing held or waited under this id)
- `resource` the Resource id the lock stands for, or `null` for `none`
- `lock` the lock that was released or waited on, or `null` for `none`
- `device` the word a Claimant says for the phone, or `null` for `none`

### ForceRelease

`POST /leases/{id}/force-release`: status 200, the Lease `id` held, ended by force. It is `hub-device force-release <id> --why ...`: the Lease's lock is gone (the next waiter in line is served as after any release) and one `force-release` event records the actor and the `why`. Unlike a release it is not idempotent: an id that holds nothing is 404. `{id}` may also be an emulator slot, `emulator-<n>` (Story 7.8): the answer is the same shape for the Lease that held the slot, with `lease_id` that Lease's id, `lock` the slot and `device` `emulator`, and its emulator is torn down too.

- `lease_id` the id that was force-released
- `outcome` always `force-released`
- `resource` the Resource id the lock stands for
- `lock` the lock the Lease held
- `device` the word a Claimant says for the phone, or `null` for a lock that is no phone of this host's fleet (the iOS lane)
- `holder` who held the Lease
- `why` the `why` the force-release was given

### ReservationForceRelease

`POST /reservations/{run_key}/force-release`: status 200, a deploy run's Reservation ended by force. It is `hub-device force-release --reservation <run_key> --why ...`: a run that died (runner lost, workflow killed before `announce`) leaves its Reservation first in line on `adb` or `mac-ios` until its 3 h ceiling, and nothing outside the run could end it. The Reservation's directory is gone and one `force-release` event (`hold_kind: reservation`) records the actor and the `why`. Unlike a release by the run it is not idempotent: a run key with no Reservation is 404.

- `run_key` the run key that was force-released (`owner--repo--run`)
- `outcome` always `force-released`
- `repo` the run's repository (`owner/name`), from the released record
- `run` the run's id, from the released record
- `released[].lock` a lock whose Reservation of this run was ended (`adb`, `mac-ios`)
- `released[].resource` the Resource id the lock stands for
- `released[].reserved_at` an ISO time, when the Reservation was made
- `released[].expires_at` an ISO time, when its ceiling ends it
- `why` the `why` the force-release was given

### Cancel

`POST /requests/{id}/cancel`: status 200, a waiting request taken out of the line, and the queue of every lock it was taken out of as it stands afterwards. It is `hub-device cancel <id> --resource ...`. The request's own wait ends `HUB_LEASE_CANCELLED` and names the canceller. A Hold is never touched: a request that already holds its lock is 404 `HUB_REQUEST_NOT_FOUND` with `reason: held` (release it).

- `request_id` the id that was cancelled
- `outcome` always `cancelled`
- `resource` the Pool word for a Pool request (`phone`, `emulator`, `match:<query>`, as `pool`), else the Resource id of the lock the request was taken out of
- `pool` the Pool of a Pool request (`phone`, `emulator`, `match:<query>`), or `null` for a request on one lock
- `queues[].lock` a lock the request was taken out of (one for a request on one lock, one per member for a Pool request)
- `queues[].resource` the Resource id the lock stands for
- `queues[].waiters[].place` the waiter's place in that queue (1 is next)
- `queues[].waiters[].lease_id` the waiter's request id
- `queues[].waiters[].holder` who waits
- `queues[].waiters[].why` what the waiter wants it for
- `queues[].waiters[].kind` `lease`, `job` or `hub-job`
- `queues[].waiters[].enqueued_at` an ISO time, when the waiter took its place
- `queues[].waiters[].deadline_at` an ISO time, when it gives up, or `null`
- `queues[].waiters[].pool` the waiter's Pool when it is a Pool request, else `null`

`waiters` lists tickets only (a deploy job's included), never a Reservation, and a queue with nobody left is the empty array `waiters: []`.

### InstallApkRedirect

`GET /install/{slug}/android` (MOBI-59) answers a redirect, not a JSON document, so it has no field list. For an app whose device APK edition is private it reads the app's `latest.json` with the hub's writer keys, presigns the current device APK for 300 seconds with `response-cache-control=private, no-store`, and answers `302` with that link in `Location` and `Cache-Control: no-store`. Each request signs afresh. The Hub API listens on loopback and only the tailnet reaches it; the link is never written into a page object.

Refusals are `application/problem+json`, never a redirect to a URL that would answer 403:

- A 404 `HUB_INSTALL_NOT_FOUND` with `reason` `unknown` (no app has this slug), `public` (the device edition is public: its page links the APK directly), `no-build` (no `latest.json`) or `no-apk` (the pointer has no Android build).
- A 500 `HUB_API_ERROR` with `reason` `internal` (the hub's signing keys are unavailable) or `presign-failed`.

### Problem

- `type` `urn:mobile-deploy-hub:problem:<code>`
- `title` the HTTP status text
- `status` the HTTP status
- `detail` a one-line message
- `code` the error code, from the list below
- `exit` the CLI exit code for this error
- `reason` a short machine-readable reason. The service's own are `no-route`, `method`, `bad-json`, `too-large` and `internal`; a library error carries its own `reason`, and an error with none gets its `code` in lower case

A code may add members to these fields (see "Problem extensions"); an extension never replaces one of them.

## Problem extensions

An error of these codes carries the named members besides the `Problem` fields above. The members only ever grow: a later story adds a row or a member, never removes one.

| Code | Members | Meaning |
|------|---------|---------|
| `HUB_REGISTRY_CONFLICT` | `rev` | The Registry's current revision, so a client can read again and retry. |
| `HUB_REGISTRY_DUPLICATE` | `holder` | The id of the live Resource that already has the serial or UDID. |
| `HUB_API_RESTARTING` | `retry` | Always `requeue`: the service is stopping, so ask again (a wait is placed again with the same `id`). `hub-client` raises the same code, with `api: false`, for a connection reset during a wait (the service died). |
| `HUB_FORCE_RELEASE_JOB` | `repo`, `run`, `job` | The run to cancel instead (`owner/name`, the run id, the job name); each is `null` when unknown (a local run, the catch-up). |
| `HUB_REPLICA_GAP` | `size` | The settled size of the pushed month's replica file, so the agent adopts it and pushes again from it. |

## Request bodies

**`POST /registry/resources`** registers a Resource. The body is a JSON object with only these keys:

- `kind` (required): `phone`, `tablet` or `ios-lane`. A `tablet` (MOBI-99) is an Android device read, watched and leased exactly like a `phone`, by its name, its id or `kind=tablet`; the `phone` Pool never hands one out. A kind never changes.
- `name` (required): a slug of at most 28 characters (lowercase letters and digits, single dashes between). It becomes the word a Claimant says.
- `host` (required): a host key (`linux` or `mac`). An `ios-lane` must be on `mac`.
- `identity`: an object with only `serial`, `model`, `udid` and `profile`, each a non-empty string. A `phone` or a `tablet` needs `model`; an `ios-lane` needs no identity.
- `capabilities`: a flat object (default `{}`). Keys match `^[a-z][a-z0-9_]*$` and are not `allowed_users`, `id`, `name`, `kind`, `host`, `model` or `deploy_target`. A value is a string, a finite number or a boolean.
- `if_rev`: a whole number. When present, the register is refused unless the Registry is at that revision (`HUB_REGISTRY_CONFLICT`). When absent there is no revision check: the name and identity checks run against the Registry as it is when the write commits. A missing Registry file is revision 0, and `if_rev: 0` is accepted for it.
- `actor`: `{holder, via}`, recorded as given. When absent the actor is `{holder: <holder>, via: 'api'}`.
- `holder`: who is registering, used when there is no `actor`. One of the two is required.
- `why`: a string, recorded with the change.
- `display_name` (MOBI-60): a human label of 1 to 80 characters with no control character. When absent it is the name.
- `request_id` (MOBI-60): a lowercase uuid the writer chose before asking, stored on the record and served with it. A register whose `request_id` a record (retired ones included) already carries is the same add asked again: it answers 201 with that record and the current `rev`, writes nothing and logs nothing, whatever the rest of the body says, except a different `kind`, which is `HUB_USAGE` 400 (`kind-conflict`, MOBI-99). A writer that lost the answer (a crash, `HUB_API_UNKNOWN`) asks again, or finds its record by `request_id`. The Bloodbank enroll consumer sends its `command_id`.

The Resource gets the id and lock `res-<name>`, or `res-<name>-<n>` (the smallest free `n` from 2) when a record, retired ones included, already has that id or lock. A missing Registry file is first written as the seed, as its own revision, then the register is the next one. Exactly one `registry-add` event is logged for the register; it names no identity.

Refusals, in the order they are checked: `HUB_USAGE` 400 for the body (`bad-body`, `bad-kind`, `bad-host`, `bad-identity`, `no-model`, `bad-capabilities`, `bad-if-rev`, `bad-why`, `bad-display-name`, `bad-request-id`, `bad-actor`, `no-holder`); `HUB_REGISTRY_NAME` 400 for a name that is not a slug (`not-slug`) or is over 28 characters (`too-long`); `HUB_REGISTRY_CONFLICT` 409 for a stale `if_rev`; then a known `request_id` answers as above (or is `HUB_USAGE` 400 `kind-conflict`); `HUB_REGISTRY_NAME` 409 for a reserved word (`reserved`), a name any Resource already has as a name, id, lock or word (`taken`), or no free `-<n>` up to 999 (`exhausted`); `HUB_REGISTRY_DUPLICATE` 409 for a serial or UDID a live Resource (neither retired nor seed-missing) has (`reason: serial` or `udid`, member `holder`). A retired or seed-missing Resource's identity is free, its name is not.

**`POST /registry/resources/{id}`** edits a Resource's name and Capabilities. The body is a JSON object with only these keys:

- `name`: a slug of at most 28 characters. `display_name` follows it. `id` and `lock` never change.
- `capabilities`: a merge patch. Each key is set to a string, a finite number or a boolean, or removed by `null`; keys it does not name are kept (`dedicated_qa` included). Key rules are the register's.
- `if_rev` (required): a whole number, the revision the edit is based on. Absent is `no-if-rev`; a stale one is `HUB_REGISTRY_CONFLICT` (with `rev`). A missing Registry file is revision 0, and `if_rev: 0` is accepted for it (the seed is written first).
- `actor`, `holder`, `why`: as for a register.
- `id`, `lock`, `kind`, `host` and `identity` are accepted by the body check and always refused, by presence and not by value.

The body must name at least `name`, `capabilities` or one of the refused keys (`no-change` otherwise). An edit that changes nothing commits nothing, logs nothing and answers the current `rev`. Exactly one `registry-edit` event is logged for an edit that changes something; it names no identity.

Refusals, in the order they are checked: `HUB_USAGE` 400 for the body (`bad-body`, `no-if-rev`, `bad-if-rev`, `bad-why`, `bad-capabilities`, `bad-actor`, `no-holder`, `no-change`); `HUB_REGISTRY_NAME` 400 for a name that is not a slug (`not-slug`) or is over 28 characters (`too-long`); `HUB_REGISTRY_CONFLICT` 409 for a stale `if_rev`; `HUB_RESOURCE_NOT_FOUND` 404 (`unknown`); `HUB_RESOURCE_RETIRED` 409 for a retired (`retired`) or seed-missing (`seed-missing`) Resource; for a seeded Resource `HUB_REGISTRY_SEEDED` 409 (`reason` the first refused key of `id`, `lock`, `kind`, `host`, `identity`; or `name` for a different name: a hub release changes those, and the seed overwrites them at each start; its Capabilities stay editable and survive a re-seed); for a runtime Resource `HUB_USAGE` 400 `immutable` for any of those keys; then `HUB_REGISTRY_NAME` 409 for a different name that is reserved (`reserved`) or that any other Resource has as a name, id, lock or word (`taken`, retired ones included).

**`POST /registry/resources/{id}/retire`** retires a Resource. The body is a JSON object with only these keys: `if_rev` (optional, as for a register), `actor`, `holder` and `why`. Exactly one `registry-retire` event is logged, none for a Resource that is already retired.

Refusals, in the order they are checked: `HUB_USAGE` 400 for the body (`bad-body`, `bad-if-rev`, `bad-why`, `bad-actor`, `no-holder`); `HUB_REGISTRY_CONFLICT` 409 for a stale `if_rev`; `HUB_RESOURCE_NOT_FOUND` 404 (`unknown`); `HUB_REGISTRY_SEEDED` 409 (`reason: retire`) for a seeded Resource. A retire is never undone: `retired_at` is not cleared.

**`POST /leases`** takes a Lease on a phone, with no wait. The body is a JSON object with only these keys:

- `resource` or `match` (exactly one): `resource` is a device word (`s24`, `s26`, a registered phone's name, the Pool word `phone`, `emulator`, or the iPad lane's `ipad` or `mac`, which name the `ios-lane` on the Mac: a lock-only take, with the iPad read only when `require_reachable` is `true`; Story 9.4) or a Resource id (`res-…`); `match` is a Capability query (`kind=phone`). An emulator is leased by the word `emulator`, or by a `match` with one `profile=<name>` clause (`profile=playstore`; the profile is a clause, not a body key) or one that only the emulator Pool satisfies (`kind=emulator-pool`, profile `default`). A lease id is never a target.
- `for_ms` (required): a whole number of milliseconds, more than 0. At most 48 h for any Lease and at most 60 min on a deploy target (the S26); the `phone` Pool is narrowed to the phones that allow it, so over 60 min it is the S24.
- `holder` (required): who holds the Lease, recorded as given.
- `why` (required): a non-empty string, what the Lease is for.
- `claimant_kind`: `agent` (the default) or `person`. Recorded on the owner record and on every event of the Lease.
- `wait_ms`: a whole number of milliseconds, 0 or more (default 0, no wait). With more than 0 the request waits for its place in line up to that long, with the connection open and nothing written until the outcome; it needs an `id`.
- `id`: the Lease's id: lowercase letters, digits and dashes, at most 64. An id that already names a Lease or a waiter on any phone is refused, except by the same `holder` (see "Waits"). When absent one is minted (a request with no wait only).
- `actor`: `{holder, via}`, recorded as given on the take's events. When absent the actor is `{holder: <holder>, via: 'api'}`.

A key not listed is `bad-body`. A phone take is `hub-device lease <word> --no-connect`: the lock only (the owner record has `holder_pid: null` and no `device.adb_id`), `findPhone` never runs and adb is never asked. The service's environment is stripped of every `GITHUB_*` key before it is used, so no Lease or event of the API names a repo or a run. For a `match` the members whose reading in the service's own cache is `absent`, `offline` or `unauthorized` are dropped (an `unknown` or missing reading drops nothing); a word is never away, as for `--no-connect` on the CLI. An optional boolean `require_reachable` (default `false`; Story 9.4) says this take needs its device reachable, as `lease ipad` does without `--no-connect`: the host that owns the Resource reads the device before any ticket, lock or event is written (a lane through `devicectl list devices`, a phone through the service's reading cache, no reading counting as `unknown`), and a reading other than `reachable` is `HUB_DEVICE_AWAY` 503 with `reason` set to that state (`offline`, `absent`, `unauthorized`, `unknown`). It names one Resource: with a `match`, a Pool word (`phone`) or `emulator` it is `bad-reachable`. A forward carries it, so the far side checks it.

An emulator take (7.4) is `hub-device lease emulator` through the same Claims calls, with the Hold lock-only and expiry-bound like a phone's (its slot owner has `holder_pid: null` once it is ready, and is never reclaimed for a dead process). It answers when the emulator has booted, which takes minutes, so a client sets a long timeout; the boot and the reap run in a worker thread, so no other request waits for it. The pool's size is the host's, in this order: the `emulator-pool` file in the lock dir, the Registry's `pools.emulator.size`, then 2, each 1 to 8 (`HUB_EMULATOR_POOL` is the CLI's alone; the service ignores it). The Pool request and the `acquire` events carry the `actor` and `claimant_kind`. A client that goes away while the emulator boots aborts the boot: what was made is torn down, the slot is released and the Pool request ends with a `cancel` (`reason: aborted`), and nothing is answered; a Hold granted after the connection closed is released at once (`release`, `reason: undelivered`) and torn down. A repeat of an `id` the same `holder` already holds answers the existing Lease. A stop of the service ends every request still being served (a boot included) as `HUB_API_RESTARTING`; an emulator the service leaves booting when it dies is torn down by the next emulator reap (`holder gone`).

Refusals, in the order they are checked: `HUB_USAGE` 400 for the body (`bad-body`, `bad-target`, `bad-for`, `bad-wait`, `bad-claimant-kind`, `bad-reachable` as a non-boolean or with a `match`, `bad-id`, `no-id`, `bad-actor`, `no-holder`, `bad-why`), all before anything is read (`bad-reachable` for a Pool word or `emulator` comes after the word resolves, with nothing written); `HUB_USAGE` 400 for an unknown device word, an `id` that is already taken, a `profile` clause that is not `profile=<name>` or is given twice, and a `for_ms` over 48 h or over a deploy target's cap (the message names the cap; the deploy-target one ends `lease s24 or an emulator for longer`), with nothing written; `HUB_RESOURCE_RETIRED` 409 (`retired`, `seed-missing`) for a Resource the Registry marks retired or seed-missing; `HUB_NO_MATCH` 404 (`no-match`) when a `match` finds nothing, or when an emulator's profile is unknown or its system image is not installed (`detail` names the image, or the known profiles), with no ticket, lock or event written; `HUB_POOL_CROSS_HOST` 409 when its members span hosts; `HUB_DEVICE_AWAY` 503 (`away`) when every member of a `match` is known away, or (`reason` is the state) when a `require_reachable` take's Resource does not read `reachable`, with nothing written; `HUB_LOCK_TIMEOUT` 409 (`busy`) when the lock is held or anyone waits and no wait was asked for: `detail` keeps `host lock <name> is held …`, and no event is written (a full emulator Pool is the same answer, `detail` `the emulator pool is full …`, with its Pool `request` and `timeout` events); `HUB_EMULATOR_FAILED` 503 (`emulator-failed`) when the emulator does not boot (everything it made is torn down). A wait that runs out of time is the same answer (the `timeout` event is written, and for a Pool `detail` starts `host lock <lock> is held by …` for each held member).

**Waits** (`wait_ms` more than 0, `POST /leases`). The wait is the CLI's `hub-device lease --wait`: one place in line in the queue of the Resource (of every member of a Pool), a `request` event, then one `acquire`, `timeout` or `cancel`. It is bound to the HTTP connection, so a vanished client holds no place and is granted no Hold nobody receives:

- The client mints the `id`, so it can ask again after a lost answer. The server writes nothing, no status line and no header, until the outcome. Every answer of `POST /leases` that knows the id (the body's `id`, else the minted `lease_id` of a success) carries `X-Request-Id: <id>`.
- The ticket's `pid` is the serving process and it carries `claimant_kind`, so a `prune`, `cancel` or `timeout` names the right kind. Nothing is asked of the system for a pid more than once per 2 s.
- The connection closing before the answer is written ends the wait: the ticket is gone and the Event Log has a `cancel` with `reason: aborted`. A Hold granted after that is released at once (a `release` with `reason: undelivered`); a Hold granted before it, with its answer written, stands, and `GET /leases/{id}` returns it.
- A repeat of an `id` already held by the same `holder` answers 200 with the existing Lease (no second take, no event), whether or not it asks for a wait. A repeat of an `id` held by another `holder` is `HUB_USAGE` 400 as any taken id.
- A repeat with the `id` and `holder` of a wait that is still open takes it over: the wait goes on with its original Resource, `for_ms` and deadline and keeps its place (no event), the new connection gets the outcome, and the old connection gets `HUB_LEASE_SUPERSEDED` 409.
- When the service stops (`SIGTERM`), every open wait gets `HUB_API_RESTARTING` 503 with `retry: requeue` and its ticket is withdrawn (a `cancel` with `reason: aborted`); a request that arrives while it stops gets the same. A client places its wait again with the same `id` when the service is back. When the service dies instead (a crash, `SIGKILL`), `hub-client`'s `call()` turns a connection reset during a wait (`waitMs > 0`) into the same `HUB_API_RESTARTING` with `retry: requeue` and `api: false` (a service's own 503 has `api: true`), and `requeueable(error)` is the one test a caller uses to place the wait again; a reset on a write with no wait stays `HUB_API_UNKNOWN`. For a phone wait the dead service's ticket no longer names the `id` (a stale ticket is ignored by the id check), so the repeat is granted exactly one Lease, and the take prunes the dead ticket. An emulator request the crash cut short keeps its `id` taken until the next emulator reap (`holder gone`) tears the orphan down, so it is placed again with a new `id`.

**`POST /leases/{id}/extend`** moves a phone or an emulator Lease's expiry later (AD-16). `{id}` is the Lease's id; there is no holder check (no authentication, so the id is the handle, as on the CLI). The body is a JSON object with only these keys:

- `for_ms` (required): a whole number of milliseconds, more than 0, added to the Lease's current `expires_at`.
- `holder`: who is extending, used when there is no `actor`.
- `actor`: `{holder, via}`, recorded as given. When absent the actor is `{holder: <holder>, via: 'api'}`; one of the two is required (`no-holder`).
- `override`: `{why, actor?}`. `why` is a non-empty string. The override skips the waiters check and nothing else: an expired Lease, the deploy-target cap (60 min) and the 48 h limit still refuse. Its `actor` defaults to the request's actor.
- `resource` (Story 9.3): a non-empty string naming the Resource the Lease is on (a device word or Resource id; `bad-resource` otherwise). With no `resource` the Lease is looked for on this host. A service whose Resource lives on another host forwards the request there (see Forwarding); an object `resource` is a forward's and needs the header.

Refusals, in the order they are checked: `HUB_USAGE` 400 for the body (`bad-body`, `bad-for`, `bad-actor`, `bad-override`, `bad-resource`, `no-holder`), before anything is read; `HUB_DEVICE_JOB_ID` 400 for a `job:` id (a deploy job's place in line, not a lease: the message names the run to cancel); `HUB_LEASE_NOT_FOUND` 404 (`waiting`, `unknown`) for an id that holds nothing (an emulator still booting is `waiting`: its expiry is set when it is ready); `HUB_LEASE_EXTEND_REFUSED` 409 with a `reason`: `expired` (now is at or after `expires_at`), `waiters` (anyone waits in the Resource's queue, a Pool request included; `detail` names each waiter with its place), `cap` (a deploy target would run over 60 min in total, counted from `started_at`) or `too-long` (over 48 h in total). A refusal writes nothing. An extension writes one `extend` event with `actor`; an override also records `why`, and `reason: override` when it skipped waiters that were there (an override sent with nobody waiting records no `reason`, so the log shows when the rule was actually overridden). `HUB_LEASE_LOST` 409 when the lock changed hands between the read and the rewrite.

**`POST /leases/{id}/release`** gives a phone or an emulator Lease back, or withdraws a waiter. The body is a JSON object with only `holder`, `actor` and `resource`, as for an extend (`bad-body`, `bad-actor`, `bad-resource`, `no-holder`); there is no holder check. A `job:` id is `HUB_DEVICE_JOB_ID` 400. A phone's lock is released through the library's `releaseLease`: a Lease writes one `release` event (`reason: by-id`) with `actor`, a waiter one `cancel` event with `actor`. An emulator lease id is released as `hub-device release <id>` does, its teardown (its processes, AVD and ports) run in a worker thread: `released` (the answer's `lock` is the slot), or `cancelled` for a request still waiting its turn (`lock` is `emulator`, `device` `emulator`); an emulator whose processes would not stop is `HUB_EMULATOR_FAILED` 503. An emulator release records no `actor` yet. A lock that is being taken or changed hands since the read is left alone: `HUB_LEASE_LOST` 409 (`reason: being-taken`, `changed-hands`).

**`POST /leases/{id}/force-release`** ends a Lease by force (Story 7.6). `{id}` is the Lease's id; it is looked for on every lock of this host (a phone's, a registered phone's, the iOS lane's, any `res-*` lock), never on another host. There is no holder check and no confirmation step: the caller says who and why, and both are recorded. The body is a JSON object with only these keys:

- `why` (required): a non-empty string, recorded on the event and answered back.
- `actor`, `holder`: as for an extend (`actor` as given, else `{holder, via: 'api'}`; one of the two is required).
- `resource` (Story 9.3): as for an extend. It names the Resource whose host holds the Lease, so the call can be forwarded to it.

The Lease's owner is renamed to a tomb by the one writer (`forceRelease`, `tools/ci/lib/lock.mjs`: the rename decides) and one `force-release` event is written with `hold_kind: lease`, `lease_id`, the Lease's `claimant` and `held_ms`, `actor` and `why` (`reason` is `null`). A waiter already in line is served next. A deploy job's Hold is never ended from outside its run, and a waiter or a Reservation is not a Lease.

**`{id}` = `emulator-<n>` (Story 7.8)** force-releases an emulator slot (`emulator-1` to `emulator-8`; `hub-device force-release emulator-<n> --why ...` is the same call, one Claims function, `forceReleaseEmulator`). The slot's Lease is found by the slot, not by its id (an emulator lease id, `e-...`, is still refused above). The order is fixed: read the slot's owner and emulator record; under the `emulator-reaper` lock write the one `force-release` event (the owner's `lease_id`, `actor`, `why`); tear the emulator down (its recorded processes, AVD, folders) and remove its record; release the reaper lock. The reaper lock, the force and the teardown run in a worker thread. The teardown writes no `release`, so the Lease ends with exactly one event, also across a crash: a crash after the force leaves an ownerless record that the next emulator acquire's reap tears down as an orphan, writing nothing, and the slot stays out of the pool while the record exists. The body is the same. Refusals, before anything is written: `HUB_USAGE` 400 `bad-slot` (`emulator-0`, `emulator-9`, `emulator-01`); `HUB_LEASE_NOT_FOUND` 404 `unknown` (the slot holds nothing); `HUB_LEASE_LOST` 409 (`being-taken`; `changed-hands`: the owner changed between the read and the rename, nothing was torn down); `HUB_LOCK_TIMEOUT` 409 when another teardown holds the reaper lock for more than 2 min. A recorded process that outlives SIGKILL is `HUB_EMULATOR_FAILED` 503: the force stands (the event is written and the slot lock is gone), the record stays, and the next reap retries.

Refusals, in the order they are checked: `HUB_USAGE` 400 for the body (`bad-body`, `no-why`, `bad-why`, `bad-actor`, `bad-resource`, `no-holder`), before anything is read; `HUB_FORCE_RELEASE_JOB` 409 for a `job:` id (a deploy job's place in line), or for a Job Hold that took the Lease's lock between the find and the rename (a lock name is no Lease id: naming a lock a job holds is `HUB_LEASE_NOT_FOUND` `unknown`), with `repo`, `run` and `job` and a `detail` that names `gh run cancel <run> --repo <repo>` (a local run or the catch-up has none: it says to stop the process); `HUB_USAGE` 400 with `reason: emulator` for an id that holds an emulator slot or the `emulator` gate or has an emulator record (its slot's force-release tears it down: Story 7.8); `HUB_LEASE_NOT_FOUND` 404 (`waiting` for an id that only waits: cancel it instead; `unknown`); `HUB_LEASE_LOST` 409 (`changed-hands`, `being-taken`) when the lock changed hands between the read and the rename: nothing was written and the new owner is untouched.

**`POST /reservations/{run_key}/force-release`** ends a deploy run's Reservation by force (Story 7.7). `{run_key}` is the run's key, `owner--repo--run`; it is looked for on the reservable locks of the host that acts: `adb` on big-chungus and `mac-ios` on the Mac. The Hub API acts on its own host, and forwards the call to the Mac when `name` is `mac-ios` (Story 11.9, the 2026-11-28 behaviour note); the Host Agent acts only on its own host's locks, so a lock of another host is `HUB_WRONG_HOST` there. There is no holder check and no confirmation step: the caller says who and why, and both are recorded. The body is a JSON object with only these keys:

- `why` (required): a non-empty string, recorded on the event and answered back.
- `name`: `adb` or `mac-ios`, to touch one lock only; absent tries every reservable lock of this host (a run key can hold one on each host), and `released` lists each one ended.
- `actor`, `holder`: as for an extend (`actor` as given, else `{holder, via: 'api'}`; one of the two is required).

The Reservation's directory is renamed to `.released-<key>-<ms>` and removed by the one writer (`releaseReservation` with an `actor`, `tools/ci/lib/lock.mjs`: the rename decides) and one `force-release` event is written with `hold_kind: reservation`, `run_key`, `held_ms`, the run as its `claimant`, `actor` and `why` (`reason` is `null`). Two force-releases at once, or one racing the run's own release or the ceiling's prune, end the Reservation once with one event; the loser is the 404. A Reservation past its ceiling that nothing pruned yet is still a directory and is force-released like a live one. A deploy job never calls this: `announce` and the ssh `reservation release` verb write a plain `release`.

Refusals, in the order they are checked: `HUB_USAGE` 400 for the body (`bad-body`, `no-why`, `bad-why`, `bad-actor`, `no-holder`, `bad-name`), before anything is read; `HUB_USAGE` 400 `bad-run-key` for a key that is not `owner--repo--run`, and `bad-name` for a `name` that is not `adb` or `mac-ios`; `HUB_RESERVATION_NOT_FOUND` 404 (`unknown`) when no Reservation of that run key exists on this host (already released, never reserved, or its record is unreadable), with no event written. When the Hub API forwards a `name` of another host's lock (Story 11.9), every refusal after the body check (`bad-run-key`, `bad-name` for a non-reservable name, `HUB_RESERVATION_NOT_FOUND`) is the far host's answer, relayed as it came, and a host that does not answer is `HUB_DEVICE_AWAY` 503 (exit 75) before any of them.

**`POST /requests/{id}/cancel`** takes a waiting request out of the line (Story 7.5). `{id}` is the request's id (the Lease id of a waiter, the Lease id an emulator request was made with); there is no holder check (no authentication, so the id is the handle, as on the CLI). The body is a JSON object with only these keys:

- `resource` (required): a non-empty string naming the Resource the request waits on: a device word (`s24`, a registered phone's name, `phone`, `emulator`) or a Resource id. The service never searches the fleet by request id.
- `pool`: a non-empty string, the Pool of a Pool request (`phone`, `match:<query>`). A request made on a Pool is found only with its `pool`, and a request on one lock only without one: a Pool request cancelled without its `pool` (or with another) is `HUB_REQUEST_NOT_FOUND`. The emulator request is a Pool request whose one queue is the gate's: `emulator` is its Pool, and giving it is accepted.
- `host`: a non-empty string, a host key. It must be this host's key (`HUB_WRONG_HOST` 409 otherwise); a service whose own key is unreadable answers `HUB_HOST_UNKNOWN` 503. A cancel never reaches another host.
- `why`: a non-empty string, recorded on the ending event.
- `actor`, `holder`: as for an extend (`actor` as given, else `{holder, via: 'api'}`; one of the two is required).

The request is taken out of its queue (out of every member's queue for a Pool request) by the one writer of the queue (`cancelRequest`, `tools/ci/lib/lock.mjs`), which first leaves a note naming the actor and `why` for the waiter. A request on one lock ends with one lock-level `cancel` event (`reason: cancelled`, with `actor` and `why`); a Pool request ends with its one Pool-level `cancel` event (`lock: null`, `reason: cancelled`, with `actor` and `why`, written by the request's own wait), and no lock-level one. An emulator request ends as a release of one does: its gate wait with the gate's lock-level `cancel` and the Pool request around it with its Pool-level `cancel`, both with the canceller's `actor` and `why`. The waiter's own wait fails `HUB_LEASE_CANCELLED` (`reason: cancelled`) saying `cancelled by <holder>`.

Refusals, in the order they are checked: `HUB_USAGE` 400 for the body (`bad-body`, `no-resource`, `bad-resource`, `bad-pool`, `bad-host`, `bad-why`, `bad-actor`, `no-holder`), before anything is read; `HUB_DEVICE_JOB_ID` 400 for a `job:` id or the ticket of a deploy job (deploy jobs are cancelled through GitHub: `gh run cancel`); `HUB_WRONG_HOST` 409; `HUB_HOST_UNKNOWN` 503; `HUB_REQUEST_NOT_FOUND` 404 with `reason: unknown` for a Resource this host does not know, an id nothing waits under (also a request that was granted or withdrew as the cancel ran), a Pool request named without its Pool; `HUB_CANCEL_RESERVATION` 409 for a Reservation key (force-release it); `HUB_REQUEST_NOT_FOUND` 404 with `reason: held` for a request that already holds its lock (release it: `POST /leases/{id}/release`).

For every write route the actor is `actor` as given, else `{holder, via: 'api'}`, else `no-holder`; the body is checked before the name's shape, which is checked before anything is read from the Registry.

**`POST /agent/push`** (Story 9.5) is a spoke host's one message to this service. The body is a JSON object with exactly these keys, none optional:

- `format`: `1`.
- `host`: the pushing host's key (`linux` or `mac`), never this service's own: a host does not push to itself.
- `host_id`: the machine id of that host (`events.mjs` `hostId()`), or `null`.
- `boot`: 12 lowercase hex characters, minted once per agent start.
- `seq`: a whole number of 1 or more, rising by one per push attempt within a `boot` (a failed attempt uses its number).
- `sent_at`: an ISO time on the agent's clock. It is recorded by nobody: the service times everything it derives on its own clock.
- `status`: the host's own view (`HostView`, under Host Agent), or `null` when the agent could not build it (or when a catch-up push carries none, Story 10.1).
- `readings`: `null` (the agent could not read, or a catch-up push carries none), or a list of `{resource, state, checked_at, age_ms_at_receipt, received_at, source, since}` (`since` absent from an older agent's, ISO text or `null`): a Resource id and its reading in the served form (the `ResourceList` `reachability` fields), one for each lane of that host.
- `events`: `null`, or one month of the host's Event Log for the replica (Story 10.1, AD-49): `{month, from_offset, lines}` with `month` `YYYY-MM`, `from_offset` a whole number of bytes 0 or more, and `lines` a non-empty list of complete source lines, each a non-empty string whose only newline is its last byte (their total at most 1 MiB). A push never spans two months and a month is never closed. The Hub API appends the lines byte-for-byte to `replicas/<host>/<month>.jsonl` only when `from_offset` equals the file's settled size (a torn tail, a file whose last byte is not a newline, is truncated to its last complete line before the compare); otherwise it answers 409 `HUB_REPLICA_GAP` with `size` and appends nothing. The agent sends `events` only when it knows the replica sizes (from a 2xx answer's `replica` or from `/agent/sync`), so a new agent never sends events to an old Hub API and an old agent's `null` stays valid.

Applied once per `(boot, seq)`: a repeat answers 200 `{applied: false}` and changes nothing (a repeated delivery appends nothing). A new `boot` is applied whatever its `seq`. An applied push with a non-null `status` replaces that host's view in `GET /status` `hosts.{host}` and its receipt time becomes this service's clock; a `null` `status` keeps the last view and its receipt time. Each reading of a Resource the Registry places on `host` is stored as a `receive`d reading (an `unknown` one drops the stored reading); a reading of any other Resource is ignored. Then the change feed is poked, so a `status` frame follows on `GET /stream` within the 250 ms debounce. The service never calls the agent to refresh a view. A push whose `events` gap-fails changes nothing: no view, no readings, no recorded `seq` and no append; it is still contact (Story 9.6). Every 2xx answer, a duplicate's included, reports the replica's settled sizes under `replica`.

Refusals: `HUB_USAGE` 400 for the body, with one of these reasons, checked in this order and before anything is stored: `bad-body` (not an object, a key outside the list or a missing one), `bad-format`, `bad-host` (not a host key, or this service's own), `bad-host-id`, `bad-boot`, `bad-seq`, `bad-sent-at`, `bad-status`, `bad-readings`, `bad-events`; `HUB_HOST_UNKNOWN` 503 when this service does not know its own host key.

**`POST /agent/sync`** (Story 10.1) is the Host Agent's route, not the Hub API's: it hands the agent the replica sizes to push from (the Hub API's `GET /history` calls it when a range the replica lacks is requested, Story 10.2). The body is a JSON object with only this key:

- `replica` (required): an object keyed by month (`YYYY-MM`), every value a whole number of bytes 0 or more — the settled sizes of the Hub API's replica of this host.

The agent adopts the sizes, pushes (draining the oldest differing month first, one month per push) and answers `AgentSync`.

Refusals: `HUB_USAGE` 400 with `bad-body` (not an object, a key outside the list or a missing `replica`) or `bad-replica` (not an object, a key that is not a month, or a value that is not a whole number 0 or more), before anything happens.

## Error codes

| Code | Status | Exit | Meaning |
|------|--------|------|---------|
| `HUB_NO_ROUTE` | 404, 405 | 2 | No such path (`reason: no-route`), or the path exists and the method is not allowed (`reason: method`, with an `Allow` header). |
| `HUB_RESOURCE_NOT_FOUND` | 404 | 2 | No Resource has this id (`reason: unknown`), or on a read it is retired and idle (`reason: retired`). The write routes (`/registry/resources/{id}` and `/retire`) answer only `unknown`. |
| `HUB_RESOURCE_RETIRED` | 409 | 2 | An edit of a Resource that is retired (`reason: retired`) or no longer in `devices.json` (`reason: seed-missing`). Also what `POST /leases` refuses a take of one with, with the same reasons, and what the Host Agent answers a forwarded take whose carried `retired_at` is set (`reason: retired`). |
| `HUB_REGISTRY_SEEDED` | 409 | 2 | A retire (`reason: retire`), an edit of `id`, `lock`, `kind`, `host` or `identity` (`reason` is that key) or a different name (`reason: name`) of a seeded Resource: a hub release changes those. |
| `HUB_USAGE` | 400, 413 | 2 | The request body is not valid JSON (`bad-json`) or is over 1 MiB (`too-large`), or a write body is wrong (`bad-body`, `bad-kind`, `kind-conflict`, `bad-host`, `bad-identity`, `no-model`, `bad-capabilities`, `bad-if-rev`, `no-if-rev`, `bad-why`, `bad-actor`, `no-holder`, `no-change`), or an edit names a key a runtime Resource keeps for good (`immutable`). An extend body is wrong with `bad-body`, `bad-for`, `bad-actor`, `bad-override`, `bad-resource` or `no-holder`, a release body with `bad-body`, `bad-actor`, `bad-resource` or `no-holder`, a cancel body with `bad-body`, `no-resource`, `bad-resource`, `bad-pool`, `bad-host`, `bad-why`, `bad-actor` or `no-holder`, a force-release body with `bad-body`, `no-why`, `bad-why`, `bad-actor`, `bad-resource` or `no-holder` (`reason: emulator` for an emulator lease id, which is the slot's to force-release, and `bad-slot` for `emulator-<n>` outside 1 to 8), a Reservation force-release body with `bad-body`, `no-why`, `bad-why`, `bad-actor`, `no-holder` or `bad-name`, and a run key that is not `owner--repo--run` with `bad-run-key`. `GET /history` refuses its query with `bad-query` (an unknown, repeated or empty key), `bad-range` (a bad `from` or `to`, or `from` after `to`), `bad-cursor` or `bad-limit`, before anything is read. `GET /utilisation` refuses its query with `bad-query` (an unknown, repeated, empty or missing key) or `bad-range` (a bad `from` or `to`, or `from` not before the effective `to`), before anything is read. `GET /capacity` refuses its query with `bad-query` (an unknown or repeated key, or an empty or over-long value), `bad-range` (a bad `from` or `to`, or `from` not before the effective `to`), `bad-window` (a window longer than the policy's `capacity.max_window_days` days) or `bad-target` (both `pool` and `resource`, or a name that is no Pool, or no Resource, of the Registry as of `to`), before anything is read. A lease body is wrong with `bad-body`, `bad-target`, `bad-for`, `bad-wait`, `bad-claimant-kind`, `bad-reachable`, `bad-id`, `no-id`, `bad-actor`, `no-holder` or `bad-why`; a request that is not a valid forward has `bad-forward` (the `X-Hub-Forwarded` header is not `cli`, `api` or `host-agent`) or `bad-resource` (a carried `resource` that is not `{id, lock, host, rev, retired_at}`, or an object `resource` with no header), and a forwarded record the Host Agent's seed does not have, sent with `rev: 0`, has `unseeded`; a lease request the library refuses (an unknown word, a bad `profile` clause, a taken `id`, a `for_ms` over a cap) has `reason: hub_usage` and a `detail` that says why. |
| `HUB_LOCK_TIMEOUT` | 409 | 76 | `POST /leases`: the lock is held or someone waits (`reason: busy`), or a wait ran out of time; `POST /leases/emulator-<n>/force-release` while another teardown holds the `emulator-reaper` lock for 2 min (nothing was written). `detail` keeps the library's wording, `host lock <name> is held …` (for a Pool, once per held member; a full emulator Pool says `the emulator pool is full …`); a try writes no event, a wait ends with its `timeout` event. |
| `HUB_DEVICE_AWAY` | 503 | 75 | `POST /leases` with a `match` whose every member the service's cache knows is away: `absent`, `offline` or `unauthorized` (`reason: away`); or a single-Resource take with `require_reachable: true` whose device does not read `reachable` (`reason` is the reading: `offline`, `absent`, `unauthorized` or `unknown`). |
| `HUB_NO_MATCH` | 404 | 2 | `POST /leases` with a `match` nothing can serve, or an emulator profile that is unknown or whose image is not installed (`reason: no-match`); `detail` says what excluded each Resource, or names the image. |
| `HUB_EMULATOR_FAILED` | 503 | 1 | `POST /leases` for an emulator that did not boot (the message says why; everything it made is torn down), `POST /leases/{id}/release` of one whose processes would not stop, or `POST /leases/emulator-<n>/force-release` of a slot whose emulator would not die (the force stands; `reason: emulator-failed`). |
| `HUB_POOL_CROSS_HOST` | 409 | 2 | `POST /leases` with a `match` whose members are on more than one host. |
| `HUB_LEASE_NOT_FOUND` | 404 | 2 | `GET /leases/{id}`, an extend and a force-release (the release answers `none`): no Lease holds this id. `reason: waiting` when a waiter has it (it holds nothing yet), `reason: unknown` otherwise. |
| `HUB_LEASE_EXTEND_REFUSED` | 409 | 76 | `POST /leases/{id}/extend`: the extension is refused and nothing was written. `reason` is `waiters`, `expired`, `cap` or `too-long`. |
| `HUB_LEASE_CANCELLED` | 409 | 1 | `POST /leases`: a wait ended without a Hold: its place was released while it waited, or it was taken out of the line by `POST /requests/{id}/cancel` (`reason: cancelled`; `detail` says `cancelled by <holder>` and the `why` given). |
| `HUB_LEASE_LOST` | 409 | 1 | `POST /leases/{id}/extend`, `/release` or `/force-release`: the lock changed hands between the read and the write (`reason` is `hub_lease_lost` on an extend, `being-taken` or `changed-hands` on a release or a force-release). Nothing of this request's was written. |
| `HUB_REQUEST_NOT_FOUND` | 404 | 2 | `POST /requests/{id}/cancel`: no waiting request has this id on the Resource (`reason: unknown`), or the request already holds its lock and is a Lease to release (`reason: held`). |
| `HUB_CANCEL_RESERVATION` | 409 | 2 | `POST /requests/{id}/cancel` with the key of a deploy run's Reservation (`reason: reservation`): a cancel never takes one; `detail` says to force-release it: `POST /reservations/{run_key}/force-release` (`hub-device force-release --reservation <key> --why ...`). |
| `HUB_WRONG_HOST` | 409 | 2 | `POST /requests/{id}/cancel` whose `host` is not this host's key (`reason: wrong-host`): a cancel never reaches another host. Also a forwarded request (the `X-Hub-Forwarded` header) that names a Resource on another host, on either front door (`reason: wrong-host`): a forward is never forwarded again. On the Host Agent, `POST /reservations/{run_key}/force-release` naming another host's lock. |
| `HUB_DEVICE_JOB_ID` | 400 | 2 | `POST /leases/{id}/extend`, `/release` or `POST /requests/{id}/cancel` with a `job:` id (or, for a cancel, the id of a deploy job's ticket): a deploy job's place in line is not a lease, and the hub never extends, releases or cancels it; `detail` names the run to cancel (`gh run cancel`). |
| `HUB_FORCE_RELEASE_JOB` | 409 | 2 | `POST /leases/{id}/force-release` of a deploy job's Hold (`reason: job`): a Job Hold is only ended by cancelling its run; `repo`, `run` and `job` name it and `detail` says `gh run cancel`. |
| `HUB_RESERVATION_NOT_FOUND` | 404 | 2 | `POST /reservations/{run_key}/force-release`: no Reservation of this run key exists on this host, the host that acted (the Mac's answer, relayed, for a forwarded `mac-ios`) (`reason: unknown`): already released or pruned, never reserved, or its record is unreadable. Nothing was written. |
| `HUB_REPLICA_GAP` | 409 | 1 | `POST /agent/push` with an `events` whose `from_offset` is not the replica file's settled size (`reason: gap`; member `size` is the size to push from): nothing was appended and nothing of the push was applied, but the push is still contact (Story 9.6). |
| `HUB_LEASE_SUPERSEDED` | 409 | 1 | `POST /leases`: a newer request with the same `id` and `holder` took over this wait (`reason: superseded`). The wait itself goes on. |
| `HUB_API_RESTARTING` | 503 | 1 | The service is stopping (`reason: restarting`; member `retry: requeue`). Every open wait gets it, and so does a lease request that arrives while it stops; every open `GET /stream` is ended, and a `GET /stream` that arrives while it stops gets it too. |
| `HUB_REGISTRY_NAME` | 400, 409 | 2 | A register's or edit's name is not a slug (`not-slug`) or is too long (`too-long`) with 400; reserved (`reserved`), already used (`taken`) or out of `-<n>` suffixes (`exhausted`) with 409. |
| `HUB_REGISTRY_DUPLICATE` | 409 | 2 | A live Resource already has the serial (`reason: serial`) or UDID (`reason: udid`); `holder` names it. |
| `HUB_REGISTRY_CONFLICT` | 409 | 1 | `if_rev` is not the Registry's revision; `rev` is the current one. |
| `HUB_HOST_UNKNOWN` | 503 | 1 | `GET /discovery`, `GET /status`, `GET /history`, `GET /utilisation` or `GET /capacity` on a host that does not know which host it is (`reason: host-unknown`): `~/.config/mobile-deploy-hub/host-key` is missing, empty, unknown or for another platform. `mise run hosts:install` writes it. |
| `HUB_REGISTRY_FORMAT` | 409 | 1 | `registry.json` exists and cannot be read, or is a format this service does not know. It is never written. |
| `HUB_API_ERROR` | 500 | 1 | A bug in the service. The detail is one line; the journal has the same line. |
| `HUB_API_ALREADY_RUNNING` | none | 1 | Start only: the port is taken. Never an HTTP answer. |
| `HUB_API_NODE` | none | 1 | Start only: Node is older than 24.15. |
| `HUB_API_NO_HEAVY` | none | 1 | Start only: `heavy` is not on `PATH`. |
| `HUB_API_DOWN` | none | 1 | Client side only (`tools/hub-client.mjs`), never an HTTP answer: `GET /health` was refused, silent for 2 s, not a 200 or not this service, or the request itself was refused, so nothing was sent. |
| `HUB_API_UNKNOWN` | none | 1 | Client side only, never an HTTP answer: a write was sent and the answer did not come (timeout, reset, or something that is not a problem document), so it may have applied. `hub-device registry list` shows. |
| `HUB_DEVICE_AWAY` | 503 when a front door forwards (Story 9.3), else none | 75 | A host that did not answer. Client side (`request()`, see Cross-host calls): the ssh leg to the other host failed (`reason: host-unreachable`, `api: false`). When the Hub API or the Host Agent forwards a Hold action (see Forwarding) and the host it lives on does not answer, the caller's own answer is this error as a 503 problem (`reason: host-unreachable`). From then on the Hub API holds that host unreachable and answers every Hold action on it with this same error at once, with no transport call (cached fast fail; see Forwarding). AWAY does not prove a write did not apply: an ssh leg that dies after the relay forwarded a write, or the bound kill, can leave it applied (read the state back before repeating a write). |

## Cross-host calls

`tools/hub-client.mjs` is the one way a host calls the other host's loopback service (AD-26). `request({host, method, path, body, waitMs, budgetMs}, seams)` returns a `fetch` `Response`; `host` is `linux` or `mac`. There is no second transport, no retry and no bare `curl`.

- **Same host.** `fetch` to this host's own front door on loopback: `http://127.0.0.1:<port>` where the port is `api.hub_api_port` for `linux` and `api.host_agent_port` for `mac`. The signal aborts at the call's bound, which is `waitMs + budgetMs + 30 s`. A failure is the `fetch` error, unchanged.
- **Peer.** One ssh call to the peer's alias (`devices.<key>.host`: `hub-mac` from big-chungus, `big-chungus` from the Mac), killed at the bound plus 10 s:

  `ssh -T -o BatchMode=yes -o ConnectTimeout=<api.peer_connect_timeout_s> -o ControlMaster=no -o ControlPath=none -o ServerAliveInterval=15 -o ServerAliveCountMax=2 <alias> <command>`

  `<command>` is single-quoted words joined by spaces (`'` is written `'\''`): `.local/share/mise/installs/node/24/bin/node .local/share/mobile-deploy-hub/current/tools/hub-client.mjs relay <METHOD> <path> [<door>]`. The optional last word is the forwarding door (`cli`, `api` or `host-agent`, Story 9.3); a plain call has none. Both fixed paths are under the login home, where ssh starts the command, and never go through a `PATH` lookup.

### The relay wire

`hub-client.mjs relay <method> <path> [<door>]` runs on the peer and calls that host's own front door (`http://127.0.0.1:<its port><path>`, the port of its own host key).

- **stdin.** Line 1 is the JSON body, or empty for none. After it every byte is a heartbeat: the client writes `\n` every `api.stream_keepalive_s` seconds. The relay aborts its loopback request on stdin EOF, or when 3 intervals pass with no byte; it then writes nothing and exits 1 (see the exit codes below). The far service sees a client disconnect, so a wait the client abandoned records `cancel` (`reason: aborted`) and is never a ghost waiter.
- **stdout.** Line 1 is a JSON head, then the raw body bytes to EOF: `{"format":1,"status":<n>,"headers":{...}}` (hop headers and `content-length` are not carried), or `{"format":1,"error":{"code":"<cause code>","message":"..."}}` when the peer-side fetch failed. The client rejects an error head as a `TypeError('fetch failed')` with `cause.code` set to that code, so a caller classifies it as it does a same-host failure (a failed fetch with no cause code carries `RELAY_FETCH_FAILED`). (A `HUB_` code other than `HUB_RELAY_USAGE` is the relay's own refusal and is `HUB_DEVICE_AWAY` instead; see below. A refusal whose cause has no `HUB_` code, such as a missing `policy.json`, is sent as `HUB_RELAY_ERROR`.) A 204, 205 or 304 has a `null` body.
- **The door.** An optional word after the path (`cli`, `api` or `host-agent`): the relay sets `X-Hub-Forwarded: <door>` on its loopback request, so the far front door sees a forward. Any other word is `HUB_RELAY_USAGE`.
- **Usage.** A method that is not GET, POST, PUT, PATCH or DELETE, a path that does not start with `/` or holds whitespace or control characters, a door that is not one of the three, or a body line that is not JSON (or a body on a GET) is an error head with code `HUB_RELAY_USAGE` and exit 2; no request is made. Run with no `relay` or other arguments, it prints the usage on stderr and exits 2.
- **Exit codes.** 0: an answer, or an error head from a failed peer-side fetch (the head carries the fetch's cause code). 1: the client vanished (nothing is written), or the relay cannot run (no host key: `HUB_HOST_UNKNOWN`, or no policy; an error head says why, unless the client is gone). 2: usage.
- **By hand.** stdin EOF is a vanished client, so `echo | node tools/hub-client.mjs relay GET /health` aborts before it answers. Hold stdin open instead: `(echo; sleep 60) | node tools/hub-client.mjs relay GET /health`.

### When the ssh leg fails

A failure to connect (ssh exit 255), an ssh that does not start, a stdout whose first line is not a valid head, an exit with no head, or the bound plus 10 s passing, or an error head whose code starts with `HUB_` other than `HUB_RELAY_USAGE` (the relay's own refusal: no host key, no policy; the message carries the relay's message and its code), is `HUB_DEVICE_AWAY`: exit 75, `reason: host-unreachable`, `api: false`. The message names the host, its alias and `connect timeout <n> s`, plus the last line ssh wrote on stderr when there was no answer. ssh is killed on the bound path, and the heartbeat is cleared on every path.

### Forwarding a Hold action

A Hold action on a Resource that lives on another host is forwarded to that host's front door (AD-25: no host writes another host's lock dir; AD-48). The Hub API, the Host Agent and `hub-device` all do it, with one module (`tools/device/forward.mjs`) over the one transport above, so no front door can send, refuse or report one differently. `hub-client.mjs` `request({..., forwarded, signal})` sends it and `forward({host, method, path, body, door, waitMs, budgetMs, signal})` classifies the answer.

A forward is the public route, plus:

- the header `X-Hub-Forwarded: <door>`, where `<door>` is the front door that sent it: `cli`, `api` or `host-agent`;
- the body key `resource: {id, lock, host, rev, retired_at}` when the request names one Resource (`rev` is the Registry revision the sender resolved it at, `0` when the sender had only its seed; `retired_at` is `null` or a string). A Pool word or a `match` names no single Resource and goes as it is, when every member lives on that one host (members on more than one host stay local and are refused, `HUB_POOL_CROSS_HOST`);
- an `actor`, set by the first front door that sees none (`{holder, via: cli|api|host-agent}`) and passed on unchanged. A body's own `actor` may carry any `via` the Event Log accepts, including `control-surface` (the Holocene page's), and is recorded as given;
- on a take, a client-minted `id`, so a retried forward takes no second Lease (Story 7.2: the same `id` and holder answer the existing Lease, with one `acquire` event);
- on a cancel, `host` (the target's key) and its `pool` when it has one.

The receiving rules are the same everywhere:

- **big-chungus** (the Hub API) takes the carried record down to its `id` and re-resolves that against `registry.json`, else the seed: it acts on what it finds, never on what it was told;
- **the Host Agent** acts on the carried record: its `lock` and `host`; a `host` that is not this host's is `HUB_WRONG_HOST`; `rev: 0` is accepted only for a Resource the agent's own seed has (`HUB_USAGE`, `reason: unseeded`); a take with `retired_at` set is `HUB_RESOURCE_RETIRED` 409;
- a forward that names a Resource on another host is `HUB_WRONG_HOST` 409 and is never forwarded again;
- the header with a value that is not a door is `HUB_USAGE` `bad-forward`, a malformed `resource` object is `bad-resource`, and an object `resource` without the header is `bad-resource` (a public request names a Resource by a string).

A public request is forwarded only when every Resource it names lives on one other host. `GET /leases/{id}` and a bare release, extend or force-release name nothing and run here. A host that does not know its key (`HUB_HOST_UNKNOWN`) forwards nothing on the Hub API and the CLI, which act in-process as before; the Host Agent stays strict (503). The far side's answer is relayed as it came: its success body, or its problem as the caller's own problem (code, status, exit, reason). A host that does not answer is `HUB_DEVICE_AWAY` (503, exit 75, `reason: host-unreachable`; it does not prove a write did not apply). An answer that is neither JSON nor a problem is `HUB_API_UNKNOWN` (502). The call is bound by the wait plus, for an emulator take, the boot budget, plus 30 s; there is no retry and no re-forward.

**An unreachable host (Story 9.6, AD-35).** The Hub API keeps one in-memory mark per spoke host key. A forward that fails at the ssh leg (`HUB_DEVICE_AWAY` with `api: false`: refused, timeout, ssh error) marks the host unreachable, with `since`, a one-word reason (`refused`, `timeout`, else `ssh-error`) and appends one `host-reachability` event `{host, from, to: unreachable, reason}` (`from` is `null` for a host never contacted); a failure while already marked appends nothing. An answer from the host, even the far side's own problem (the Mac's `HUB_DEVICE_AWAY` with `reason: offline` for the iPad, `api: true`) or an answer that is no problem, is contact and never marks. While marked, every Hold action on that host fails at once, before any transport call and with nothing written on either host, as `HUB_DEVICE_AWAY` (503, exit 75, `reason: host-unreachable`); its message names the host, since, reason, the time a new attempt is allowed and `connect timeout <api.peer_connect_timeout_s> s`. A new attempt is made only when a push from the host arrives, or when a request arrives at least 5 x `registry.reachability_max_age_s` (300 s) after the last failure, judged when the request arrives (no timer, no probe, and the Hub API never calls the agent to refresh); a retry that fails again moves the failure time and appends nothing. Contact (any push that passes its body check, applied or a duplicate, or a call that gets an answer) restores the host with one `host-reachability` event `{from: unreachable, to: reachable, reason: push | call}`. A mark change pokes the change feed, so a stream `status` frame follows. Marks are in memory only: a restart forgets them, and the next call is tried, bounded by the connect timeout. The CLI and the Host Agent keep their direct forwarding and keep no marks.

The Reservation force-release is forwarded by the Hub API alone, by its body's `name` (Story 11.9): the body goes as received plus the defaulted `actor`, with no carried `resource` (the far body check refuses any key but `why`, `holder`, `actor`, `name`; the far side resolves the lock by `name`); on the Host Agent it is gated by its `name` (`HUB_WRONG_HOST` for another host's lock), and the CLI's `force-release --reservation` acts on its own host. The CLI forwards `lease` (a device word, `emulator` or `--match`) and `release`, `extend`, `cancel` and `force-release` with `--resource <R>` (a release or extend with no lease id word takes the id from `$HUB_LEASE_ID` and, when `--resource` is not given, the Resource from `$HUB_DEVICE`, which `lease` exports beside it); `lease ipad|mac` (the iPad lane, Story 9.4) is forwarded to the Mac like any other lease, with `require_reachable: true` in the body for `ipad` unless `--no-connect` is given (`lease mac` needs only the host), and the CLI checks the lane's 60 min cap on `--for` before it sends anything (exit 2, nothing sent); `--pid` and `--env-serial` name this machine's own process or environment, and a forwarded `lease` takes no `--profile` or `--pool`, and no `--no-connect` except on a lane (a Lease body has no such keys), so each of these is `HUB_USAGE` (exit 2) on a forward (a `cancel`'s `--pool` is forwarded in its body), and `run` on a Resource of another host is `HUB_WRONG_HOST` (exit 2), because it needs a child process on this machine. A CLI on big-chungus reads its own Registry; any other host asks the Hub API for `GET /resources` first, and with it down resolves from the seed and forwards with `rev: 0`. The Host Agent refreshes its own view (`GET /resources`) once per public request that names something.

## Host Agent

The Host Agent is the front door of a spoke host (design v1.1, AD-25, AD-35, AD-41; Story 9.2): the Mac's own service, so the Mac's lock dir and clock answer for the Mac. It is the Hub API's generic start with its own route table (`tools/host-agent/routes.mjs`). Everything in Conventions, Request bodies and Error codes above applies to it unchanged.

Base URL: `http://127.0.0.1:8795`, loopback only, no path prefix. The port is `api.host_agent_port` in `tools/ci/policy.json`. It is keyed by the host key (`~/.config/mobile-deploy-hub/host-key`), never by a literal host name, so the same agent fronts any spoke host.

| Method | Path | Shape | Added | Calls |
|--------|------|-------|-------|-------|
| GET | `/health` | AgentHealth | 9.2 | `receipt.hubRef` |
| GET | `/status` | HostView | 9.2 | `claims.statusView` |
| POST | `/agent/sync` | AgentSync | 10.1 | `events.readEventsFrom` |
| POST | `/leases` | Lease | 9.2 | `claims.serviceLease` |
| GET | `/leases/{id}` | Lease | 9.2 | `claims.findLease` |
| POST | `/leases/{id}/extend` | Lease | 9.2 | `claims.serviceExtend` |
| POST | `/leases/{id}/release` | Release | 9.2 | `claims.serviceRelease` |
| POST | `/leases/{id}/force-release` | ForceRelease | 9.2 | `claims.serviceForceRelease` |
| POST | `/requests/{id}/cancel` | Cancel | 9.2 | `claims.cancel` |
| POST | `/reservations/{run_key}/force-release` | ReservationForceRelease | 9.2 | `claims.forceReleaseReservation` |

`Calls` reads as under Routes. The seven Hold routes take the same bodies and answer the same shapes as the Hub API's (`Lease`, `Release`, `ForceRelease`, `Cancel`, `ReservationForceRelease` above). Every other route, `/registry/*`, `/resources`, `/pools`, `/discovery` and `/stream` included, is 404 `HUB_NO_ROUTE`: only the Hub API on big-chungus reads or writes the Registry.

**Forwarding, not a gate (Story 9.3).** A Hold route acts here only on this host's own Resources, and forwards the rest. After the route's own body check (a bad body is still `HUB_USAGE` 400), the Resource the request names is found in what the agent knows (the Hub API's last `GET /resources` answer, refreshed once per public request that names something, else the in-memory seed of `devices.json`; the seed's words, `ipad` and `mac`, and its Pools, `phone` and `emulator`, always resolve): by id, name or lock, then by word, a Pool word standing for its members, a `match` by the matcher over those Resources (a `profile=` clause names the emulator Pool). `POST /leases` names its `resource` or `match`, `POST /requests/{id}/cancel` its `resource` and `pool`, `POST /leases/{id}/extend`, `/release` and `/force-release` their optional `resource` (a force-release of an `emulator-<n>` id names the emulator Pool), and `POST /reservations/{run_key}/force-release` its `name`. What lives on one other host is forwarded there as the door `host-agent`; what lives here runs here, on the carried or the known record; a forward (the `X-Hub-Forwarded` header) is acted on as described under Forwarding, and one that names another host's Resource is `HUB_WRONG_HOST` 409 (`reason: wrong-host`, exit 2), naming the Resource, its host and this host, and nothing is written. A Reservation's force-release is never forwarded by the agent: another host's lock is `HUB_WRONG_HOST` (the Hub API forwards it by `name`, Story 11.9). A name the agent does not know passes to the handler, which refuses it as it always does. The agent never reads `registry.json`.

**Pushes (Story 9.5, AD-49).** The agent tells the Hub API about its host with `POST /agent/push` (`AgentPushAck`; the body is under Request bodies), through `hub-client` (`request({host: 'linux', ...})`): its `status` is `GET /status` rendered at that instant on the Mac's clock, and `readings` is the iPad read once through `devicectl` for each lane of its host. It pushes at its own start, when its lock dir or event dir is written (a watch over the lock dir, `emulators/`, every `.lock`, `.queue` and `.reservations` directory and the event dir; a burst of writes is one push, at most 250 ms after the first), and when a Reachability reading changes: an iPad read on a request (`GET /status` or a lane take that needs the device) that differs from what the last push carried. Nothing else pushes: there is no timer, interval or poll, so a quiet Mac sends nothing, and the Hub API marks its view `stale` from the push's age. A push that fails (the transport throws, or the answer is not 2xx) is one stderr line, `HUB_AGENT_PUSH_FAILED <message>`, and is never retried on a timer: it stays owed, and the next change notification or the next request to the agent pushes again, with the next `seq`. Two pushes never run at once. The agent has no route to receive a push: `/agent/push` is the Hub API's.

**Replication (Story 10.1).** The push's `events` replicates this host's Event Log to the Hub API's `replicas/<host>/<YYYY-MM>.jsonl`, byte-for-byte. The agent keeps no cursor of its own: every 2xx push answer's `replica` reports the sizes it acknowledges, and the agent resumes from them, including at its start. On each trigger the first push carries `status` and `readings` (read once); catch-up rounds carry `null` for both once a push of the trigger has been answered 2xx, and each carries the oldest source month whose complete-line end differs from its acknowledged size — one month per push, at most 256 KiB, until nothing differs. A month whose acknowledged size is past its source end or not at a line start is skipped (one `HUB_AGENT_REPLICA_SKIPPED <month> <code>` line, retried when its acknowledged size changes); a month is never closed. A 409 `HUB_REPLICA_GAP` adopts the answered `size` for the pushed month and the trigger goes on. Pushes stay serialized: no overlap, no timer. `POST /agent/sync` hands the agent the sizes and makes it push (see its body under Request bodies).

### AgentHealth

`GET /health`: the Hub API's `Health` without `registry` (the agent has no Registry file).

- `ok` always `true`
- `service` always `mobile-deploy-hub-host-agent`
- `contract` the contract version of this document
- `hub_version` the hub release the agent runs from (`v1.2.60`), or `unknown`
- `ports.hub_api` the Hub API's port
- `ports.host_agent` the Host Agent's port

### HostView

`GET /status`: this host's own view, with no envelope: exactly the `hosts.{host}.` value of the Hub API's `Status`, built by this agent from its own lock dir and clock (`statusView(<its host key>, {audience: 'service', qa_ids})`; `qa_ids` are the `dedicated_qa` Resources it knows). Every field below is that of `Status`'s `hosts.{host}.` field of the same name, unprefixed. The iPad (`ios-lane`) is read through `devicectl list devices` only while a row names it, and a devicectl that cannot answer reads `unknown`. An unknown host key is 503 `HUB_HOST_UNKNOWN`.

- `phones[].device` the word a Claimant says for the phone
- `phones[].lock` the lock a Hold takes
- `phones[].deploy` `true` for the phone deploys install to
- `phones[].name` the phone's display name
- `phones[].model` the phone's model, or `null`
- `phones[].serial` the phone's serial, or `null` (always `null` for a `dedicated_qa` phone)
- `phones[].held` `free`, `lease` or `lock` (a Job Hold)
- `phones[].holder` the Lease's holder, or `null`
- `phones[].lease_id` the Lease's id, or `null`
- `phones[].why` the Lease's `why`, or `null`
- `phones[].expires_at` the Lease's expiry (ISO), or `null`
- `phones[].adb_id` the adb id recorded on the Lease, or `null`
- `phones[].repo` the repo of a Job Hold, or `null`
- `phones[].run` the run of a Job Hold, or `null`
- `phones[].presence` what adb says: `reachable`, `unauthorized`, `offline` or `absent`
- `phones[].usb.attached` the phone's USB evidence (MOBI-53): `true` when the phone's serial is among the host's USB devices (sysfs), whatever any adb server says, `false` when it is not, `null` when the host cannot read its USB devices (a Mac) or the phone has no serial
- `phones[].usb.holders` for an attached phone: every running adb server that holds its USB interface (lists its serial as an id, not `detached`; the hub's own server included), each `{port, pid}` (`.usb.holders[].port`, `.usb.holders[].pid`; read over the read-only wire, never started); empty otherwise
- `phones[].usb.unread` the ports of the running adb servers that could not be read for `holders` (a service reads only the servers its gather observed)
- `phones[].resource` the Resource id
- `phones[].deploy_target` `true` for a Resource deploys install to
- `phones[].reachability.state` `reachable`, `unauthorized`, `offline`, `absent` or `unknown`
- `phones[].reachability.checked_at` an ISO time, when the host read it, or `null`
- `phones[].reachability.age_ms` the reading's age in ms as of this document, or `null`
- `phones[].reachability.stale` `true` when the reading is older than `registry.reachability_max_age_s` or there is none: a reader never shows a stale reading as current
- `locks[].lock` the lock
- `locks[].device` the word for the phone it stands for, or `null`
- `locks[].kind` `lease` or `lock` (a Job Hold)
- `locks[].stale` `true` for a Hold the next taker reclaims (a Lease past its `expires_at`, a dead job)
- `locks[].lease_id` the Lease's id, or `null` for a Job Hold
- `locks[].holder` the Claimant of a Lease, or `null`
- `locks[].why` what the Lease is for, or `null`
- `locks[].repo` the repo of a Job Hold, or `null`
- `locks[].run` the run of a Job Hold, or `null`
- `locks[].pid` a Job Hold's process, or `null`
- `locks[].holder_pid` the process a Lease is tied to, or `null` (an API Lease has none)
- `locks[].started_at` an ISO time, when the Hold was taken, or `null`
- `locks[].expires_at` the Lease's expiry (ISO), or `null` for a Job Hold
- `locks[].phone.*` the phone a Lease holds (`serial`, `adb_id`, ...), or `null`
- `locks[].emulator.*` the emulator a Lease holds, or `null`
- `locks[].resource` the Resource id, or `null` for a lock that is no Resource
- `locks[].deploy_target` `true` for a Resource deploys install to, or `null` with no Resource
- `locks[].reachability.*` the Resource's Reachability as for a phone, or `null`
- `locks[].expected_end` an ISO time: when the Hold is expected to end, from the one ETA (`tools/ci/lib/eta.mjs`), never later than the Lease's `expires_at`; `null` for a stale Hold, when the upper bound is unknown or when the ETA cannot be computed
- `waiters[].lock` the lock the waiter queues on
- `waiters[].device` the word for the phone, or `null`
- `waiters[].position` its place in that queue (1 is next; a Reservation is not counted)
- `waiters[].lease_id` the request id, or `null`
- `waiters[].holder` who waits, or `null`
- `waiters[].why` what for, or `null`
- `waiters[].since` an ISO time, when it took its place
- `waiters[].stale` `true` for a ticket nobody serves any more
- `waiters[].kind` `lease`, `job` or `hub-job`
- `waiters[].repo` a deploy job's repo, or `null`
- `waiters[].run` a deploy job's run, or `null`
- `waiters[].job` a deploy job's job name, or `null`
- `waiters[].eta.*` the live ETA `{lo_ms, hi_ms, low_data}`, or `null`
- `waiters[].claimant_kind` `agent` or `person` from a Lease's ticket, `null` for a job or a hub-job or for a ticket written before v1.2.56; readers build the Claimant per the 2026-11-28 additive note (`claimantOf` in `tools/registry/signals.mjs` is the hub's own implementation of it)
- `waiters[].request` a Pool request's id; only on the row of a Pool request, which is listed once
- `waiters[].pool` the Pool the request waits on; only on the row of a Pool request
- `waiters[].positions.*` the request's place in each member's queue, by lock; only on the row of a Pool request
- `waiters[].resource` the Resource id, or `null`
- `waiters[].deploy_target` `true` for a Resource deploys install to, or `null`
- `waiters[].reachability.*` the Resource's Reachability, or `null`
- `reservations[].lock` the lock the Reservation holds a place on
- `reservations[].device` the word for the phone, or `null`
- `reservations[].run_key` the run key (`owner--repo--run`)
- `reservations[].repo` the run's repo, or `null`
- `reservations[].run` the run's id, or `null`
- `reservations[].place` its place in the queue
- `reservations[].blocking` `true` while it holds the lock back from the waiters behind it
- `reservations[].grace.*` where its grace period stands (`state`, `ends_at`, ...)
- `reservations[].reserved_at` an ISO time
- `reservations[].expires_at` an ISO time, its ceiling
- `reservations[].stale` `true` once past its ceiling
- `reservations[].resource` the Resource id, or `null`
- `reservations[].deploy_target` `true` for a Resource deploys install to, or `null`
- `reservations[].reachability.*` the Resource's Reachability, or `null`
- `inventory.adb_servers.*` the adb servers running on the host
- `inventory.emulators.*` the emulator processes running on the host
- `inventory.xvfb.*` the Xvfb displays running on the host
- `emulators[].lease_id` the emulator Lease's id
- `emulators[].slot` the slot lock (`emulator-<n>`)
- `emulators[].profile` `default` or `playstore`
- `emulators[].serial` the adb serial (`emulator-<console port>`)
- `emulators[].console_port` the console port
- `emulators[].adb_server_port` the emulator's own adb server port
- `emulators[].avd` the AVD's name, or `null`
- `emulators[].created_at` an ISO time
- `emulators[].pids.*` the recorded processes (`role`, `pid`, `alive`, ...)
- `emulators[].resource` always `emulator`
- `emulators[].deploy_target` always `false`
- `emulators[].reachability.*` the Pool's Reachability (`unknown`: it has no transport yet)

### AgentSync

`POST /agent/sync` (Story 10.1): the replica sizes were handed over and the agent pushed from them (the Hub API's `GET /history` calls it when a range the replica lacks is requested, Story 10.2). The body is under "Request bodies". The answer is 200:

- `pushed` `true` when the push it made was answered 2xx and drained what differed, `false` when it failed (it stays owed, as any failed push)
- `synced` `true` when the drain left every source month replicated (its complete-line end equals its acknowledged size); `false` when the push failed, the Hub API answered no valid replica sizes, or a month was skipped (a bad size in the body is the 400, never a 200)
- `replica.*` the replica sizes the agent holds after the push, keyed by month; `{}` when it holds none

## The Holocene module

The Holocene module `mobile-deploy-hub` reads `MOBILE_DEPLOY_HUB_API_URL`, defaulting to `http://127.0.0.1:8794`. It mirrors `GET /health`, `GET /status`, `GET /stream`, `GET /discovery`, `GET /resources`, `GET /pools`, `GET /capacity`, `GET /utilisation`, `GET /history` and `GET /leases/{id}`.

The page reads `capacity` and `utilisation` only when its panel opens, its window (1, 7, 14 or 30 days) changes or the operator refreshes, never on a stream frame, and renders the hub's figures as served (AD-54, AD-61).

The module requires numeric `contract` 1 on both `/health` and `/status`; either read at another contract answers 502 `MDH_CONTRACT` for that read, and every write is refused. A 404 `HUB_NO_ROUTE` with reason `no-route` means the hub predates that route, while a 405 with reason `method` does not. In resource reachability, an absent `since` means the hub predates the field; a present `since: null` is a known field with no time.

The contract is additive only: the module's allowlist projections ignore fields they do not know. `Status` and `StreamFrame` pass verbatim so the page can parse snapshots and stream frames alike. An old or unreachable `stale.mac` describes the Mac's view, never a down hub.

The module forwards `POST /leases`, `POST /leases/{id}/extend`, `POST /leases/{id}/release`, `POST /leases/{id}/force-release`, `POST /reservations/{run_key}/force-release`, `POST /requests/{id}/cancel`, `POST /registry/resources`, `POST /registry/resources/{id}` and `POST /registry/resources/{id}/retire`. Every forwarded body carries `actor` `{holder, via: "control-surface"}`, with `holder` the signed-in person. No Hold body carries `host`; the hub routes the Hold. Reservation cancel names its lock by `name`. The module forwards `why` as given, so the hub's own refusal of an empty reason reaches the page. Hub problems pass through unchanged, including their extensions.

An edit forwards `name`, `capabilities` and `identity`, so the hub's refusal of an identity edit reaches the page; `id`, `lock`, `kind` and `host` are dropped.

Each module call class has its own bound, and the browser closing never aborts a forwarded write. A write that times out after it was sent answers 504 `MDH_UNKNOWN`, meaning it may have applied (the `HUB_API_UNKNOWN` meaning); a page client must resolve it from the board and never repeat it. The page mints a fresh `l-` or `e-` id before each submit and the module forwards it unchanged, so a repeat of the same id and holder can never take a second Lease. The page never places a queued wait: its Lease body carries no `wait_ms`, and the module drops one if sent, so no Hold depends on a browser tab (AD-37).

The actor's `holder` is the `X-Forwarded-User` header set by the edge's google-auth, recorded verbatim. A write without a usable header is refused 403 `MDH_NO_IDENTITY` and never forwarded; reads stay open. Which Leases the page offers to release rather than force-release is the module's `ownHolders` config, never a hub rule; the hub has no holder check. The module answers the signed-in holder and the holders `ownHolders` maps to it at its own identity read, `/api/modules/mobile-deploy-hub/identity`, as `{holder, own}` (`holder` null and `own` empty without an identity), never calling the hub. A holder is never mapped to an agent, pane or project.
