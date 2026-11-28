# Review: reality verification of the v1c spine

Date: 2026-11-28. Lens: was each committed decision web-researched or reality-checked, or only asserted. Read-only on everything except this file.
Web facts came from the web-search wrapper (nodejs/Release schedule.json, endoflife.date, npm registry, nextjs.org advisories, WHATWG, undici docs,
Fastify LTS page, Wikipedia, Cloudflare docs and community). Live facts came from systemd units, `node --version` on both hosts, the installed
`next@15.0.0` source, `docker exec`, the Traefik plugin source, the repos, and my own Node scripts (`/tmp/rv-*.mjs`, not in any repo).

## Verdict

The stack pins and the relay facts are mostly real: the spine's table matches what runs. The sweep did good work and I could reproduce most of it.
Three decisions break on contact with reality (AD-65 twice, AD-51's property test). Three more are stale or unverified (Traefik EOL, the Next
upgrade target, the Cloudflare hop). Fix those before the spine is a build substrate. Nothing here needs a redesign.

## Verified as stated (no action)

| Claim | How I checked | Result |
| --- | --- | --- |
| Hub Node 24.15.0 on both hosts | `mobile-deploy-hub-api.service` ExecStart path; `ssh hub-mac` listing of mise installs; `node --version` | True: linux and Mac both 24.15.0 |
| Node 24 Maintenance LTS, EOL 2028-04-30, latest 24.22.3 | nodejs/Release `schedule.json`, endoflife.date | True (maintenance since 2026-10-20) |
| CI on Node 24 and 26 | `.github/workflows/check.yml` matrix | True |
| Holocene API Node 26.13.0 under `holocene-api.service` | unit ExecStart is the `latest` symlink; symlink is 26.13.0 | True, and floating (already in Deferred) |
| Holocene web `node:22`, 22.22.3 | `docker exec holocene-web node --version` | True |
| Fastify 5.8.5, `@fastify/sse` 0.6.0, tsx 4.22.3, TypeScript 5.9.3, pnpm 10.0.0, React 18.3.1 | `pnpm-lock` store dirs, `package.json` | True as pinned |
| Next 15.0.0 renders vendored React 19 RC | `next/dist/compiled/react/cjs/react.production.js:539` = `19.0.0-rc-65a56d0e-20241020` | True |
| CVE-2025-66478 fixed in 15.0.5 | nextjs.org/blog/CVE-2025-66478 | True for that CVE (see finding 6 for the rest) |
| Next rewrite `proxyTimeout` default 30 s | `proxy-request.js:33` `proxyTimeout === null ? undefined : proxyTimeout \|\| 30000`; `config-shared.js:159` default `undefined` | True |
| `no-transform` turns off Next's compression | `compiled/compression/index.js`: `shouldTransform` tests `/(?:^\|,)\s*?no-transform\s*?(?:,\|$)/` on `Cache-Control`; `router-server.js:62,144` runs compression on every response | True |
| undici `bodyTimeout` default 300 s | undici `docs/docs/api/Client.md`: "Monitors the time between consecutive body chunks ... Default 300e3" | True (and `headersTimeout` is also 300 s, see finding 2) |
| EventSource fails for good on non-200 | WHATWG SSE spec, "processing the response" step 3 (`status is not 200 ... fail the connection`); a plain network error reestablishes, an aborted one fails | True |
| Traefik v3.6.0 with google-oidc sets `X-Forwarded-User` | live `traefik version` = 3.6.0 (Go 1.24.10); plugin `oidc.go:226` `r.Header.Set("X-Forwarded-User", ac.Email)` | True |
| `control-surface` already in `ACTOR_VIA` | `lock.mjs:192` | True |
| Hub `/health` has `contract: 1`; stream keepalive 15 s; `eta_low_data_min_holds: 20`; `percentile` in `eta.mjs:25`; `openReader`, `coverPeers`, `readEventsFrom` exported | repo reads, `curl 127.0.0.1:8794/health` | True. `reachability.mjs` has no `since` today, so it really is new |
| Candybar relay constants (4 s read, 10 s write, 10 s connect, 15 s ping) and `preClose` abort | `candybar.ts:13,1016,874,878,1366` | True |
| node-exporter textfile collector exists | container args `--collector.textfile.directory=/textfile`, host dir `~/.local/state/node-exporter-textfile` | True |
| Erlang B recursion, Erlang C from B, `Wq = P_w·h/(c−E)`, vectors | my script: B(1.2,2)=0.72/2.92=0.246575; `P_w`=0.45 exactly; `Wq`=0.5625·h; E=0.5,c=1 gives `P_w`=0.5, `Wq`=h; also matches the factorial form and Wikipedia's π0 form (E=1.9: 9.256410) | True. The vectors in AD-51 are correct |
| Allen-Cunneen factor `(Ca²+Cs²)/2` on M/M/c | formula check; the sweep's M/D/c runs | True (but see finding 7) |
| UJ-4 is impossible under M/M/c | my scan: min `Wq(2)/Wq(3)` at the same E = 7.16 at E = 1.16 | True; "illustration only" is right |
| arXiv 2504.18705 is M/M/c only | abstract: "classical M/M/c queueing models" | True; the departure row is right |
| actionlint 1.7.12 current | GitHub releases/latest = v1.7.12 | True |

