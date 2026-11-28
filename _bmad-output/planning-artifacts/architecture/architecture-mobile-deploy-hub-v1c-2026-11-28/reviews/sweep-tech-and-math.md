# Sweep: named technology and the capacity math (v1c)

Date: 2026-11-28. Read-only investigation. The only file written is this one. Web facts were checked on 2026-11-28 against
endoflife.date, the npm registry, nodejs/Release, the vendor docs and the upstream sources named in each row. Numbers marked
"measured" came from running Node 24.6.0 on big-chungus. They were run inline, with no files written.

Neighbouring level (belsky-doctrine): this sweep checks the whole relay chain and the whole estimator, not just the phone Pool.
Every Pool (phone, emulator, `ios-lane`) and every stream Holocene relays (Candybar today, the hub in v1c) shares the same hops
and the same math.

---

## 1. Stack pins versus current releases

### 1.1 Holocene (`~/code/33GOD/holocene`)

| Component | Where pinned | Resolved / running | Current on 2026-11-28 | Status |
|---|---|---|---|---|
| Node (API) | none in repo; `apps/api/package.json:34` `engines.node >=22.13.0` | **26.13.0**. `holocene-api.service` runs `~/.local/share/mise/installs/node/latest/bin/node`, and `latest` points to 26.13.0, so it floats to whatever mise installs last | 26 is **Active LTS** "Lithium" since 2026-10-28, EOL 2029-04-30, latest 26.13.1 (2026-11-11) | Supported. The `latest` symlink makes the runtime float |
| Node (web) | the `holocene-web` image is `node:22`, a floating tag (`33god-platform/compose.yaml:188`, mirrored in `holocene/compose.yml:3`) | **22.22.3** (`docker exec holocene-web node --version`) | 22 is Maintenance LTS to 2027-04-30, latest 22.23.5 | Supported until 2027-04-30 |
| pnpm | `package.json:6` `packageManager: pnpm@10.0.0`, through `corepack enable` in the container command (`33god-platform/compose.yaml:192`) | 10.0.0 in the container; 11.1.3 on the API unit's PATH | latest 12.24.0 (2026-11-26); 10.x latest 10.34.9, EOL 2027-04-30 | Supported, but pinned to the first 10.x release |
| Corepack | the container command | bundled in Node 22 | "distributed with Node.js from 14.19.0 up to (but not including) 25.0.0" (nodejs/corepack README) | Moving the web image to node:26 breaks `corepack enable` |
| TypeScript | `package.json:17`, `apps/*/package.json` `^5.6.3` | 5.9.3 (`pnpm-lock.yaml:2212`) | latest **7.0.2** (2026-07-08, native compiler); 6.0.3 (2026-04-16) | Two majors behind. TypeScript only supports its latest release |
| Web framework | `apps/web/package.json:25` `next: "15.0.0"` (exact) | 15.0.0 (`pnpm-lock.yaml:1930`) | latest 16.4.6 (2026-11-09); 15.x latest 15.5.29 (2026-11-03); 15.x EOL 2027-01-31; 15.0.x last 15.0.8 | **15.0.0 is inside CVE-2025-66478** (the React2Shell RSC RCE, CVSS 10). It affects every 15.x App Router app and is fixed in 15.0.5 (nextjs.org/blog/CVE-2025-66478). Holocene is App Router only (no `apps/web/pages`) |
| React | `apps/web/package.json:26-27` `18.3.1` | 18.3.1. **The App Router renders with Next's vendored React `19.0.0-rc-65a56d0e-20241020`** (`next/dist/compiled/react/cjs/react.production.js`) | latest 19.3.1. Active support for 18 ended 2024-12-05 (endoflife.date) | The declared React 18 is not what renders the pages |
| API server | `apps/api/package.json:23` `fastify ^5.1.0` | 5.8.5 (`pnpm-lock.yaml:1752`) | latest 5.12.8 (2026-11-02); 6.0.0-alpha.6 is on `next`. v5 LTS end is "TBD" | Supported. Fastify's LTS table still lists only Node 20 and 22 for v5; the API runs it on Node 26 |
| SSE plugin | `apps/api/package.json:17` `@fastify/sse ^0.6.0` | 0.6.0 | 0.6.2 (2026-11-20); peer `fastify ^5.x`; engines `node >=20.20.2` | OK. It is used for streams Holocene generates itself (`event-routes.ts:12`), not for relays |
| Monorepo | `package.json:16` `turbo ^2.0.14` | 2.9.14 | 2.11.13 | OK |
| Test runner | `node --import tsx --test` (`apps/web/package.json:12`, `apps/api/package.json:13`); `tsx ^4.19.2` | tsx 4.22.3 | tsx 4.23.15; `node:test` is built in | OK |
| `@types/node` | `^22.10.1` (both apps) | 22.x | n/a | Types are for 22 while the API runs on 26 |

### 1.2 mobile-deploy-hub

