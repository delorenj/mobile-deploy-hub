# Review: reality verification of the v1c spine, second pass

Date: 2026-11-28 (all web and live checks run on this date, between about 21:30 and 22:00 UTC). Lens: was each committed decision
web-researched or reality-checked, or only asserted. Target: `ARCHITECTURE-SPINE.md` as of commit 78dc4e1. The scope is what is new or
changed since `review-reality.md`. I did not re-verify anything that review verified unless the spine changed it.

Read-only on everything except this file. My scripts lived outside every repo (`/tmp/rr2-scripts/`). The undici tarball was unpacked
into its own directory (`/tmp/rr2-undici-pkg/`) and passed to the scripts as an argument.

## Verdict

**Fail: four high findings.**

- Most new stack facts check out: undici 8.14.0, Node 26 bundling undici 8.12.2, the Node 26 LTS dates, the Traefik EOL, 15.0.8 being
  the last 15.0.x, Cloudflare's 125 s timeout, the Candybar layout, Prometheus `rule_files` and `/api/v1/rules`, the textfile dir, the
  Mac holder string, and the 360 s, 30 s and 2 min figures.
- Four amended rules break on contact with the code or the live system:
  - the Reservation forward (AD-64);
  - away versus `stale.<host>` (AD-59);
  - the shared relay's 45 s `bodyTimeout` against Candybar's 60 s keepalive (AD-63);
  - what the browser actually receives when Next cuts a write at 30 s (AD-65).
- Five medium findings are real build friction or stale facts:
  - the undici TypeScript seam breaks the build;
  - the AD-65 test cannot see the dispatcher;
  - `createReadings` is phone-only;
  - the catch-up `delivery` tag is one-per-pass and written before install;
  - the edge has an unlisted Cloudflare Tunnel hop, the Next upgrade target is stale, and the ship check cannot authenticate.

None needs a redesign. Each fix below is a wording change.

## Verified as stated (no action)