## Findings

### 1. AD-65 "Id": the id cannot reach the page "before the hub answers" (high)

AD-65 says the module mints the Lease id and "returns it to the page before the hub answers (`X-Request-Id`)". A response header arrives with the response,
not before it. The contract says so itself: `docs/hub-api-contract.md:554` "The server writes nothing, no status line and no header, until the
outcome. Every answer of `POST /leases` that knows the id ... carries `X-Request-Id`." The module's reply to the browser is an answer to the same POST.
In the case AD-65 exists for (Next's 30 s rewrite timeout drops the browser leg while an emulator boots), the browser never receives the header. The
page then has nothing to ask `GET /leases/<id>` with. "Lost answer" recovery is unimplementable as written, and two builders will fix it two ways
(page mints, or a prepare call).

Fix: change the Id bullet to: "**Id.** The page mints the Lease id (`l-` plus 12 lowercase hex, `crypto.getRandomValues`) and sends it as `id` in the
POST body before the call, and keeps it in `sessionStorage`. The module validates `^l-[0-9a-f]{12}$` and forwards it, so a repeat of the same id and
holder can never take a second Lease (`forwardHold` already treats a repeat as the existing Lease). The module mints one only for a caller that sent
none, and then the page cannot recover that call." Also edit the AD-64 table cell "module-minted `id`" to "page-minted `id`, validated by the module".

### 2. AD-65 "Bound": undici's 300 s `headersTimeout` ends an emulator Lease before the hub's own bound (high)

AD-65 says the upstream call is bound by the hub's bound, "the provision budget plus 30 s for an emulator", and "is not aborted when the browser leg
closes". The default is `HUB_EMULATOR_BOOT_TIMEOUT_MS` 360 s (`tools/device/forward.mjs:223`), so the bound is 390 s. The module's `fetchImpl` is Node's
global `fetch`, which uses undici with `headersTimeout` 300 s and `bodyTimeout` 300 s (undici Client.md, `Default: 300e3`). The hub writes no headers until
the outcome (`hub-api-contract.md:554`), so a cold boot over 300 s fails in the module with `UND_ERR_HEADERS_TIMEOUT` while the hub is still booting and
still holds the slot. AD-63 names `bodyTimeout` for the stream but nothing names `headersTimeout` for the write. `apps/api` has `undici-types` only, not
`undici`, so a builder cannot just pass `dispatcher`.

Fix: add to AD-65 Bound: "The module's call must not use the default dispatcher: undici's `headersTimeout` and `bodyTimeout` are 300 s, below the
390 s bound. Use `node:http` (or `undici` added as a dependency of `apps/api` with `new Agent({headersTimeout: bound, bodyTimeout: bound})`) for the
lease POST, with `bound` from the hub's `boundMs`. A test injects a `fetchImpl` that stays silent past 300 s on a fake clock." Add the same sentence
about `headersTimeout` to AD-63's Liveness bullet, since the relay's connect step shares the dispatcher.

### 3. AD-51's replay-versus-Erlang-C property test cannot pass at a sane fixture size (high)

AD-51 pins "a replay-versus-Erlang-C property within 5 % at ρ ≤ 0.8 on a fixture trace" and a 30 000-request timing fixture. The sweep measured the match
on 400 000 arrivals. I ran 40 seeds per size with an exponential M/M/c replay: mean-wait error exceeded 5 % in these seed counts (out of 40):
E=1.2/c=2 (ρ 0.6): N=5k 25, N=30k 11, N=400k 0 (max error 3.1 %). E=2.4/c=3 (ρ 0.8): N=5k 29, N=30k 20, N=400k 0 (max error 4.7 %). E=1.6/c=2 (ρ 0.8):
N=30k 21, N=400k 0 (max error 4.6 %). A builder who picks "a fixture trace" of a few thousand requests gets a test that fails on half the seeds, and one
who tunes the seed gets a test that proves nothing. At ρ = 0.8 even 400k sits 0.3 points inside the band.

Fix: replace the clause with: "a replay-versus-Erlang-C property on a synthetic M/M/c trace of 400 000 arrivals (infinite patience, no blocks, exponential holds,
a mulberry32 generator inside the test file, seed 1): mean wait within 5 % of `Wq` at E=1.2, c=2 and at E=0.5, c=1 (ρ ≤ 0.6), and within 8 % at E=2.4,
c=3 (ρ = 0.8). The library has no random generator."