| Component | Where pinned | Resolved / running | Current | Status |
|---|---|---|---|---|
| Node | `mise.toml:77,129,141` `node = "24"`; CI matrix 24 and 26 (`.github/workflows/check.yml:5-6,42,45`) | **24.15.0**. `mobile-deploy-hub-api.service` runs `~/.local/share/mise/installs/node/24.15.0/bin/node .../releases/v1.2.62/tools/hub-api/server.mjs` | 24 entered **Maintenance LTS on 2026-10-20**, EOL 2028-04-30, latest 24.22.3 | Supported, and 7 patch releases behind |
| HTTP, SSE, workers | `node:http`, `fs.watch`, `node:worker_threads`, no library (v1b spine, Stack row "HTTP, SSE, file watch, workers"; PRD NFR-4 `prd.md:426`) | n/a | n/a | Stays library-free (section 6) |
| Tests | `node --test 'tools/**/*.test.mjs'` (`mise.toml:80`) | built in | n/a | OK |
| actionlint | `mise.toml:77` `1.7.12` | 1.7.12 | v1.7.12 is the latest release (2026-03-30) | Current |

Node's release model changed: from Node 27, one major ships a year. Node 27 has been in alpha since 2026-10-28, goes Current on
2027-04-22 and LTS on 2027-10-20. Every line now gets LTS, with 30 months of Active LTS and no Maintenance phase
(github.com/nodejs/Release). Node 26 is the newest LTS today, so the hub's CI leg on Node 26 is the right forward check.

---

## 2. The SSE relay: browser → Traefik → Next → Holocene API (Fastify) → Hub API

```mermaid
flowchart LR
  B[Browser EventSource] -- "h2 over TLS" --> T[Traefik v3.6.0<br/>router holocene-web<br/>middleware google-auth plugin]
  T -- "HTTP/1.1" --> N[holocene-web: next start 15.0.0<br/>rewrite /api/modules/* → host.docker.internal:4000<br/>compression middleware + http-proxy]
  N -- "HTTP/1.1" --> F[holocene-api: Fastify 5.8.5 on Node 26<br/>/api/modules/hub/stream]
  F -- "fetch (undici) to 127.0.0.1:8794" --> H[Hub API node:http on Node 24<br/>GET /stream]
```

### 2.1 What each hop does with a long-lived `text/event-stream` (verified)

| Hop | Buffering or flush | Timeout | Disconnect | Evidence |
|---|---|---|---|---|
| Hub `GET /stream` | writes each frame at once. Its headers are `Content-Type: text/event-stream`, `Cache-Control: no-store`, `X-Accel-Buffering: no` | a `: keepalive` comment after 15 s of silence (`api.stream_keepalive_s: 15`) on one unref'd interval per connection; a client more than 8 MiB behind is dropped | the sink's `close` detaches it | `tools/hub-api/stream.mjs:22-31,59-65,73-78`; `tools/ci/policy.json` `api.stream_keepalive_s`; contract `docs/hub-api-contract.md:289-291` |
| Holocene API `fetch` to the hub | undici streams the body | **undici `bodyTimeout` defaults to 300 s**, measured between body chunks, and `headersTimeout` to 300 s. The hub's 15 s keepalive keeps both alive | `AbortController` aborts the upstream | undici `docs/api/Client.md` ("Monitors the time between consecutive body chunks"); `candybar.ts:1376-1389` |
| Fastify route | `return reply.send(passThrough)` pipes chunks as they arrive. Fastify adds no compression (none is registered in `server.ts`) | Fastify defaults: no connection or request timeout on the response | **use `reply.raw.on('close')`** (ServerResponse "close" means completed *or* "underlying connection was terminated prematurely"). Since Node 16, `request.raw` "close" fires when the *request* completes, which for a GET is immediate. Fastify's guide still shows `request.raw.on('close')` plus the deprecated `aborted` | `candybar.ts:1378-1381,1354`; Node 24 http docs; fastify.dev "Detecting When Clients Abort" |
| Next 15.0.0 `next start` rewrite | **The compression middleware runs on every response, proxied rewrites included.** It treats `text/event-stream` as compressible (`^text\/`) and would gzip-buffer the stream **unless `Cache-Control` contains `no-transform`** | **the rewrite proxy has a 30 s `proxyTimeout`**, a socket-inactivity timeout from http-proxy, configurable through `experimental.proxyTimeout` | Next listens on `res` "close" and destroys `proxyReq`/`proxyRes` | `next/dist/server/lib/router-server.js:62-63,144-146,279`; `next/dist/server/lib/router-utils/proxy-request.js:33,40-50`; `next/dist/compiled/compression/index.js` (`shouldTransform`, `^text\/`) |
| Traefik v3.6.0 (Go 1.24.10) | Go's `ReverseProxy.flushInterval` returns −1, an immediate flush, for `text/event-stream` and for `ContentLength == -1`. Traefik's docs say "The FlushInterval is ignored when ReverseProxy recognizes a response as a streaming response" | entry point `respondingTimeouts`: `readTimeout` 60 s (request only), `writeTimeout` 0, `idleTimeout` 180 s | n/a | `go1.24.10 src/net/http/httputil/reverseproxy.go:596-611`; doc.traefik.io load-balancing and entry-point references; `docker exec traefik traefik version` |
| Traefik google-auth plugin | passes `http.ResponseWriter` through unwrapped, so `http.Flusher` survives | n/a | n/a | `traefik-data/plugins-local/.../google-oidc-auth-middleware/oidc.go:227` |
| Browser | over h2, streams are negotiated. MDN gives the default as 100; Traefik's `http2.maxConcurrentStreams` defaults to 250. Over HTTP/1.1 the browser allows **6 SSE connections per browser and domain, across all tabs** | WHATWG: a status other than 200, or a Content-Type other than `text/event-stream`, makes the browser "fail the connection" and it "does not attempt to reconnect" | it sends `Last-Event-ID` on its own reconnects; `retry:` sets the reconnect delay | MDN EventSource; html.spec.whatwg.org server-sent-events |