| Claim (spine location) | How checked (2026-11-28) | Result |
| --- | --- | --- |
| undici 8.14.0 is latest, engines `node >=22.19.0` (Stack, AD-65) | registry.npmjs.org/undici: `dist-tags.latest` 8.14.0, published 2026-11-27T21:36Z; 8.12.2 to 8.14.0 all `>=22.19.0` | True. 8.14.0 is one day old; nothing in the spine needs a feature newer than 8.12 |
| Node 26.13.0 bundles undici 8.12.2 | `~/.local/share/mise/installs/node/26.13.0/bin/node -p process.versions.undici` gives `8.12.2` (24.15.0 gives 7.24.4) | True |
| `Agent({headersTimeout, bodyTimeout})`, `fetch(url, {dispatcher})` | undici 8.14.0 `docs/docs/api/Client.md:45-58` (both default `300e3`; fast timers about 500 ms resolution), `Fetch.md:46,89-96` (`init.dispatcher`) | True |
| `undici.fetch` with an Agent honours both timeouts on Node 26 | my script on 26.13.0, undici 8.14.0: a silent server with `headersTimeout` 1500 gives `UND_ERR_HEADERS_TIMEOUT` at 2000 ms; a 1 s keepalive stream survives 4 s with `bodyTimeout` 2500; a stall gives `UND_ERR_BODY_TIMEOUT` ("terminated") at 2496 ms | True |
| Mixing an npm Agent with the bundled global `fetch` at runtime | same script: global `fetch` plus an undici 8.14 `Agent` gives `UND_ERR_HEADERS_TIMEOUT` at 1999 ms | Works at runtime. It does **not** typecheck (finding 5) |
| Node 26: LTS 2026-10-28, Maintenance 2027-10-20, EOL 2029-04-30 | `raw.githubusercontent.com/nodejs/Release/main/schedule.json` | True |
| Node 24 Maintenance LTS to 2028-04-30, latest 24.22.3 | same; nodejs.org/dist/index.json | True (24.22.3 is a security release, 2026-11-10) |
| Traefik v3.6.0 running; 3.6 EOL 2026-08-16; latest 3.8.0 | `docker exec traefik traefik version` gives 3.6.0 (go1.24.10); api.github.com traefik releases/latest gives v3.8.0 (2026-11-23); endoflife.date/api/v1/products/traefik gives 3.6 eolFrom 2026-08-16, last patch 3.6.25 | True (3.7 also went EOL 2026-11-23) |
| Next 15.0.8 is the last 15.0.x; 15.x EOL 2027-01-31 | npm `dist-tags["next-15-0-0"]` = 15.0.8 (2026-01-26); endoflife.date nextjs: 15 eol 2027-01-31, latest 15.5.29; 16.4.6 latest | True (but see finding 10 on what it fixes) |
| Next rewrite `proxyTimeout` default 30 s, applies to POSTs | installed `next@15.0.0/dist/server/lib/router-utils/proxy-request.js:33`, `router-server.js:279`; compiled http-proxy `v.setTimeout(r.proxyTimeout, () => v.abort())` (a socket idle timer, any method) | True (see finding 4 for what the browser gets) |
| `proxyTimeout` 30 s and `no-transform` survive the Deferred upgrade | unpkg `next@15.5.29` and `next@16.4.6`: `proxy-request.js:37` `proxyTimeout || 30000`; `compiled/compression/index.js` contains the `no-transform` check | True: AD-63's two Next facts hold on both upgrade targets |
| EventSource: non-200 fails for good; end of body reestablishes | html.spec.whatwg.org/multipage/server-sent-events.html ("if res's status is not 200 ... fail the connection"; "processEventSourceEndOfBody ... reestablish the connection") | True; the page owning reconnect is right |
| Page client facts: `SILENCE_MS` 45 s, backoff 1 s to 30 s, `?after`, closes the EventSource on `error` | `holocene/apps/web/app/candybar/schedule-stream.ts:21,35,52-58,64,77,107` | True |
| Cloudflare proxies `holocene.delo.sh`; Proxy Read Timeout 125 s | `dig +short holocene.delo.sh` gives 172.67.145.147, 104.21.73.142; NS aron/zeus.ns.cloudflare.com; `curl --resolve holocene.delo.sh:443:104.21.73.142` gives `server: cloudflare`, `cf-ray`; developers.cloudflare.com error-524 and connection-limits pages: "Proxy Read Timeout 125" | True |
| Cloudflare does not compress `text/event-stream` by default | developers.cloudflare.com/speed/optimization/content/compression: the default list has no `text/event-stream`; `no-transform` stops Cloudflare altering compression | True |
| Hub stream keepalive 15 s, re-armed after every write; `/stream` is 200 `text/event-stream`; contract 1 | `tools/hub-api/stream.mjs:13-14,30,61-64`; live `curl -N 127.0.0.1:8794/stream` gives 200, `retry: 3000`, `ready`, then `: keepalive`; `/health` gives `contract: 1`, `hub_version: v1.2.62` | True |
| `holocene-web` router has no compress or buffering | `docker inspect holocene-web` labels: middlewares `google-auth@file` only; `traefik.yml` websecure entrypoint has no middlewares | True |
| Candybar layout: `.candybars/<id>.candybar.toml` beside its desk dir, runner `exec`, `argv` with the `node/24` path, `timeout_s` | `.candybars/mobile-deploy-hub-ios-catchup.candybar.toml` (`[candybar.runner] kind = "exec"`, `argv = [".../mise/installs/node/24/bin/node", ...]`, `timeout_s = 1500`) and `.candybars/mobile-deploy-hub-ios-catchup/`; Candybar API `https://candybar.delo.sh/candybars` lists it registered and enabled | True. The other two hub jobs (`mobile-deploy-hub-catchup`, `-macwatch`) are `migrated` registrations with no repo manifest; the iPad catch-up is the right precedent |
| Prometheus loads only listed rule files; `/api/v1/rules` readback | `~/code/33GOD/monitoring/prometheus/prometheus.yml:5-11` (explicit list); the container mounts that dir at `/etc/prometheus` and runs `--web.enable-lifecycle`; `curl 127.0.0.1:9472/api/v1/rules` lists the six loaded files; Prometheus 3.5.0 | True |
| node-exporter textfile dir `~/.local/state/node-exporter-textfile` | `docker inspect node-exporter`: `--collector.textfile.directory=/textfile`, bind `~/.local/state/node-exporter-textfile -> /textfile`, user `nobody` | True |
| The Mac's CLI holder is `delorenj@mommymac.local` | `ssh -o ConnectTimeout=6 hub-mac`: `USER=delorenj`, Node `os.hostname()` gives `mommymac.local`, `HUB_DEVICE_HOLDER` unset; the CLI default is `${USER}@${hostname()}` (`tools/device/hub-device.mjs:243,362`). Locally: `delorenj@big-chungus` | True; the Mac answered |
| AD-58: `holdsOf(owner, blockers)` is the `HUB_LOCK_TIMEOUT` `.holds` and the receipt's `contention.blocked_by` | `lock.mjs:488-505` (`holdsOf`), `:1525-1529` (`timedOut` builds `holds` for the error; the `timeout` event gets only `blocked_by: describe(owner)`); `android.mjs:175` and `ios.mjs:237` set `contention.blocked_by = error.holds` | True, and buildable: `owner` and `blockers` are in scope at the event write |
| AD-58: `delivery-pending` is Android-only; iOS writes `ios-lane-contention` | `android.mjs:168`, `ios.mjs:234` | True |
| AD-59: a `from: null` reading after a start; `track-lost` writes `to: unknown` | `readings.mjs:47,55-58` (`logged` starts empty, so `from: logged.get(id) ?? null`), `:119-125`; the live own log for 2026-11 has 436 `reachability` events: 184 `unknown/track-lost`, 15 with `from: null` | True |
| AD-64: the Reservation force-release `NAMED` entry is `forward: false` today | `tools/device/forward.mjs:104` | True (but see finding 1) |
| AD-65: `HUB_EMULATOR_BOOT_TIMEOUT_MS` 360 s default, `CALL_MARGIN_MS` 30 s | `forward.mjs:223`, `claims.mjs:194`, `hub-client.mjs:41,181` | True |
| AD-65: Lease id formats `l-` and `e-` plus 12 hex | `lock.mjs:1189`, `claims.mjs:269-272` | True |
| AD-65: `GET /leases/{id}` never forwards | It names nothing (`forward.mjs:98`), and `hubHold` runs a request that names nothing locally (`routes.mjs:568-569`); contract `docs/hub-api-contract.md:718` | True (the `forward: true` flag on that entry is moot) |
| Conventions: emulator slot force-release waits up to 2 min on `emulator-reaper` | `emulator.mjs:349-356,393-404` (`reaperWaitMs = 120_000`) | True (but see finding 12) |
| AD-62/AD-68: `stale.mac.since` and `.unreachable` exist on `/status` | live `/status`: `stale: {mac: {since: "2026-11-28T21:45:07.905Z", unreachable: null}}` | True |
| Fastify published LTS table lags Node 26 (Deferred) | fastify.dev LTS page: `5.0.0 ... 20, 22`; the repo's main `docs/Reference/LTS.md:63` already says `20, 22, 24, 26` | True for the published page; it will clear itself |