### 4. AD-51/AD-56/AD-44: the BTR compute is synchronous, over budget at its own fixture size, and the memo key never repeats (medium)

(a) The sweep measured the full range at N = 30 000 at 232 ms (Node 24.6.0, idle). AD-51's fixture demands under 200 ms, and AD-56 moves to a worker "only if the
30 000-request fixture breaks 200 ms". My own prototype of the same shape (31 traces × 2 scenarios × c and c+1, p95 sort each) took 392 ms on Node 24.15.0 and 764 ms on
Node 26 on this loaded box, against 33 and 64 ms at 3 000 and 10 000. So the fixture most likely fails on the first run and the builder is left to decide
between a worker (rejected as costlier at real sizes) and raising the number. Realistic N is about 6 000 a month across all locks. The AD does not say whether
30 000 is per target or total, and an unfiltered `/capacity` answers every Pool and Resource.
(b) The 124 replays run on the main thread with no yield. AD-56 yields only while reading. A 230 to 760 ms synchronous loop violates AD-44 ("reads never block the
event loop") and stalls SSE keepalives and `/status`.
(c) AD-56 memoizes by `(target, window, positions)`. The default window and the module's `window=1|7|14|30` are relative to now, so `to` differs on every call and
no call ever hits the memo.

Fix: AD-51 test clause: "a 30 000-request, 30-day, one-target fixture completes in under 1 s with a `setImmediate` yield between traces, and a 6 000-request
fixture in under 200 ms of total CPU." AD-56: "The fold yields with `setImmediate` between replay traces; the memo key uses `to` rounded down to the last fold
position's timestamp (or to the minute), never the raw clock." State that 30 000 is per target.

### 5. A Cloudflare hop sits in front of Traefik and no one checked it (medium)

`dig +short holocene.delo.sh` returns Cloudflare addresses (104.21.73.142, 172.67.145.147) and delo.sh's name servers are Cloudflare's. From this host the name resolves to
127.0.0.1 (`curl -w %{remote_ip}`), so every live check the sweep and I can run from here bypasses the edge. Jarad is usually remote, so the real path is
Browser, Cloudflare, Traefik, Next, Fastify, hub. Neither the Stack table, the flow diagram nor the sweep's hop table lists it. Cloudflare's documented behaviours bite
here: a 524 when the origin sends nothing for the proxy read timeout (125 s in the current docs), and Cloudflare community reports (2025) of `text/event-stream` buffered
to about 100 KB despite response buffering being off. Next's 30 s timeout hides the 524 for POSTs, but the stream claim "no buffering" is unverified for the public path.

Fix: add `CF[Cloudflare proxy]` between `P` and `T` in the flow diagram, a Stack row "Public edge | Cloudflare proxy (delo.sh); streams must flush through it", and one clause to
AD-67's ship story: "The page's ship check opens `/api/modules/mobile-deploy-hub/stream` through `https://holocene.delo.sh` from a host outside the LAN (or with
the hosts override removed) and asserts the first `ping` within 20 s and `status` frames within 2 s of a change, not batched."

### 6. Stack table: three stale or wrong entries (medium)

- **Traefik v3.6.0.** endoflife.date: the 3.6 line went EOL on 2026-08-16, its last patch is 3.6.25, and 3.8.0 shipped 2026-11-23. The spine builds a no-compress, no-buffer rule and an
  SSE flush claim on v3.6.0 (the Go 1.24.10 `ReverseProxy` source) and never says the line is out of support. Fix: "Traefik v3.6.0 (running; the 3.6 line is EOL since 2026-08-16,
  latest 3.8.0). The relay's flush claims are verified on v3.6.0 only and are re-checked in the live ship check when Traefik is upgraded." Add a Deferred chore for the upgrade.
- **Next: "raise `next` past 15.0.5" (Deferred) is not enough.** The 2025-12-11 advisories (CVE-2025-55184 DoS, CVE-2025-55183 source exposure) need 15.0.7, and the first DoS fix was
  incomplete (CVE-2025-67779). The last 15.0.x is 15.0.8, the 15.x line EOL is 2027-01-31, latest 16.4.6. Fix: "raise `next` to at least 15.0.8 now, and move to 15.5.x or 16
  deliberately; re-run the `proxyTimeout` and `no-transform` checks on whichever lands, because AD-63 cites 15.0.0's source."
- **Node 26 "Active LTS to 2029-04-30".** `schedule.json` gives v26 `lts` 2026-10-28, `maintenance` 2027-10-20, `end` 2029-04-30. Fix: "Node.js 26.13.0 (LTS since 2026-10-28,
  Maintenance from 2027-10-20, EOL 2029-04-30)". Also note the Fastify LTS page still lists v5 against Node 20 and 22 only.