### 2.2 Gotchas the v1c relay must handle

1. **`no-transform` is load-bearing.** Holocene's `streamHeaders` sets `Cache-Control: no-cache, no-transform` and
   `X-Accel-Buffering: no` (`apps/api/src/event-stream.ts:19-22`). The `no-transform` is what turns off Next's gzip on the
   rewritten stream. The hub's own `Cache-Control: no-store` does **not** carry `no-transform`, so the relay must set its own
   headers. Passing the hub's headers through would gzip-buffer the stream. `X-Accel-Buffering` is nginx-only: Traefik ignores
   it, and it does no harm.
2. **The 30 s rewrite timeout.** Candybar's `withPings` sends an id-less `event: ping` between whole frames after 15 s of
   silence (`candybar.ts:875-919`; `STREAM_PING_MS = 15_000` at `:878`). The hub's own 15 s keepalive is already enough, but
   keep `withPings`. It also covers a stalled upstream, and because a ping has no id it never moves `Last-Event-ID`.
3. **The page owns recovery.** A 502 from the relay (`candybar.ts:1390-1402`) makes the browser's EventSource fail for good,
   per WHATWG. The page must reconnect by itself with `?after=<last id>`, since EventSource cannot set headers. The relay takes
   the `last-event-id` header first and falls back to `after` (`candybar.ts:1373-1375`). It forwards only `^[\w-]{1,64}$`, which
   hub ids (`^[0-9a-f]{12}-[0-9]+$`, `stream.mjs:29`) satisfy. After a hub `reset` frame the page must refetch `/history`
   (v1b AD-43).
4. **One upstream connection per viewer**, and every connection is aborted in `preClose` (`candybar.ts:1365-1368`). There is a
   10 s connect timeout (`STREAM_CONNECT_TIMEOUT_MS`, `candybar.ts:874,1382`).
5. **Raw pipe, not `@fastify/sse`, for a relay.** `@fastify/sse` (`reply.sse.send/stream/keepAlive/onClose/lastEventId`, with
   `heartbeatInterval` defaulting to 30 s) re-serialises messages. The Candybar relay pipes the hub's bytes unchanged, so ids,
   `retry: 3000`, keepalives and `reset` all reach the browser as the hub wrote them.
6. **Never add Traefik `compress` or `buffering` to the holocene-web router.** Traefik `compress` excludes only
   `application/grpc` by default (`pkg/middlewares/compress/compress.go:51`), so it would compress SSE. `buffering` buffers whole
   responses unless `disableResponseBuffer: true` is set; the docs name SSE explicitly. Today the router has only
   `google-auth@file` (`33god-platform/compose.yaml:228`).
7. **HTTP/2 at the edge is what makes several streams per page safe.** The Candybar page already holds two EventSources
   (`app/candybar/task-stream.ts:15`, `schedule-stream.ts:67`), and a hub page adds a third. Over HTTP/1.1 the browser's limit of
   6 per browser and domain would starve other tabs.
8. **Undici's 300 s `bodyTimeout`** would kill a relay whose upstream went silent for 5 minutes. The hub's 15 s keepalive
   (AD-43) is the contract that prevents it. Name that dependency in the spine.

---

## 3. Capacity math: the formulas, verified

Notation: λ is the arrival rate; h = E[S] is the mean hold; c is the number of servers; E = λ·h is the offered load in erlangs;
ρ = E/c.

### 3.1 Erlang B and Erlang C (M/M/c), numerically stable form

- Erlang B recursion (Wikipedia "Erlang (unit)"): `B(E,0) = 1`; `B(E,j) = E·B(E,j−1) / (j + E·B(E,j−1))` for j = 1..c. The
  inverse form `1/B(E,j) = 1 + (j/E)·1/B(E,j−1)` is also stable.
- Erlang C from B: **`P_w = C(c,E) = c·B(E,c) / (c − E·(1 − B(E,c)))`, valid only for 0 ≤ E < c.** It equals Wikipedia's
  `P_w = (E^c/c!)·(c/(c−E)) / (Σ_{i<c} E^i/i! + (E^c/c!)·(c/(c−E)))`, but it has no factorials or powers, so it cannot overflow.
- Mean wait: **`Wq = P_w·h / (c − E)`**, which is the same as `C/(cμ − λ)`. Wikipedia M/M/c gives `Wq = π0·ρ·(cρ)^c / (λ(1−ρ)²c!)`.
  I measured the two forms agreeing to 6 decimals on 3 cases.