## Findings

### 1. AD-64 "The hub half": the Reservation forward cannot be built "through forward.mjs like every other Hold route" (high)

**Evidence.**
- On the Hub API, `POST /reservations/{run_key}/force-release` is not wrapped in `hold()` (`tools/hub-api/routes.mjs:641`); every other Hold route
  is (`:635-640`). So the `NAMED` entry's `forward` flag has no effect on the Hub API. `hubHold` never reads it.
- The flag is read only by the Host Agent: `tools/host-agent/routes.mjs:168` gives `NAMED[key].forward ? forwarding(route) : gated(route)`.
- `forwardHold` adds `body.resource = carried(place.single, rev)` whenever one Resource is named (`forward.mjs:217`). `name: "mac-ios"`
  resolves by lock to the `ios-lane` record (`forward.mjs:107-113`).
- The Reservation body check is strict: `RESERVATION_FORCE_RELEASE_BODY_KEYS = ['why', 'holder', 'actor', 'name']` (`claims.mjs:1579-1586`).
- My script ran `namedRecords`, `placeOf` and `forwardHold` from the repo with a capturing transport. The forwarded body had keys
  `[why, actor, name, resource]`, and `checkReservationForceReleaseBody` on that body throws `HUB_USAGE bad-body` ("the body has no key
  resource").
- The Host Agent's `gated` wrapper (`host-agent/routes.mjs:127-138`) does not unwrap a carried record either.

So "its `NAMED` entry forwards by name", "the refusal set is unchanged" and the Structural Seed's single `forward.mjs` line give a forward
that the Mac refuses. A builder who flips `forward: true` also changes the Host Agent: a Mac-side call naming `adb` would start forwarding
to big-chungus. Two builders will put this fix in different places.

**Fix.** Replace the AD-64 "The hub half" bullet with:

> **The hub half.** The Hub API forwards `POST /reservations/{run_key}/force-release` when its `name` is a reservable lock of another
> host (`mac-ios`). `routes.mjs` wraps the route in `hold()`. `forwardHold` sends this route's body as `{why, actor, name}`, with no
> carried `resource`, because the route acts on a lock, not a Resource, and its body keys stay `why, holder, actor, name`. The Host
> Agent keeps `gated` for a public call, so its `NAMED` entry stays `forward: false`. It also accepts a call carrying `X-Hub-Forwarded`
> whose `name` is its own lock. With no `name`, the Hub API acts on this host as today. The refusal set is unchanged. This widens Story
> 9.3's scope; the contract's forwarding text (`hub-api-contract.md:722`) is updated with a dated note.

In the Structural Seed, add `tools/hub-api/routes.mjs  # + hold() on the Reservation force-release (AD-64)` and
`tools/host-agent/routes.mjs  # + accept a forwarded Reservation force-release naming its own lock (AD-64)`.

### 2. AD-59: omitting every Resource of a host with a `stale.<host>` key makes the iPad's away flag almost never visible (high)

**Evidence.**
- `stale[host]` is set whenever the pushed view is older than `registry.reachability_max_age_s` on the Hub API's clock, as well as when
  the host is marked unreachable (`tools/hub-api/remotes.mjs:108`).
- That age is 60 s (`tools/ci/policy.json:60`).
- The Host Agent pushes on change only (AD-49).
- Four live `/status` samples at 21:48:00 to 21:48:45Z all had `stale.mac` present, view age 172 to 218 s, `unreachable: null`.
- `/resources` showed the `ios-lane` reading `reachable`, `source: probe`, checked 247 s earlier.

So for a reachable but quiet Mac, the `stale.mac` key is the normal state. AD-59 omits the Mac's Resources from `away` and `retire`
whenever that key exists. An iPad that goes offline is then listed only in the first 60 s after a push, and `away_flag_min` is 30. The
flag can never be shown, which is the outcome AD-59's own Prevents line names ("an iPad that can never be flagged"). AD-62 already treats
an old view on a reachable Mac as normal ("last change <age> ago, never down"), so the spine contradicts itself on what `stale` means.

**Fix.** Replace the third sentence of AD-59's **`away`** bullet with:

> A Resource whose host is marked unreachable (`stale.<host>.unreachable` non-null) is omitted from `away` and `retire`: its rows read
> `offline` from `source: host`. An old view of a reachable host is not omitted. The Host Agent pushes on every change, so its last
> reading still holds. The page shows the host's view age beside the entry (AD-62).

In AD-68, make `mobile_deploy_hub_signals{kind="away"}` follow the same rule.

### 3. AD-63: a 45 s upstream `bodyTimeout` in the shared helper cuts Candybar's stream every idle minute (high)

**Evidence.**
- AD-63 makes one helper, `sse-relay.ts`, used by both modules. Its Liveness bullet fixes "the upstream `bodyTimeout` is 45 s, three
  keepalives".
- That arithmetic is the hub's. Candybar's schedule stream sends `: keepalive` only on each minute tick:
  - `~/code/33GOD/candybar/src/candybar/api/stream.py:300-305`, where `_on_tick` broadcasts `_PING`;
  - `:500-502`, which yields `": keepalive\n\n"`.
- Holocene's relay already says so: "Candybar's own keepalive is once a minute" (`holocene/apps/api/src/candybar.ts:875-878`).
- Candybar's relay today uses the global `fetch`, so its upstream body limit is undici's 300 s default (`candybar.ts:1132,1385-1389`).
- If the helper owns a fixed 45 s, every idle minute on the Candybar Schedule page ends the browser response and the client shows
  "reconnecting". AD-63's own Prevents line rules that out ("a page that reconnects every 45 s").

**Fix.** Replace the fourth sentence of the Liveness bullet with:

> The upstream `bodyTimeout` is an argument of the helper, set by each module to three of its upstream's keepalives: 45 s for the hub
> (15 s keepalive, AD-43), and 180 s for Candybar (one keepalive a minute). On expiry the relay ends the browser response and the page
> reconnects.

In the Conventions "Module timeouts" row, say "the stream connect 10 s, then a 45 s `bodyTimeout` (the hub's; Candybar's relay passes
180 s)".