### 7. AD-54: the unstable case contradicts itself, and Allen-Cunneen's inputs are undefined (medium)

(a) AD-54 says `model` is `null` unless `E < c`, then says `E ≥ c` "reports `stable: false` and `c_min = floor(E) + 1`". AD-55 puts `stable` and `c_min` inside `model`.
With `model: null` there is nowhere to put them. The sweep said "`stable: false`, `wq_ms: null`" i.e. a non-null object. Fix: "When E ≥ c, `model` is `{name, offered_erlangs, stable: false,
c_min, ca2: null, cs2: null, wq_ms_c: null, wq_ms_c_plus_1: null}`; `model` is `null` only for low data or a pinned share at or above `model_max_pinned_share`."
(b) `ca2`/`cs2` have no estimator. Add: "`cs2` = sample variance (n−1) of flexible holds over their mean squared; `ca2` = the same for consecutive flexible inter-arrival gaps in the
window; both need at least 3 flexible arrivals, else `model` is `null`. Both are window averages and the method notes say so (they are non-stationary)." Without it a builder
using all holds and one using flexible-only holds will ship different numbers.

### 8. AD-68 and the structural seed omit two registration steps that make the job and the alert do nothing (medium)

Prometheus loads rules from an explicit list: `~/code/33GOD/monitoring/prometheus/prometheus.yml` `rule_files` names each file (the container mounts that directory at
`/etc/prometheus`). A new `rules/mobile-deploy-hub.yml` is silently ignored until it is listed. The seed names the file but not the list. Candybar manifests in this repo are a
`<id>.candybar.toml` file beside a desk directory (`.candybars/mobile-deploy-hub-ios-catchup.candybar.toml` plus `.candybars/mobile-deploy-hub-ios-catchup/`); the seed names only
the directory. Fix the seed to list `.candybars/mobile-deploy-hub-health.candybar.toml` (runner `exec`, `argv` with the `node/24` mise path, `schedule = "*/2 * * * *"`,
`timeout_s`) and `33GOD/monitoring/prometheus/prometheus.yml  # + rules/mobile-deploy-hub.yml in rule_files`, and add to the roll-out: "reload Prometheus and read the rule back
from `/api/v1/rules`". Name the textfile directory `~/.local/state/node-exporter-textfile` as the probe's default.

## Lower-severity notes

- **AD-63 keepalive handling.** The spine says the relay "pipes the hub's bytes unchanged" and also rewrites each `: keepalive` into `event: ping`, and that "`withPings` keeps its 15 s ping".
  `withPings` resets `quietSince` on any whole frame it writes, so once keepalives become pings it never fires while the hub is alive. State once: "keepalive-to-ping translation
  is the liveness path; `withPings` covers only a stalled upstream (no bytes for 15 s)." The Candybar client's watchdog is 45 s (`schedule-stream.ts:SILENCE_MS`), so a ping every 15 s is the contract;
  name that number in AD-63.
- **AD-66.** The `google-auth` middleware admits the `delo.sh` and `acd.consulting` domains plus `jaradd@gmail.com` (`dynamic/oidc-auth.yml`), so "the authenticated person" is anyone on those
  domains. The email-as-holder rule is still right; say so in one clause so no builder hardcodes a single user.
- **TypeScript.** The monorepo already runs TypeScript ^7.0.2 in `apps/agent-pad`; `api` and `web` stay on 5.9.3 (latest 7.0.2). Record the split in the Stack row.
- **Fastify on Node 26.** `@types/node ^22` and Fastify's LTS table (Node 20 and 22) both lag the runtime. Not a blocker; a note in Deferred next to the Node pin chore.
- **Minor drift.** pnpm latest is 12.23.0 and `@fastify/sse` 0.6.2; the spine records what is pinned, which is the right call. No change needed.

## Sources checked

nodejs/Release `schedule.json`; endoflife.date (nodejs, nextjs, traefik); registry.npmjs.org (next, fastify, typescript, pnpm, tsx, undici, @fastify/sse, react);
nextjs.org/blog/CVE-2025-66478 and security-update-2025-12-11; WHATWG HTML SSE section; undici `docs/docs/api/Client.md`; fastify.dev LTS page; Wikipedia Erlang (unit);
arxiv.org/abs/2504.18705; Cloudflare 524 docs and community threads; GitHub releases for actionlint and traefik. Local: the installed `next@15.0.0`, the Traefik plugin source,
`holocene-web` and `traefik` containers, both hosts' Node installs, `hub-api-contract.md`, `forward.mjs`, `hub-client.mjs`, `candybar.ts`, `schedule-stream.ts`.