- Wait distribution (FCFS): `P(Wq > t) = P_w·exp(−(c−E)·t/h)`; `E[Wq | Wq > 0] = h/(c−E)`. The p-quantile is
  `t_p = 0 if P_w ≤ 1−p, else (h/(c−E))·ln(P_w/(1−p))`. This gives a modelled p95 next to the measured p95 that FR-19 asks for.
- **Stability: ρ = E/c < 1.** When **E ≥ c**, the steady state does not exist. Report `stable: false`, `wq_ms: null`,
  `p_wait: 1`, the reason ("offered load E ≥ c servers") and the smallest stable size `c_min = floor(E) + 1`. Never report a
  number or Infinity. The replay still gives finite numbers for the window. Label them `transient`: they grow with the window
  and are not a steady-state mean.
- Test vectors (closed form, exact): **E = 1.2, c = 2 → B = 0.72/2.92, P_w = 0.45 exactly, Wq = 0.5625·h**. E = 0.5, c = 1
  → P_w = 0.5, Wq = h (M/M/1). λ = 1.9, h = 1, c = 2 → Wq = 9.256410 (Wikipedia's π0 form).
- The addendum's form `Wq = P_w·h/(c − E)` (`addendum.md:188`) is **correct**.
- Source caution: the addendum's own source `MMNM_IAO.pdf`, in its Appendix A remark, prints the Erlang-B recursion as
  `E1,0 = 0` with a fixed per-agent ρ = λ/(nμ). As printed it returns 0 forever, and it is wrong for n > 1. Use Wikipedia's
  recursion above.

### 3.2 Allen-Cunneen (two-moment G/G/c)

- `Wq(G/G/c) ≈ ((Ca² + Cs²)/2)·Wq(M/M/c)`, with Ca² = Var[interarrival]/E[interarrival]² and Cs² = Var[S]/E[S]² (use n−1
  variance).
- Exact for M/G/1, because it reduces to Pollaczek-Khinchine with Ca² = 1. With Ca² = 1 it is the Lee-Longton (1959) M/G/k
  factor `(C²+1)/2` (Wikipedia "M/G/k queue"). Whitt calls it "usually an excellent approximation". Gupta, Harchol-Balter, Dai
  and Zwart (2009) proved that "no approximation using only the first two moments can be accurate in all cases". The G/G/1 case
  is Kingman's formula, "very accurate … close to saturation" (Wikipedia).
- Measured with the replay in section 4, on Poisson arrivals with deterministic holds (Cs² = 0) over 400k arrivals: M/D/2 at
  E = 1.2 gives a replay of 2.920 against Allen-Cunneen's 2.813 (−4 %). M/D/3 at E = 2.4 gives 5.404 against 5.393. M/D/1 gives
  5.014 against 5.000 (exact).
- **The (Ca²+Cs²)/2 factor is the same at c and c+1, so it does not change the ratio Wq(c)/Wq(c+1).** It scales the savings in
  absolute terms only.
- The addendum's `arxiv.org/abs/2504.18705` (Bournassenko, 2025, "On Queueing Theory for Large-Scale CI/CD Pipelines
  Optimization") **uses only M/M/c**. It supports neither the Allen-Cunneen claim nor the Erlang A claim. Replace it in the
  spine's sources with Wikipedia M/G/k, Kingman's formula and Whitt (1993), "Approximations for the GI/G/m queue".

### 3.3 Erlang A (M/M/n+M, abandonment), and why it does not fit here

- Source: Mandelbaum and Zeltyn (2005), "The Palm/Erlang-A Queue" (the addendum's MMNM_IAO.pdf). Patience is exponential with
  mean 1/θ, and the model is "always stable". Eq. (4.1): **`P{Ab} = θ·E[W]`**, from the balance θ·E[Q] = λ·P{Ab} and
  Little's law. Eq. (A.1):
  `P{W>0} = A(nμ/θ, λ/θ)·E1,n / (1 + (A(nμ/θ, λ/θ) − 1)·E1,n)`. Eq. (A.2): `P[Ab|W>0] = 1/(ρ·A(nμ/θ, λ/θ)) + 1 − 1/ρ`.
  Eq. (A.3): `E[W|W>0] = (1/θ)·(A.2)`. Here `A(x,y) = (x·e^y/y^x)·γ(x,y)`, where γ is the lower incomplete gamma function and
  E1,n is Erlang B.
- It needs no library: a birth-death chain truncated where its terms fall below 1e-12 (birth λ, death `min(k,n)μ + max(k−n,0)θ`)
  gives the same numbers without an incomplete-gamma function. θ̂ = P̂{Ab}/Ê[W] (from eq. 4.1), with W measured over all
  arrivals.
- **Mismatch:** hub patience is **deterministic and logged**. Every request carries `deadline_at`; a deploy wait ends 2 min
  before its job timeout (`policy.json` `queue.wait_margin_min: 2`); a Lease waits for its `--wait`. That is M/M/n+D, not
  M/M/n+M. Erlang A's exponential patience gives the wrong shape. The trace replay in section 4 uses each request's actual
  `deadline_at`, so it models abandonment exactly. **Recommendation:** do not ship Erlang A as a number in v1c. When P̂{Ab} is
  above a policy threshold (suggested 10 %), raise the flag "abandonment is high: Erlang C overstates the wait", and let the
  replay carry the figure. This diverges from addendum C (`addendum.md:191`, "use it once timeouts are frequent").

### 3.4 The PRD's UJ-4 example is not internally consistent

For M/M/c, and for Allen-Cunneen with the same Ca² and Cs² at both sizes, **Wq(2)/Wq(3) ≥ about 7.17 at every ρ**. The minimum
falls near ρ = 0.6. A scan from ρ = 0.1 to 0.95 gave ratios from 24.2 down to 7.17 and back up to 25.6. UJ-4 says "9 minutes
now and about 1.5 minutes with one more" (`prd.md:64`), a ratio of 6, which no 2→3 phone Pool can produce. On top of that,
212 holds in 14 days is 106 a week, and (9 − 1.5) × 106 = 13.25 h/week, not "roughly 4 hours". 4 h/week implies 32 arrivals a
week. The numbers only fit if most of the demand is pinned to the S26, which is the case the M/G/c model cannot represent. Treat
UJ-4 as illustration. **It must not become a test oracle.** The FR-19 fixtures should use the exact vectors in 3.1 and replay
traces computed by hand.

---

## 4. What the Event Log actually holds (live, read-only)

`~/.local/state/mobile-deploy-hub/events/2026-11.jsonl`: 3,661 lines, 1.75 MB, from 2026-11-24T02:08Z to 2026-11-28T20:42Z
(about 760 events a day, or about 23k events and 10 MB a month). Fields on hold events: `ts, host, host_id, hub_version, event,
lock, hold_kind, claimant{kind,holder,repo,run,attempt,job}, lease_id, for_ms, expires_at, deadline_at, waited_ms, held_ms,
reason, last_alive_at`, plus `resource` (2,344 lines), `pool`/`request` (**2 lines, both emulator**), `delivery`, `eta` and
`run_key`/`grace_*` on Reservations.

| Demand class | Count | Hold (mean / p50 / p95) | Wait | Comment |
|---|---|---|---|---|
| `adb` (S26) deploy `plan` Job Holds | 158 | 61.0 s / 0.3 s / 181 s | deploy acquires on `adb`, 305 in all: mean 27.7 s, p95 150.7 s, max 701 s | pinned |
| `adb` deploy `android` Job Holds | 147 | 12.1 s / 3.3 s / 30.8 s | 1 of 148 timed out (`delivery-pending`, waited 611 s) | pinned |
| `adb` Reservations (deploy android) | 147 | span 707.7 s / 442.8 s / 1505 s | n/a | the grace "vacations" |
| `adb` hub-job (catch-up) | 452 | 20.7 s / 20.5 s / 20.9 s | 81 of 533 timed out (15 %) | excluded from λ, but they occupy the S26 |
| `s24` agent Leases | 57 | 172 s / 16 s / 1374 s | mean 0.2 s, max 8 s | **taken by name**: 56 `request` events carry `lock: s24` and none carries `pool` |
| `phone` Pool requests (`pool: "phone"`) | **0** | n/a | n/a | the only flexible phone demand is none |

**Today, an honest phone-Pool estimate reads "no flexible demand in the window: one more phone saves 0 for it".** All S26 demand
is pinned (deploy targets, catch-up). Pool tagging works: `poolRequest` writes `pool` and `request` on `request` and `acquire`
(`tools/ci/lib/lock.mjs:1201-1212,1762-1764`). Nobody has used the `phone` word since v1b. Holocene's panel must show the pinned
share (FR-19, third bullet) as the headline, not as a footnote.

---

## 5. The trace replay: one deterministic, testable method

### 5.1 Recommended: bounded trace replay (BTR)

**Inputs, per Pool P and window W** (both hosts, read through the v1b replicas, ordered per host by month and offset; AD-40):

- **Requests** inside W, plus a warm-up of 24 h before W so the servers start in a real state. Each request has an arrival
  `a` (the `request` ts; for a Pool request, `pool.since`, which `waited_ms` already uses at `lock.mjs:1763`), a target that is
  either *flexible* (`pool == P`) or *pinned* (`lock == member m`), and a patience `d = deadline_at − a`. Its outcome is
  *served* (with `held_ms` from the matching `release`, `reclaim` or `force-release`; a `reclaim` is cut back to
  `last_alive_at` exactly as `pastHolds` does in `tools/ci/lib/eta.mjs:41-58`), *abandoned* (`timeout`, `cancel`, `prune`, or a
  pending delivery) or *censored* (still waiting at the end of W).
- **Fixed blocks** on a member, placed at their logged times: hub-job attempts, internal locks and long administrative holds.
  These are excluded from λ, as FR-19 requires (`prd.md:325`), but they still occupy the device. Also the `idle_while_reserved`
  spans that the v1b fold already computes (`tools/registry/history.mjs:211-216`; `UTILISATION_CLASSES`). Those are the grace
  vacations.
- **Servers:** the Pool's live members in `acquirePool` member order, plus one hypothetical member appended last for c+1. The
  new member has no pinned demand and no blocks.

**Replay (one pass, O(N·c)):** walk the requests in arrival order. Break ties by host rank, then month, then offset. Keep
`freeAt[k]` for each server.

1. A pinned request takes its own member k. A flexible request takes the member with the smallest `freeAt`, and on a tie the
   first in member order. This is exactly FIFO per lock with Pool tickets in every member queue (AD-33), because hold times are
   known in advance.
2. `start = max(a, freeAt[k])`, pushed past any fixed block on k that `[start, start+s)` would overlap. Holds are not preempted.
3. If `start > a + d`, the request abandons: its wait is `d` and it books nothing. Otherwise its wait is `start − a` and
   `freeAt[k] = start + s`.
4. A request that never held in reality but is served in the replay (for example a timeout at c that is served at c+1) gets an
   imputed `s`: the scenario's quantile of the served holds of the same class, using `percentile` from `eta.mjs:25`, the one
   percentile function.

Outputs, for c and c+1: the mean wait, p95 (with `eta.mjs` `percentile`), P(wait > 0), the abandoned count and the total
waiting time. **Weekly savings = (Σwait(c) − Σwait(c+1)) / weeks(W)**, computed directly from the two replays. This replaces the
`(Wq(c) − Wq(c+1)) × arrivals` formula in addendum B.9 (`addendum.md:134`), which double-counts when demand is mixed or
abandons.

**Range (deterministic, no random generator):** run the replay on these traces:

- **Scenarios:**
  - *optimistic*: imputed holds at p25, no grace blocks, abandoners leave at their logged deadline;
  - *pessimistic*: imputed holds at p75, the logged grace blocks kept, abandoners wait until served (no patience).
- **Sampling:** the full trace plus every leave-one-day-out trace (a jackknife over the D ≤ 30 days of W).
- The reported range at each c is `[min over the traces of optimistic, max over the traces of pessimistic]`.
- The savings range is the min and max of the *paired* differences (same trace and same scenario at c and c+1).

That is at most 2 × 31 × 2 = 124 replays.

**Fidelity check (honesty):** also report `replay(c, full trace, point scenario) / measured mean wait`. If the ratio falls
outside [0.5, 2], flag "model mismatch". Lock polling, holders not asking and cross-host lag are not modelled, and they show up
here. SM-5 (`prd.md:490`) later checks this range against the measured wait after a Resource is added.

**The modelled number (≥ 20 holds):** compute Erlang C with Allen-Cunneen on the **flexible demand only**, and show it only when
pinned demand is under a policy share (suggested 20 %) or the Pool is purely flexible, like the emulator Pool. Otherwise label it
"flexible-only approximation", with BTR as the headline. Use `queue.eta_low_data_min_holds: 20` as the one low-data threshold
(`policy.json`; PRD glossary "Low data", `prd.md:86`).

### 5.2 Why this method and not the others

- **A seeded bootstrap** (day blocks) is deterministic only given a random generator and a seed contract. Its percentile
  intervals are unreliable at n < 20, the low-data case where the replay is required. A jackknife plus scenario bounds needs no
  generator, is wider in the honest direction, and is easy to verify by hand.
- **Erlang A** assumes the wrong patience law (3.3).
- **Pure M/G/c** cannot represent a Pool with pinned members (`addendum.md:137` already says so).

### 5.3 Tests that pin it

- **Property test (measured):** on a synthetic Poisson trace with 400k exponential holds, replay(c) matched Erlang C at
  E = 1.2/c = 2 (5.633 against 5.625, P_w 0.451 against 0.450), at E = 0.5/c = 1 (10.010 against 10.000) and at E = 2.4/c = 3
  (10.33 against 10.79). Assert a tolerance of 5 % at ρ ≤ 0.8 with a fixed generator, written as a test fixture. The library
  itself has no random generator.
- Hand traces covering:
  - pinned-only (savings 0 at c+1);
  - a flexible request drawn off the S26;
  - an abandonment that turns into a service at c+1 (imputation);
  - a grace block pushing a start;
  - ties broken by host and offset;
  - warm-up carry-over;
  - E ≥ c, which must give `stable: false` and transient replay numbers.

---

## 6. Is a library needed, and what does it cost?

- **No library.** Erlang B and C take about 5 lines (a loop). Allen-Cunneen is a multiplication. The replay is a `Float64Array`
  of free times and one sort of `Float64Array` for p95. Erlang A, if ever wanted, is a truncated birth-death sum. All of this is
  Node 24 ESM `.mjs`, as NFR-4 and the repo `CLAUDE.md` require.
- **Measured cost on big-chungus (Node 24.6.0):**

  | Work | Time |
  |---|---|
  | 1e6 Erlang C evaluations | 8.7 ms |
  | Parsing the live 1.75 MB month (3,661 lines) | 5.8 ms; a full 10 MB month is about 35 ms |
  | One c/c+1 replay pair at N = 1k / 3k / 10k / 30k requests | 0.04 / 0.14 / 1.03 / 3.55 ms |
  | The full BTR range (124 replays) at N = 1k / 3k / 10k / 30k | 5.5 / 9.3 / 66 / 232 ms |
  | Spawning one `node:worker_threads` worker, before any hub module loads | about 15 ms |

- **Placement:** realistic N is about 6k requests a month across all locks (956 in the 4.8 days observed). So BTR fits on the
  request path well within AD-44's 200 ms, *if it is memoized*. Cache the folded traces like `/utilisation` does:
  `createUtilisation`/`refreshSource` keep a per-host `{month, offset}` position and fold only the bytes appended since, in
  256 KiB chunks (`tools/hub-api/utilisation.mjs:1-8,22,50-56`). Key each result by (Pool, window, fold positions).
- The existing workers spawn per call (`observeOffThread` creates a new Worker for each gather, `tools/device/observe-thread.mjs:70-75`).
  At about 15 ms or more per spawn, a worker costs more than the work at real sizes. Move BTR off-thread only above a request
  cap; a 30k-request fixture asserting under 200 ms would decide it.
- **No new clock:** never recompute on a timer. AD-19's conformance test allows `setInterval` only in `stream.mjs`,
  `hub-client.mjs` and `lock.mjs` (`tools/clock.test.mjs:97`).

---

## 7. Pitfalls to name in the spine

1. **Pinned versus flexible demand.** The phone Pool with a pinned S26 is not M/G/c. Only `pool`-tagged requests can move to a
   new member. Today's flexible share is 0 (section 4).
2. **Excluded is not absent.** Hub-job attempts are left out of λ (FR-19), but the catch-up's roughly 94 S26 holds a day (452 in
   4.8 days, about 20 s each) still block the device. Replay them as fixed blocks, or the replay understates waits at c.
3. **Grace idling acts as server vacations.** A first-in-line Reservation can idle a free device for up to `grace_min: 10`
   (v1a AD-6 and AD-7; `policy.json` `queue.grace_min`). Allen-Cunneen ignores this and understates; the replay carries it as
   blocks.
4. **Abandonment biases the estimate both ways.** Timeouts truncate the measured waits, which biases them low, and they remove
   load, which biases the model high. Patience here is deterministic, so use the logged `deadline_at`.
5. **Unlogged demand.** A `waitMs: 0` try "writes an event only when it acquires" (v1a AD-6, spine lines 145-148). Failed tries
   are invisible, so λ is undercounted exactly when the device is busy. State it as a known bias, or log `try-busy` (an additive
   event).
6. **Non-stationary λ.** A 14-day average λ fed into Erlang C understates peak waits, because Wq is convex in λ. The replay keeps
   the real timing; the modelled number should say "averaged over the window".
7. **Correlated arrivals.** Deploy trains (Tower, then GIB, then Gruvato) and agent retries make arrivals bursty: Ca² > 1, and
   the arrival process is not a renewal process.
8. **Reclaims.** Cut `held_ms` back to `last_alive_at` (FR-17; `eta.mjs:51-54`) so dead holders do not inflate service times.
9. **Censoring at the window edges.** Use a warm-up for holds that started before W. A request still waiting at the end of W
   counts its wait so far, flagged as censored.
10. **Small c.** The phone Pool has 2 members, the emulator Pool 2 (up to 8) and `ios-lane` 1. At these sizes the
    approximations are weakest; the addendum marks its own small-c guidance as judgment, not a sourced rule (`addendum.md:205`).

---

## 8. Divergences and contradictions found

| # | What | Where | Severity |
|---|---|---|---|
| D1 | The contract's Reserved row calls `/capacity` "the Capacity Estimate (**how many Leases a Pool can take now**)". The PRD defines the Capacity Estimate as "the mean wait at its current size and at one more Resource, from the Event Log". v1c must add `/capacity` with the PRD meaning, and the Reserved row's wording should be corrected in the same additive change | `docs/hub-api-contract.md:57` versus `prd.md:88`, FR-19 `prd.md:313-325` | medium |
| D2 | The UJ-4 numbers (9 → 1.5 min, 4 h/week, 212 holds) are impossible under M/M/c or Allen-Cunneen at 2 → 3 phones, and inconsistent with each other | `prd.md:64` | low; illustration only, but must not become an oracle |
| D3 | Addendum C prescribes Erlang A once timeouts are frequent; hub patience is deterministic (`deadline_at`), so the exponential-patience model does not apply | `addendum.md:191` | medium; the spine decides |
| D4 | The savings formula `(Wq(c) − Wq(c+1)) × arrivals per week` is wrong for mixed pinned/flexible demand and for abandonment; use replayed total waiting | `addendum.md:134` | medium |
| D5 | Source `arxiv.org/abs/2504.18705` is M/M/c only, and `MMNM_IAO.pdf` misprints the Erlang-B recursion | `addendum.md:196-197` | low |
| D6 | The holocene-api runtime floats on the mise `latest` symlink (now Node 26.13.0). The hub pins an exact 24.15.0 path. The two Node services in the v1c chain are on different majors | `holocene-api.service` ExecStart; `mobile-deploy-hub-api.service` ExecStart | low |
| D7 | Holocene web is pinned to `next 15.0.0`, which is inside CVE-2025-66478 (fixed in 15.0.5). v1c adds a page to that app. Raising the pin is a one-line Holocene chore outside v1c's design, but the spine's Stack table should not record 15.0.0 as "current" | `apps/web/package.json:25` | Holocene-side, factual |
| D8 | `holocene/.mise/scripts/deploy.sh` says the web container comes from `33god-platform/compose.yaml`, and the live container confirms it. Holocene's own `compose.yml` is a copy that can drift | `deploy.sh:56`; `docker inspect holocene-web` labels | low |

---

## 9. Recommendations for the v1c spine

1. **Stack table.** Record the hub at Node 24, as built and running (24.15.0). Record Holocene's API at Node 26 (Active LTS) and
   web at Node 22. Record Fastify 5.8.5, @fastify/sse 0.6.0, Next 15.0.0 with the CVE note, React 18.3.1 declared but vendored
   19 RC in the App Router, TypeScript 5.9.3, pnpm 10.0.0 and `node:test`. Do not write versions the code does not run.
2. **The relay AD** should copy `candybar.ts:1369-1406` verbatim in shape:
   - `streamHeaders` (`no-cache, no-transform`) plus `text/event-stream; charset=utf-8`;
   - `Last-Event-ID` from the header, then `?after`, validated `^[\w-]{1,64}$`;
   - one `AbortController` per viewer, aborted on `reply.raw` "close" and in `preClose`;
   - a 10 s connect timeout and a 502 with the reason;
   - `withPings` at 15 s.

   Name these facts in the rule: `no-transform` turns off Next's gzip; the rewrite proxy times out after 30 s idle; undici's
   `bodyTimeout` is 300 s; WHATWG fails EventSource for good on a non-200, so the page reconnects by itself. Forbid Traefik
   `compress` and `buffering` on the holocene-web router.
3. **Capacity AD:**
   - BTR is the always-on method for both c and c+1;
   - Erlang C with Allen-Cunneen is the modelled number, shown only at ≥ 20 holds and a low pinned share;
   - no Erlang A number, only an abandonment flag;
   - E ≥ c reports `stable: false` plus `c_min`;
   - savings come from replayed total waiting;
   - every answer carries `{n_holds, window, rho, pinned_share, method, low_data, fidelity, scenario_bounds}` (FR-19, FR-27).
4. **One owner for the math.** Put it in a pure `tools/ci/lib/capacity.mjs` (no I/O, no clock, the `eta.mjs` style), reusing
   `percentile` from `eta.mjs`. The fold and cache live next to `tools/hub-api/utilisation.mjs`, using the same per-host position
   cache, and `/capacity` is a new route row in `routes.mjs` and the contract. Do not write a second percentile, fold or event
   reader.
5. **Tests:** the closed-form vectors from 3.1, the Erlang C convergence property, the hand traces from 5.3, and a
   30k-request timing fixture against AD-44's 200 ms.
6. **Panel honesty (FR-27, SM-C3):**
   - show the pinned share and "no flexible demand" first;
   - never hide `low_data`;
   - show the fidelity ratio;
   - label transient numbers when E ≥ c.
7. **Optional additive event** `try-busy`, so failed `waitMs: 0` tries count toward λ (pitfall 5). Defer it if the spine wants
   v1c to stay read-only on the log.

## Sources

- Node.js release schedule: https://github.com/nodejs/Release (schedule.json) and https://endoflife.date/nodejs
- Corepack distribution range: https://github.com/nodejs/corepack
- Next.js: https://endoflife.date/nextjs, https://nextjs.org/blog/CVE-2025-66478, https://nextjs.org/docs/app/api-reference/config/next-config-js/rewrites; the installed source of next@15.0.0 (`dist/server/lib/router-utils/proxy-request.js`, `dist/server/lib/router-server.js`, `dist/compiled/compression`)
- React, pnpm, TypeScript, Fastify, @fastify/sse, turbo, tsx: https://endoflife.date/react, https://endoflife.date/pnpm, the npm registry, https://fastify.dev/docs/latest/Reference/LTS/
- @fastify/sse: https://github.com/fastify/sse
- Fastify Reply and client abort: https://fastify.dev/docs/latest/Reference/Reply/, https://fastify.dev/docs/latest/Guides/Detecting-When-Clients-Abort/
- Node http (`close` events, timeouts): https://nodejs.org/docs/latest-v24.x/api/http.html
- undici timeouts: https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md
- Traefik: https://doc.traefik.io/traefik/reference/routing-configuration/http/load-balancing/service/, https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/, https://doc.traefik.io/traefik/reference/routing-configuration/http/middlewares/buffering/, https://doc.traefik.io/traefik/reference/routing-configuration/http/middlewares/compress/, https://github.com/traefik/traefik/blob/v3.6/pkg/middlewares/compress/compress.go
- Go ReverseProxy: https://github.com/golang/go/blob/go1.24.10/src/net/http/httputil/reverseproxy.go
- SSE: https://html.spec.whatwg.org/multipage/server-sent-events.html, https://developer.mozilla.org/en-US/docs/Web/API/EventSource
- Queueing: https://en.wikipedia.org/wiki/M/M/c_queue, https://en.wikipedia.org/wiki/Erlang_(unit), https://en.wikipedia.org/wiki/M/G/k_queue, https://en.wikipedia.org/wiki/Kingman%27s_formula, Mandelbaum and Zeltyn (2005) https://aviman.technion.ac.il/files/References/MMNM_IAO.pdf, https://arxiv.org/abs/2504.18705