### 4. AD-65 "Lost answer" and Conventions: the browser does not see a dropped leg; it sees Next's 500, and a 30 s write races it (high)

**Evidence.**
- `next@15.0.0` `proxy-request.js:33` sets `proxyTimeout || 30000`. The compiled http-proxy calls `proxyReq.setTimeout(proxyTimeout, () =>
  proxyReq.abort())`.
- The `error` handler then does `res.statusCode = 500; res.end('Internal Server Error')` (`proxy-request.js:77-86`).
- I reproduced it with Next's own compiled http-proxy on Node 22.22.2 (the web container runs 22.22.3), `proxyTimeout` 1500, against an
  upstream that never answers. The browser-side `fetch` **resolved** with status 500, no content-type, body `Internal Server Error`. The
  upstream socket closed at 1520 ms.
- So when "Next cuts every emulator take's browser leg at 30 s", the page gets an ordinary HTTP 500 answer, not a network error.
- The module's write class is also 30 s. Next's idle timer starts when it opens the proxy request, before the module's undici timer
  starts on the hub leg. For an ordinary write over 30 s, Next's 500 usually arrives first, and the module's `MDH_UNKNOWN` 504 never
  reaches the page.
- An emulator take (900 s) and an emulator slot force-release (150 s) always end the browser leg this way.
- A builder who shows non-2xx answers as refusals (AD-64's Refusals bullet) shows "refused: HTTP 500" while the emulator boots and the
  Lease is taken. The user clicks Lease again, the page mints a new id, and a second Lease is taken. That is the case AD-65 exists to
  prevent.
- This holds on the upgrade targets too: `next@15.5.29` and `16.4.6` keep `proxyTimeout || 30000`.

**Fix.** Replace AD-65's "Lost answer" first sentence with:

> **Lost answer.** Next's rewrite answers the browser `500` with the text body `Internal Server Error` once the module has sent no byte
> for 30 s. That happens on every emulator take and slot force-release, and on any write slower than 30 s. The page treats any write
> answer that is neither a 2xx module body nor problem+json with a `code` as unknown, like a network error. It shows the id as in
> progress, disables the action for that row, and resolves the outcome from the board.

Change the Conventions "Module timeouts" row to read "writes 25 s", so the module's `MDH_UNKNOWN` answers before Next's 30 s cut on an
ordinary write.

### 5. AD-65 "Transport" and the Layer table: `undici.fetch` as the default of a `typeof fetch` seam does not compile in `apps/api` (medium)

**Evidence.**
- Holocene types its seam as the global fetch (`candybar.ts:163` `type Fetch = typeof fetch`). `apps/api` builds with `tsc -p tsconfig.json`
  over `src/**/*.ts`, test files included (`apps/api/package.json` `build`; `tsconfig.json`).
- Its options are `lib: ["ES2022"]` and `moduleResolution: "Bundler"` (`tsconfig.base.json`), with `@types/node` 22.19.19 (undici-types
  6.21.0).
- With those exact options and TypeScript 5.9.3 from Holocene's store, I typechecked a three-case file against undici 8.14.0:
  - `const fetchImpl: typeof fetch = undici.fetch` fails with TS2322 (the `Request` types differ);
  - a global-typed call with `{dispatcher: new undici.Agent(...)}` fails with TS2322 "Type 'Agent' is not assignable to type 'Dispatcher'";
  - only `undici.fetch(url, {dispatcher: agent})` with both from the npm package compiles.
- The shared `sse-relay.ts` must take one seam type for both modules.

**Fix.** Add to AD-65's Transport bullet:

> The module's seam type is `typeof import("undici").fetch`, never the global `typeof fetch`. The `Agent` comes from the same package,
> and the call passes it as `init.dispatcher`. `sse-relay.ts` takes that type, and `candybar.ts`'s `Fetch` alias moves to it. Test
> fakes are typed against it. The global `fetch` is never given an npm `Agent`: it works at runtime on Node 26 but does not typecheck
> under `@types/node` ^22.

### 6. AD-65 "Bound": the specified test cannot catch the 300 s default it guards against (medium)

**Evidence.**
- The defect AD-65 exists for lives in the dispatcher: `UND_ERR_HEADERS_TIMEOUT` at undici's 300 s default. I measured it firing within
  about 0.5 s of its configured bound on Node 26.13.0 (1500 ms bound, fired at 2000 ms).
- The only test AD-65 names "injects a `fetchImpl` that stays silent past 300 s on a fake clock". An injected `fetchImpl` replaces undici
  entirely, so that test passes with or without the per-class `Agent`.
- undici's own timers are fast timers re-armed on their own tick (`lib/util/timers.js:40,193-201`), so a fake clock is no substitute for
  the real dispatcher either.

**Fix.** Append to the Bound bullet:

> A second test pins the dispatcher. The module builds one `Agent` per call class from an exported table (`read` 4 s, `write` 25 s,
> `slot-force-release`, `emulator-take` 900 s, `stream` 10 s then 45 s). A hermetic test serves a silent upstream on an ephemeral
> loopback port, never 8794. With the table scaled down through a seam, it asserts that the `emulator-take` class is not cut before its
> bound and the `read` class is.

### 7. AD-59 "The Mac's owner": `createReadings` refreshes phones only, and the iPad is not a phone (medium)

**Evidence.**
- `createReadings.read()` starts a refresh only for records with `record.kind === 'phone' && record.host === key`, and its probe is called
  with `phonesOf(own)` (`tools/hub-api/readings.mjs:45,90-96`).
- The iPad is Resource `ios-lane`, `kind: 'ios-lane'`, `host: 'mac'` (`tools/registry/seed.mjs:43`).
- The Mac's lane readings come from `laneReadings` in `push.mjs:89-98`. They are stamped per push and never logged.
- The Mac replica for 2026-11 has 0 `reachability` events. The own log has 436.
- `serve` and `receive` are allowlist projections (`tools/registry/reachability.mjs:191-202`), so a `since` is dropped unless they carry it.
- The readings.mjs header promises the Host Agent "passes its devicectl one and gets the same behaviour". That holds for the probe
  function but not for the kind filter.
- As written ("keeps a readings cache through `createReadings`"), a builder either widens `createReadings` or writes `noteReachability`
  calls in `push.mjs`. Those are two different appenders.

**Fix.** Replace the AD-59 "The Mac's owner" bullet with:

> **The Mac's owner.** `createReadings` gains an `own(records, hostKey)` seam that selects the records this host probes. The default is
> the host's phones; the Host Agent passes its lanes (`isLane`) and `laneReachability` as the probe. The Host Agent keeps that cache, and
> `noteReachability` writes on each change as on the Hub API. `push.mjs`'s `laneReadings` serves from the cache. `stamp`, `serve` and
> `receive` carry `since`, so a pushed reading keeps it (AD-49).

### 8. AD-58 "Close": the catch-up's `delivery` tag is one per pass and is written before the pass knows it can install (medium)

**Evidence.**
- The catch-up's ticket "names one delivery: the contention-pending build, else the first build that is not settled", chosen before the
  hold (`tools/catchup/catchup.mjs:476-487`).
- The `acquire` event carries it as `...tag` (`lock.mjs:1483,1529`, and the acquire note in `queuedLock`).
- Inside the hold, the pass may find the S26 away and return without installing (`catchup.mjs:551-557`). It may also install every
  pending build in that one hold (`work`, `todo`).
- The deploy side's own lookup keys a pending on repo **and** run (`deliveryPendingEvent`, `lock.mjs:2109-2115`). AD-58 closes on repo
  only.
- So:
  - (a) a catch-up hold that found the S26 away closes the pending it named, though nothing was delivered;
  - (b) a second pending installed in the same hold never closes until that repo deploys again;
  - (c) a newer run's build can close an older run's pending.

**Fix.** Replace the AD-58 **Close** bullet with:

> **Close.** A pending closes at a later `acquire` on the same lock by a `deploy` Claimant of the pending's repo, because a newer run
> supersedes it. It also closes at a later `acquire` by a `hub-job` Claimant whose `delivery` is the pending's `{repo, run}`. The
> catch-up names one delivery per pass, at the acquire, before it knows the S26 is there. That close therefore means "the catch-up took
> the S26 for it", and the page says so, never "installed". A pending the pass did not name stays open. It never expires on time.

### 9. Stack, diagram and AD-67: the public path has a Cloudflare Tunnel hop the spine does not list (medium)

**Evidence.**
- `docker ps` shows `cloudflare-tunnel` (`cloudflare/cloudflared:latest`, running 2026.3.0). Its `config.yml` ingress has
  `hostname: "holocene.delo.sh"` with `service: https://traefik:443` (`~/docker/core/cloudflare-tunnel/config.yml`).
- So the path is Browser, Cloudflare edge, cloudflared, Traefik, Next, Fastify, hub. Cloudflare does not connect to Traefik directly.
- Cloudflare's connection-limits page says that with a Tunnel "both timeout layers apply ... the shorter timeout takes precedence".
- cloudflared flushes a response whose `Content-Type` starts with `text/event-stream` (`connection/connection.go:34,43,320-326` on
  cloudflared master). The relay's `text/event-stream; charset=utf-8` qualifies, so the design holds.
- The `:latest` image means a re-pull silently changes this hop. Latest cloudflared is 2026.11.2 (api.github.com, 2026-11-23).

**Fix.**
- Stack row "Public edge": "Cloudflare proxy for `delo.sh` (Proxy Read Timeout 125 s), then a Cloudflare Tunnel (`cloudflare-tunnel`
  container, cloudflared 2026.3.0 from `:latest`) to `https://traefik:443`. cloudflared flushes `text/event-stream` responses."
- Diagram: `CF --> CFD[cloudflared tunnel] --> T`.
- AD-67 ship-check trigger: "It is re-run whenever Traefik, Cloudflare settings, the cloudflared image or Next change."

### 10. Stack and Deferred: the Next upgrade target is stale; 15.0.8 is not a fixed version for 2026 (medium)

**Evidence.**
- 15.0.8 (2026-01-26) is the CVE-2026-23864 release (GitHub release v15.0.8 links vercel.com/changelog/summary-of-cve-2026-23864). The
  Stack row does not name it.
- Since then, GitHub security advisories for vercel/next.js put every 15.0.x in range of fixes shipped only on 15.5.x. For example:
  - the 2026-10-14 Server Actions DoS (`>=13.0.0 <=15.5.27`, fixed 15.5.28);
  - CVE-2026-96889 in Image Optimization (fixed 15.5.28);
  - CVE-2026-119346 and CVE-2026-119347 (2026-11-03, fixed 15.5.29).
- There is no 15.0.9. So "raise `next` to at least 15.0.8 now" does not reach a fixed version.
- 15.5.29 is the `backport` dist-tag, and 16.4.6 is `latest`. Both keep the two Next facts AD-63 relies on (verified above).

**Fix.**
- Stack row: "Next.js 15.0.0 (exact pin). 15.0.8 is the last 15.0.x and the line gets no fixes after it: the oldest fixed 15.x is 15.5.29
  (`backport`); latest 16.4.6. The 15.x line ends 2027-01-31."
- Deferred: "raise `next` to 15.5.29 (or 16.4.x) and re-run AD-63's `proxyTimeout` and `no-transform` checks and AD-67's ship check;
  both facts were verified on 15.5.29 and 16.4.6 on 2026-11-28."

### 11. AD-67 "Ship check": the check cannot pass Google sign-in as written (medium)

**Evidence.**
- Every request on the `holocene-web` router passes `google-auth@file` (container labels).
- `curl --resolve holocene.delo.sh:443:104.21.73.142 https://holocene.delo.sh/` from big-chungus crosses the edge (`server: cloudflare`,
  `cf-ray`). It is answered `307` to `accounts.google.com`.
- A scripted check "from outside the LAN" with no session therefore never sees a `ping`. The spine does not say how the check signs in.
- It also does not need another host: `--resolve` to a Cloudflare address from big-chungus takes the public path. Without it, the name
  resolves to loopback (`curl -w %{remote_ip}` gives `127.0.0.1`).

**Fix.** Replace the ship-check sentence with:

> The check runs in the signed-in browser through Kapture (or reuses that session's OIDC cookie with `curl --resolve
> holocene.delo.sh:443:<a Cloudflare address>`, which takes the public path from big-chungus). It opens
> `/api/modules/mobile-deploy-hub/stream` and asserts the first `ping` within 20 s and a `status` frame within 2 s of a change, not
> batched.

### 12. Conventions: 150 s does not cover an emulator slot force-release's worst case (low)

**Evidence.** After the 120 s reaper wait, `forceReleaseSlot` runs the teardown (`emulator.mjs:393-404`). The teardown runs up to three
`stopProcesses` passes with a 15 s grace each (`:180-188,259-268`). The worst case is about 165 s plus I/O, so the module can answer
`MDH_UNKNOWN` while the hub finishes. The impact is small, because the browser leg is cut at 30 s anyway (finding 4).

**Fix.** "an emulator slot force-release 210 s (120 s on `emulator-reaper`, up to 45 s of teardown grace, plus the 30 s margin)".

### 13. AD-59 "`since`": "an `unknown` gap (a `track-lost`)" is narrower than the log (low)

**Evidence.** The live own log has `to: unknown` events with reason `track-lost` (184), `probe` (6, all `from: null` after a start) and
`track` (4). One builder will treat only `track-lost` as a gap and another any `unknown`.

**Fix.** "A `from: null` reading logged after a service start, or any run of `to: unknown` events (whatever the `reason`) between two
events of the same state, does not break the run."

### 14. AD-68 and Roll-out: three details the live stack pins (low)

**Evidence.**
- node-exporter runs as `nobody` and reads every `*.prom` in `/textfile` (container inspect).
- `stale.<host>.since` is `null` for a host marked unreachable with no view (`remotes.mjs:103,111`).
- The monitoring repo has a second, unmounted `prometheus.yml` at its root beside the mounted `prometheus/prometheus.yml`.
- The reload endpoint is `POST /-/reload` (`--web.enable-lifecycle`), on host port 9472.

**Fix.** Add to AD-68's probe bullet:

> The tmp file's name does not end in `.prom` (for example `.mobile-deploy-hub.prom.tmp`), and the file is mode 0644 so `nobody` can
> read it. `mobile_deploy_hub_peer_view_age_seconds` is omitted for a host whose `stale.<host>.since` is null.

Add to the Roll-out: "edit `prometheus/prometheus.yml` (the mounted one), `POST http://127.0.0.1:9472/-/reload`, then read the rule back
from `/api/v1/rules`".

### 15. AD-66 "Holder": Holocene already has a pattern for identity on writes, and the spine does not say it departs from it (low)

**Evidence.**
- HOLOC-70's review proxy (`holocene/apps/web/app/api/projects/review-proxy.ts:3-5,34`) reads `X-Forwarded-User` in `apps/web`.
- It then signs the hop to `apps/api`, "the only place that turns it into a review author".
- AD-66 reads the raw header in `apps/api`. Next's rewrite does pass it through: http-proxy copies request headers.
- This is a consistency point, not a security one. Two builders may follow the two patterns.

**Fix.** Add to AD-66's Holder bullet: "The module reads the header in `apps/api` through the Next rewrite, which passes it unchanged. It
does not use HOLOC-70's signed hop (`review-proxy.ts`); that pattern stays specific to reviews."

### 16. Stack: newer security patches exist for both Node lines (low)

**Evidence.**
- Node 26.13.1 and 24.22.3 are security releases (nodejs.org/dist/index.json `security: true`, 2026-11-10).
- `holocene-api.service` runs 26.13.0 through the mise `latest` symlink. That link moves only when mise installs a newer version; it does
  not follow upstream.
- The hub runs 24.15.0.

**Fix.** Stack: "Node.js 26.13.0 under `holocene-api.service` (latest 26.13.1, a security release, 2026-11-10; the mise `latest` link
moves only on a local install)". Keep the existing pin chore in Deferred.

## Sources checked (2026-11-28)

- **Web:**
  - registry.npmjs.org (undici, next, fastify) and unpkg.com (next@15.5.29, next@16.4.6 dist files);
  - nodejs/Release `schedule.json` and nodejs.org/dist/index.json;
  - endoflife.date API (traefik, nextjs);
  - api.github.com: traefik, cloudflared and next.js releases, plus next.js security advisories;
  - vercel.com changelog CVE-2026-23864;
  - developers.cloudflare.com: error 524, connection limits, content compression;
  - cloudflared `connection/connection.go` (master);
  - html.spec.whatwg.org server-sent events;
  - fastify.dev LTS and fastify `docs/Reference/LTS.md`.
- **Live:**
  - `dig`, plus `curl` through the Cloudflare edge and locally;
  - `docker inspect` of traefik, holocene-web, cloudflare-tunnel, prometheus and node-exporter;
  - Prometheus `/api/v1/rules`, `/status/flags`, `/status/buildinfo`;
  - Candybar `/candybars`;
  - Hub API `/health`, `/status`, `/resources`, `/stream`;
  - `ssh hub-mac` (answered);
  - the own and replica Event Log month files;
  - `ss -ltnp`.
- **Code:**
  - hub: `tools/ci/lib/lock.mjs`, `tools/device/{forward,claims,emulator,hub-device}.mjs`, `tools/hub-api/{routes,readings,remotes,stream}.mjs`,
    `tools/host-agent/{routes,push}.mjs`, `tools/registry/{reachability,seed}.mjs`, `tools/catchup/catchup.mjs`,
    `tools/ci/commands/{android,ios}.mjs`, `tools/hub-client.mjs`, `tools/ci/policy.json`;
  - Holocene: `apps/api/src/candybar.ts`, `apps/api/package.json`, tsconfig, `apps/web/app/candybar/schedule-stream.ts`, `next.config.mjs`,
    `review-proxy.ts`, installed `next@15.0.0`;
  - Candybar: `src/candybar/api/stream.py`.
- **Experiments (scripts in `/tmp/rr2-scripts/`):**
  - undici 8.14.0 timeouts on Node 26.13.0;
  - Next's compiled http-proxy timeout on Node 22.22.2;
  - the Reservation forward body through `forwardHold` and `checkReservationForceReleaseBody`;
  - a TypeScript 5.9.3 typecheck with Holocene's compiler options.
