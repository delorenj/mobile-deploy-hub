# Sweep: Holocene as the Control Surface's home (v1c)

Read-only brownfield sweep of `~/code/33GOD/holocene` (abbreviated `H/`) for the v1c Control Surface (FR-24 to FR-28) and the hub side it consumes (FR-19, FR-20). Holocene HEAD at the time: `ed93743` (2026-11-28). Hub repo is `M/` (`~/code/mobile-deploy-hub`). This sweep updates the v1b one (`../../architecture-mobile-deploy-hub-v1b-2026-11-24/reviews/sweep-holocene-and-tech.md`), whose line numbers into `candybar.ts` are now stale (the file grew from about 1,125 to 1,407 lines). New facts are marked **NEW**.

Evidence is `path:line`. Line numbers come from `Read` or `cat -n` on single files.

---

## 0. Headline findings

1. **The hub's `: keepalive` comment can starve Holocene's browser watchdog.** Holocene's relay helper `withPings` injects `event: ping` only after 15 s with no upstream bytes. The Hub API's keepalive is a comment, which is also upstream bytes, sent after 15 s of silence (contract:291). So on an idle hub the relay forwards the comment, resets its quiet timer, and rarely pings. `EventSource` dispatches no event for a comment, so the page's 45 s silence watchdog fires and reconnects about every 45 s. Nothing is lost, because the reconnect resumes by id, but the source strip flaps to "reconnecting". (H/apps/api/src/candybar.ts:885-903; H/apps/web/app/candybar/schedule-stream.ts:21, 40-43, 92; M/docs/hub-api-contract.md:291.) **NEW**
2. **The Next.js rewrite kills any proxied response after 30 s without bytes.** That applies to POSTs as well as streams. Next 15.0.0's `proxyRequest` uses `proxyTimeout: proxyTimeout || 30000` (H/apps/web/node_modules/next/dist/server/lib/router-utils/proxy-request.js:33), and `next.config.mjs` sets no `experimental.proxyTimeout`. Two hub writes send no bytes until they finish: `POST /leases` with `wait_ms`, and an emulator take, which boots for minutes (contract:548, 554). Through `/api/modules/*` the browser call is cut at 30 s. The browser socket closing then aborts the hub request, and the hub withdraws the wait (`cancel`, `reason: aborted`) or tears down the boot. **NEW**
3. **Identity: Traefik sets `X-Forwarded-User`, and it reaches the Holocene API.** The google-oidc plugin overwrites the header with the signed-in email (`r.Header.Set("X-Forwarded-User", ac.Email)`, `~/docker/core/traefik/traefik-data/plugins-local/src/github.com/andrewkroh/google-oidc-auth-middleware/oidc.go:226`). Next's bundled http-proxy copies every request header (`setupOutgoing`: `e.headers=n({},r.headers)`, H/apps/web/node_modules/next/dist/compiled/http-proxy/index.js). So a rewritten `/api/modules/*` request arrives at `:4000` carrying it. **Candybar's writes attach no identity at all.** The only Holocene precedent that turns the header into an author is HOLOC-70's signed hop (`H/apps/web/app/api/projects/review-proxy.ts:4-5, 34-35, 57-63`, verified by `H/apps/api/src/reviews.ts:31-43`). **NEW**
4. **`actor.via: 'control-surface'` already exists in the hub code, but the contract document does not mention it.** `ACTOR_VIA = ['cli', 'api', 'host-agent', 'control-surface']` (M/tools/ci/lib/lock.mjs:192), and `checkActor` refuses any other `via` (lock.mjs:195-202). A grep of `M/docs/hub-api-contract.md` finds no `control-surface`. The v1b spine names it (v1b ARCHITECTURE-SPINE.md:311, 439). **NEW**
5. **`/api/modules/hub` is taken** by Holocene's agents, projects and voices hub, and so is the `app/hub/` directory (the shared shell). The deploy workflow's post-deploy check also curls `/api/modules/hub/agents` (H/.github/workflows/deploy.yml:191-192). The contract's non-binding proposal of module id `mobile-deploy-hub` and env var `MOBILE_DEPLOY_HUB_API_URL` (default `http://127.0.0.1:8794`) is free and fits every convention (contract:865). Of the `HUB_*` names, only `HUB_REDIS_URL` is in use (H/apps/api/src/hub.ts:39).
6. **Only the stream-driven half of the Candybar page meets FR-24's 2 s.** Candybar's Definitions tab polls every 15 s (`POLL_MS = 15_000`, candybar-app.tsx:28, 371). Only its Schedule tab is a snapshot plus SSE (schedule-view.tsx:213-238, schedule-sync.ts). "Built like the Candybar page" has to mean the Schedule pattern.
7. **FR-24 asks for "no write actions when unreachable". Candybar does not do this.** Its buttons stay live when Candybar is down; a write then just comes back as a 502. The only gating is per row, on profiles and tasks (`stewardUnavailable`, candybar-model.ts:180-184). This is new page behaviour, not a copy of the template.
8. **FR-25 asks for a form that keeps what was typed. Candybar has no free-text form** (a `<select>` and `window.confirm` only). The nearest precedent is the HOLOC-70 review draft (`H/apps/web/app/projects/review-view.tsx:97-190`).

---

## 1. The Candybar page (`H/apps/web/app/candybar/*`)

### 1.1 Structure

- `page.tsx:1-12`: imports `../hub/hub.css` and `./candybar.css`, sets `metadata.title "Holocene · Candybar"`, and renders `<CandybarApp/>`.
- `candybar-app.tsx` (640 lines) is a `"use client"` component. It wraps itself in `<HubShell current="candybar">` with `<Brand/>`, `<SourceStrip>` and `<ThemeToggle>` (candybar-app.tsx:514-521). The tab, view, sort, group, search, noise and open row live in the URL through `history.replaceState` (L47-84).
- The models are pure and DOM-free, so they can be tested directly: `candybar-model.ts`, `schedule-model.ts`, `schedule-sync.ts`, `action-store.ts`, `row-actions.ts`, `fire-actions.ts`, `cron.ts`, `project-choices.ts`. The views are `schedule-view.tsx`, `action-bar.tsx`, `profile-panel.tsx`, `row-parts.tsx` and `project-picker.tsx`.
- `types.ts:1`: "Payload of /api/modules/candybar/list (apps/api/src/candybar.ts), mirrored by hand like the other surfaces." No package shares types between the API and the web app.

### 1.2 How it consumes the API

- **Reads:**
  - Definitions: `usePoll<CandybarPayload>("/api/modules/candybar/list", 15_000)` (candybar-app.tsx:371). `usePoll` is in `hub/hub-app.tsx:35-63`. It reads once, then every interval (4x the interval when `document.hidden`), and `reload()` re-runs it at once.
  - Schedule: one snapshot, `GET /api/modules/candybar/schedule?from&to` (schedule-view.tsx:214-221), then the stream.
- **Stream client** (`schedule-stream.ts`):
  - `EventSource` on `/api/modules/candybar/schedule/stream?from&to[&after]` (L63-67).
  - The page owns recovery, because "a proxy's 502 stops a browser's own retries" (L1-5). It backs off from 1 s, doubling to 30 s (L35, L52-58).
  - Each reconnect carries `after=<lastEventId>` (L64).
  - `SILENCE_MS = 45_000` (L21): a line that is quiet for 45 s is declared dead and replaced (L40-43). Only named events reset that timer: `open`, `ping` and `STREAM_EVENTS` (L88-105). Comments do not.
  - A frame that does not parse is skipped, "the next absolute-state event repairs the row" (L99-101).
- **Snapshot and stream ordering** (`schedule-sync.ts:4-13, 30-101`):
  - Events heard while a snapshot is in flight are buffered and applied on top of the snapshot that answers. Each event is absolute state.
  - A `reset`, or an event that asks for a refetch, clears the buffer and triggers a fresh snapshot.
  - `bump()` renders once per animation frame, so a minute-boundary burst of 50+ events does not re-render 50 times (schedule-view.tsx:202-209).
- **Event dedupe:** the page keys fires by `candybarId@fireTime` and overwrites them (schedule-model.ts:97-147, `applyEvent`). It does not dedupe by frame id; absolute state makes a duplicate harmless. A hub `event` frame is not absolute (it is one Event Log line), so the hub page must dedupe history on `event_id` (contract:288).
- **Live task moves** (`task-stream.ts:1-34`): an `EventSource` on `/api/modules/candybar/tasks/stream`. Moves that arrive within 250 ms are batched, then `reload()` re-reads the list (candybar-app.tsx:376). This stream comes out of Holocene's own Bloodbank collection, not from Candybar.

### 1.3 Stale, unreachable and last-good-data display

- The API payload carries `source: {name, value: "live"|"stale", ageSeconds, maxSeconds, down?, detail?}` and `generated_at` (candybar.ts:143, 558-566).
- `SourceStrip` renders each source as fresh, stale (`~age`) or down, with a tooltip that gives the detail (hub/ui.tsx:53-69; `Source` type in hub/types.ts:5).
- The page adds the browser-side age, `ageSeconds + sinceSeconds(generated_at, now)` (candybar-app.tsx:467-472).
- If no data was ever read, an empty state shows `"Candybar did not answer: <detail>"` (candybar-app.tsx:482-494).
- If data was read, the lead sentence says "Candybar is not answering. From the last good read: …" (candybar-model.ts:64-67), above `Partial` warnings and an "API: Showing the last good read" line when the Holocene API itself fails (candybar-app.tsx:556-568).
- Partial staleness: `stale: {profiles?, tasks?}` in seconds (candybar.ts:159, 554-557), shown as `staleNote` beside the buttons (candybar-model.ts:336-346).
- The page shows **age** ("2m ago"), not wall-clock time. FR-24 says "shows the time of the last good data"; an age covers it if the spine accepts that.
- A 1 s local tick drives the countdowns and ages (candybar-app.tsx:350-354). The hub needs the same: its stream sends no frame for a change that only time causes (expiry, `stale`, `expected_end`) (contract:294).

### 1.4 Writes, refusals and confirmations

- **Client** (`candybar-api.ts:1-31`): `postAction(id, path, body)` posts JSON to `/api/modules/candybar/<id>/<path>`. It returns `{ok:true, body}` or `{ok:false, status, error, body}`; `status: 0` means a network error.
- **Per-click flow** (`row-actions.ts:53-124`, `runRowAction`):
  1. A busy key per action (`actionStore.begin`, action-store.ts:47-51) means a second click sends nothing.
  2. One state change per candybar at a time.
  3. Confirm with `window.confirm(text)`: `action-bar.tsx:46` `confirm: (t) => window.confirm(t)`; also schedule-view.tsx:275 and systems.tsx.
  4. POST, then a note on the row and a live-region announcement (`Announcer`, action-bar.tsx:32-42, polite or `role="alert"`).
  5. `onChanged()` reloads the list.
- **Refusal display:** `"<Label> failed: <error> (<status>)"`. It is kept 10 s for an error and 30 s otherwise (candybar-model.ts:329-331). A 409 triggers a reload, because "the view is stale" (row-actions.ts:100-105). A steward 409 that names its twin task is shown as information, not failure (L90-99).
- **Off buttons** use `aria-disabled`, not `disabled`, so they keep focus and say why (action-bar.tsx:21-26).
- **No custom confirmation dialog** exists anywhere in Holocene. Radix `@radix-ui/react-dialog` ^1.1.16 is a dependency (apps/web/package.json) and is used only for the nav drawer (hub/hub-navigation.tsx:3, 51-58).
- **Forms that keep typed input:** none in Candybar. `ProjectPicker` is a `<select>` that keeps the current value and shows `Not changed: <error>` (project-picker.tsx:26-36). The HOLOC-70 review keeps a draft in a ref plus state, autosaves it, and keeps it through `conflict` and `saving` states (projects/review-view.tsx:97-190). That is the precedent for FR-25.

---

## 2. `H/apps/api/src/candybar.ts`

### 2.1 Registration, mount and environment

- `export function registerCandybarRoutes(app: FastifyInstance, opts: { fetchImpl?, baseUrl?, pingMs?, registry?, steward? } = {})` (L1131). Every seam is injectable.
- It is wired in `server.ts:62` as `registerCandybarRoutes(app, { steward: stewardFeedOf(eventCollector) })`. All modules register in `server.ts:56-71`: event routes, hook-hub, voice, genesis, wax, transcripts, candybar, project list, agent voices, products, live, avatars, artifacts, reviews, pad activity.
- Mount path: `/api/modules/candybar/...`. The Next rewrite sends every `/api/modules/:path*` to the API (H/apps/web/next.config.mjs:27-30), so a new module needs no rewrite change.
- Upstream URL: `const CANDYBAR_API_URL = (process.env.CANDYBAR_API_URL ?? "https://candybar.delo.sh").replace(/\/$/, "")` (L12). It is not set in the unit or in `.env`, so the default is used.
- Candybar is reached **over the edge by hostname**. `https://candybar.delo.sh/candybars` answered 200 to an unauthenticated curl (Traefik route with no google-auth), and Candybar's API sends no CORS headers (L7-10). The Hub API is different: it is **loopback only** (contract:11), so its default must be a loopback URL, not a hostname.

### 2.2 Timeouts and caches (L13-27, L594)

| Constant | Value | Use |
|---|---|---|
| `SOURCE_TIMEOUT_MS` | 4,000 | every GET (`getJson`, L175-196, `AbortSignal.timeout`) |
| `SCHEDULE_TIMEOUT_MS` | 10,000 | `/schedule` slices |
| `WRITE_TIMEOUT_MS` | 10,000 | every write (`sendJson`, L1016, L1037-1057) |
| `STREAM_CONNECT_TIMEOUT_MS` | 10,000 | stream connect (L874) |
| `LIST_TTL_MS` | 10,000 | list, profiles and tasks caches |
| `LAST_RUN_TTL_MS` | 30,000 | per-row invocation reads |
| `SCHEDULE_TTL_MS` | 120,000 | 25 h window |
| `RUNNER_TTL_MS` | 60,000 | runner reads for stuck detection |
| `STREAM_PING_MS` | 15,000 | relay ping |
| `LAST_RUN_CONCURRENCY` | 8 | worker pool |

- The caches are module globals: `lastGoodList`, `listCache`, `lastGoodProfiles`, `lastGoodTasks` and others (L598-612). `resetCandybarCache()` is exported for tests (L614-625).
- A `generation` counter means a read that began before a write does not repopulate a cache the write invalidated (L611-612, 631-638, 665).
- Concurrent list callers share one upstream read through `inflight ??=` (L1137-1144).
- **Last good data:** `readList` serves `lastGoodList` with `down: error` when the read fails (L649-667). `composePayload` sets `source.value: "stale"`, `ageSeconds` from `listAt`, `down: true` and `detail: "<url>: <error>"` (L558-566).
- Every upstream failure degrades one part; "only a list that never loaded is an empty page" (L583).

### 2.3 Field-by-field validation

- "Allowlists only: nothing the contract does not name reaches the browser" (L205).
- Helpers (L198-202, 339-351):
  - `isRecord`, `str`, `num` (finite), and `stamp`, which drops a timestamp `Date.parse` cannot read so it never throws in `Intl`.
  - `clip` (4,000 characters), `strings` (at most 40 items), `oneOf` (enum), and `slug` (a machine word of at most 32).
- A row missing an identity field is dropped (`projectDefinition`, L209-227). Error text is whitespace-normalised and clipped to 240 (L238-245).
- Upstream errors: `getJson` never assumes JSON; a non-2xx becomes `HTTP <status>: <120-char snippet>` (L183-187). On writes, `problemMessage` takes problem+json `detail`, else `title`, else a snippet (L1023-1035).
- **Hub implication:** a hub `Problem` carries `code`, `reason`, `exit` and extensions such as `rev` and `holder` (contract:477-499). `problemMessage` keeps only the text. A hub module must pass `code`, `reason` and `exit` through (FR-21; FR-25 "shown with its reason"), and `rev` on `HUB_REGISTRY_CONFLICT` so the form can re-read and retry.

### 2.4 Narrow POST proxies (L1159-1307)

- The `write(path, handler)` helper (L1170-1178) gives every route `POST /api/modules/candybar/:id<path>`, `Cache-Control: no-store`, a UUID-checked id (`UUID` regex, L1017) and an object-only body.
- The allowed writes, each one upstream call:

| Route | Body | Upstream call |
|---|---|---|
| `/skip` | `fireTime`, whole minute | `POST /candybars/{id}/skip` |
| `/skip-rest-of-day` | `fireTime`, optional `expectDate` | `POST /candybars/{id}/skip-rest-of-day` |
| `/noise` | `noise: bool` | `PUT` or `DELETE /candybars/{id}/noise` |
| `/enabled` | `enabled: bool` | `POST /candybars/{id}/enabled` |
| `/archived` | `archived: bool` | `POST /candybars/{id}/archived` |
| `/project` | `projectId` | re-resolved against PJangler, then `PUT /candybars/{id}/profile` |
| `/steward` | `action`: enrich, evaluate or fix | `POST /candybars/{id}/steward` |
| `POST /tasks/:taskId/cancel` | none | `POST /steward/tasks/{id}/cancel` |

- `/skip-rest-of-day` refuses with 409 if the zone moved since the page read it.
- The only read proxy is `GET /:id/tasks?limit` (1 to 200).
- A refusal returns `{error, taskId?}` with the upstream status (`refused`, L1162-1165). An unreachable Candybar is 502 `"<baseUrl>: <error>"` (L1055).
- **Actor and identity: none.** `sendJson` sends only `accept` and `content-type` (L1041). Nothing reads `x-forwarded-user`. Candybar records no person for a Holocene click.

### 2.5 SSE relays

- **Upstream relay** `GET /api/modules/candybar/schedule/stream` (L1362-1406):
  - It validates the window. It takes `Last-Event-ID`, or `?after=` when the page reconnects by hand (L1373-1375), and forwards it as a `last-event-id` header only if it matches `/^[\w-]{1,64}$/` (L1387). The hub's ids `^[0-9a-f]{12}-[0-9]+$` pass that test.
  - One upstream `fetch` per viewer, with an `AbortController` that is aborted when the viewer's socket closes (L1376-1381). All open controllers are aborted in `preClose` (L1365-1368).
  - It connects with a 10 s timeout (L1382), reads the upstream reason before aborting on non-2xx, and returns 502 `"<baseUrl>: HTTP <n>: <text>"` (L1396-1402).
  - The body is `reply.send(withPings(Readable.fromWeb(upstream.body), pingMs))`, with `streamHeaders(reply)` (`Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, H/apps/api/src/event-stream.ts:19-22) and `Content-Type: text/event-stream; charset=utf-8`.
- **`withPings(source, intervalMs = 15_000)`** (L885-919):
  - It forwards whole frames only, cut at the last `\n\n`, and resets `quietSince` on every forwarded chunk.
  - Every `intervalMs/3` it writes `event: ping\ndata: {}\n\n` if it has been quiet for `intervalMs` and no partial frame is pending. The ping has no id.
  - Why it exists: "the Next.js rewrite drops a proxied response after 30 s without bytes, silently" (L875-878). This is confirmed by `proxyTimeout || 30000` in Next's `proxy-request.js:33`.
  - **The hub's `: keepalive` comments count as quiet-breaking bytes here** (headline 1).
- **Holocene-owned stream** `GET /api/modules/candybar/tasks/stream` (L1309-1360):
  - The frame id is the collection cursor, validated as `^\d{1,16}$` (L1330). It opens with `retry: 5000` and an `event: ready` frame carrying `{cursor}` (L1357).
  - It pumps `task` frames from the shared event collection and pings every 15 s. Without `steward` it is 503 (L1326). Streams close on `preClose` (L1323-1324).

---

## 3. Navigation and the shell

- `H/apps/web/app/hub/navigation-model.ts:12-31` `NAV_GROUPS`. The `system` group (L24-30) holds `candybar` (`/candybar`), `settings`, `mini`, `hooks` and `legacy (Legacy dashboard)`. The other groups are `workspace` and `media`. `PRODUCT_LINKS` and `PROJECT_LINKS` sit above them (L3-11).
- `NavItem = { id, label, href, icon: IconName }` (L2). `IconName = keyof typeof PATHS` (hub/nav-icons.tsx:25; PATHS L2-24), so a new item needs a new 24x24 line-icon path or must reuse one.
- The test (`navigation-model.test.ts:6`) asserts a fixed href list and unique ids (L11). Add the new href to that list.
- The EXPERIENCE contract fixes the System group's membership in prose ("System contains Candybar, Settings, Mini, Hooks, Legacy", ux-designs/ux-Holocene-2026-11-02/EXPERIENCE.md:16). Adding an item amends that line.
- `HubShell` (hub/hub-shell.tsx:1-13) is a header with a skip link, `<HubNavigation current=…>` and children. `HubNavigation` renders a desktop sidebar plus a Radix modal drawer under 900 px (hub/hub-navigation.tsx:41-60).
- **Adding a page takes:**
  1. `apps/web/app/<route>/page.tsx` importing `../hub/hub.css` and its own CSS.
  2. A client app wrapping `<HubShell current="<id>">`.
  3. A `NAV_GROUPS` entry, plus an icon in PATHS.
  4. The href in the nav test.
  5. A `register<Id>Routes(app, opts)` in `apps/api/src/<id>.ts`, called from `server.ts`.
  6. New test files added to both test scripts (see §6).

---

## 4. Auth and identity

- The edge gate is Traefik `google-auth@file` on the `holocene-web` router (live: `~/code/33GOD/33god-platform/compose.yaml:223-232`; the component-local `H/compose.yml` does not run the live container, AGENTS.md:57-61). The middleware is the google-oidc plugin (`~/docker/core/traefik/traefik-data/dynamic/oidc-auth.yml`). It authorises the domains `acd.consulting` and `delo.sh` and the email `jaradd@gmail.com`.
- **Bypass router** `holocene-hq` (priority 350): `PathPrefix(/hq) || PathPrefix(/_next/static) || Path(/auto/privacy)` with no google-auth (33god-platform/compose.yaml:233-238). `/hq` is a Telegram Mini App gated by `initData` (H/compose.yml:32-39 comments). `/api/modules/*` is not under it, so a Control Surface API call always passes google-auth.
- **Identity header:** `X-Forwarded-User: <email>`, set (overwritten) by the plugin (oidc.go:226) and forwarded by Next's rewrite proxy (headline 3). The README misspells it once as `X-Fowarded-User`, but the code sets `X-Forwarded-User`.
- **The Holocene API is also reachable with no gate:** `HOST=0.0.0.0`, `PORT=4000` (holocene-api.service; server.ts:562-563), with `Access-Control-Allow-Origin: *` and `GET,POST,OPTIONS` on every route (server.ts:200-205). So an `x-forwarded-user` that arrives at `:4000` is trustworthy only on the Traefik path. Under the pillar `homelab-is-not-a-nasa-lab` this is acceptable for attribution. It matters only if the actor has to be tamper-proof.
- **How Holocene attributes a write to a person today:** only HOLOC-70 reviews do.
  - A Next route handler, not the rewrite (`app/api/projects/[...path]/route.ts`), reads `x-forwarded-user` and validates it with `^[^\s@<>"]{1,128}@[^\s@<>"]{1,125}$`. It checks the origin is the same site for mutations, then HMAC-signs method, path and query, body sha256, user and timestamp with a key derived from `TELEGRAM_HQ_BOT_TOKEN`. It forwards `x-review-user`, `x-review-timestamp` and `x-review-signature` to the API (review-proxy.ts:9, 15-18, 20-28, 30-63).
  - The API verifies within 30 s of skew with `timingSafeEqual` (reviews.ts:31-43).
  - Candybar attributes nothing.
- **Hub-side actor:** every hub write takes `actor: {holder, via}`, else `holder`, else `no-holder` (contract:511, 544, 565, 607). `via` must be one of `cli|api|host-agent|control-surface` (lock.mjs:192-202).
  - The CLI's default holder is `${USER}@${hostname()}`, so Jarad's CLI Leases read `delorenj@big-chungus` (M/tools/device/hub-device.mjs:362).
  - A Control Surface Lease carrying the Google email (`jaradd@gmail.com`) shows a different holder string on `hub-device status`. FR-26 ("shows as Jarad's") and "release his own Leases" need a mapping rule.

---

## 5. Deployment and reachability

- **Holocene API:**
  - Unit: user systemd `holocene-api.service` on big-chungus, user `delorenj`. `WorkingDirectory=…/apps/api`, `ExecStart=…/mise/installs/node/latest/bin/node …/apps/api/dist/server.js`, which is **Node v26.13.0**.
  - Environment: `Environment=HOST=0.0.0.0`, `PORT=4000`, `HERMES_REGISTRY_PATH`. Drop-ins `10-local-bin-path.conf` and `20-voxxy-key.conf` (`VOX_API_KEY_REF=op://…`).
  - `server.ts:1-2` loads `H/.env` through dotenv.
  - `ss` shows `node-MainThread` on `0.0.0.0:4000`, and `/health` answers `{"ok":true,"service":"holocene-api"}`.
- **Holocene web:**
  - Container `holocene-web` (`node:22`), Compose project `33god-platform`, `HOLOCENE_API_INTERNAL_URL: http://host.docker.internal:4000`, `extra_hosts host.docker.internal:host-gateway` (33god-platform/compose.yaml:187-205).
  - It reinstalls and runs `next build` on every start (L191-198). The healthcheck fetches `127.0.0.1:3001` (L214-219).
- **Hub API, observed live:** `mobile-deploy-hub-api.service`, pid 598968, user `delorenj`, `node/24.15.0` running `…/mobile-deploy-hub/releases/v1.2.62/tools/hub-api/server.mjs`. It listens on `127.0.0.1:8794`, and `/health` answers `{"ok":true,"service":"mobile-deploy-hub-api","contract":1,"hub_version":"v1.2.62","ports":{"hub_api":8794,"host_agent":8795},"registry":"ok"}`.
- **Conclusion:** the Holocene API process shares big-chungus's network namespace and user with the Hub API, so it can call `127.0.0.1:8794` directly.
  - The web container **cannot** reach host loopback. Every hub call must therefore live in `apps/api`, never in a Next route handler.
  - A Next route handler is fine for a hop that signs identity, as long as it forwards to `HOLOCENE_API_INTERNAL_URL`, as review-proxy does.
- **Deploy is a push to main.** `.github/workflows/deploy.yml` runs on a self-hosted runner, triggered by `apps/**`, `packages/**` and workspace files (L13-28). It merges into the live checkout, rebuilds and restarts `holocene-api.service` when API code changed, and recreates `holocene-web` when web code changed (AGENTS.md:78-87).
  - Do not restart by hand while that run is going (AGENTS.md:89-96).
  - Verify the public route by its `307` to Google (AGENTS.md:105-112).
  - The production-first rule: a change is done only when it is served (AGENTS.md:42-53).

---

## 6. Tests

- **Framework:** `node:test` with `node --import tsx --test`, in both apps. There is no vitest or jest.
  - API: `apps/api/package.json:13`, an explicit file list.
  - Web: `apps/web/package.json:12`, per-directory globs such as `"app/candybar/*.test.ts"`.
  - The opt-in browser tests `*.browser.mjs` use Playwright through `PLAYWRIGHT_MODULE` (products/products.browser.mjs:1-12) at 1440, 390 and 320 px.
- **CI** (`.github/workflows/ci.yml`): `runs-on: [self-hosted, Linux, delonet]`, Node 24, then `pnpm install --frozen-lockfile`, a build of `packages/*`, `pnpm lint`, `pnpm typecheck` and `pnpm test`. The runner is big-chungus, so **a test that falls back to the default `http://127.0.0.1:8794` would hit the live Hub API, writes included.**
- **The explicit list already misses files.** `candybar-stuck.test.ts`, `hook-hub.test.ts` (API) and `app/hooks/stream.test.ts` (web) never run under `pnpm test`. This was checked by diffing `src/*.test.ts` and the web tests against the scripts. `review-bloodbank.contract.test.ts` is left out on purpose and runs through `mise run contract:bloodbank`. **NEW**
- **Hermetic pattern:**
  - API tests build `Fastify()`, call `registerCandybarRoutes(app, { fetchImpl: impl, baseUrl: "http://candybar.test" })`, and use `app.inject` (candybar-actions.test.ts:1-40; candybar.test.ts:144-212). Caches are reset with `resetCandybarCache()` in `beforeEach`.
  - Web models are tested without a DOM, using a `FakeSource extends EventTarget` for `EventSource` (schedule-stream.test.ts:5-15) and injected timers in `createScheduleSync`.
- **Contract checks:** nothing in Holocene parses Candybar's contract document. The fixtures are hand-copied ("Frames as the live stream sent them on 2026-11-03 (holocene-view-contract.md, "Wire format")", schedule-model.test.ts:6).
  - The one real cross-repo contract test is HOLOC-70's. `mise run contract:bloodbank` runs `git archive` of Bloodbank's `origin/main` into a temp dir and runs `review-bloodbank.contract.test.ts` against it, skipped without `BLOODBANK_SRC` (H/.mise/scripts/contract-bloodbank.sh; review-bloodbank.contract.test.ts:1-16).
  - The hub already parses its own contract in `M/tools/hub-api/contract.test.mjs` (contract:7, 49).

---

## 7. Existing Holocene artifacts about the hub

- Nothing exists. Greps over `H/_bmad-output`, `H/docs` and `H/apps` for `mobile-deploy`, `hub-device`, `deploy-hub`, `8794`, "control surface" and "device lease" find only incidental mentions: agent-pad evidence saying a version bump goes "through mobile-deploy-hub", and the iPad brief's delivery plan. There is no Plane ticket reference in the repo.
- The only mention of the Control Surface is upstream, in M's v1b spine:
  - :432: module id and env var open question.
  - :439: what the Control Surface reads and forwards, with `actor.via: control-surface`.
  - :443: Bloodbank and Loki for the hub services deferred to v1c.
  - :444: no auth on loopback.

---

## 8. Holocene rules that bind a new page

- **Command producers** (AGENTS.md:6-25): Holocene publishes exactly two Bloodbank command types, and "no other command producer may be added without a further amendment here". Hub writes are HTTP proxies to the Hub API, not Bloodbank commands, so this rule is not triggered. The Candybar precedent is the same.
- **Event views** (AGENTS.md:32-34): "New event views must use the shared Bloodbank collection rather than introducing another producer-specific feed."
  - Relaying the hub's `/stream`, a status document plus Event Log lines, is a producer-specific feed. Candybar's `/schedule/stream` relay is the accepted precedent for a status stream.
  - If v1c also publishes lease events to Bloodbank (v1b spine:443 defers "Metrics, Loki, Bloodbank" to v1c), this rule pushes history and alerts to read from Holocene's collection instead. See the risks.
- **Single operator, production-first, the push is the deploy** (AGENTS.md:36-53, 78-112).
- **Design** (ux-designs/ux-Holocene-2026-11-02/DESIGN.md:10-18, 21-39; EXPERIENCE.md:15-19):
  - `apps/web/app/hub/hub.css` Ledger tokens are "the implementation authority": warm paper, strong rules, Atkinson text and mono, Newsreader headings, day and night themes.
  - Shared primitives: `.hub-panel`, `.hub-panel-head`, `.hub-tag`, `.hub-tally`, `.hub-chip`, and the inspector set `InspHead`, `InspTiles`, `InspSection`, `InspActions`, `StatusTag` (hub/ui.tsx).
  - No invented counters, health claims or mock dashboards (DESIGN.md:15-16, 39).
  - "Source failures remain visible: … last-good … snapshot with timestamp and age" (EXPERIENCE.md:15).
  - "do not create a public proxy or change edge, Pad or HQ authentication" (EXPERIENCE.md:19).
  - The `design/` brand system (tokens, fonts, components) is a source kit. Pages do not import it; `layout.tsx` imports only `globals.css`.
- **UI quality gate in practice** (implementation-artifacts/deferred-work.md:45-47): an impeccable detector URL scan of the live tab at 1440 and 390, using `waitUntil: "networkidle2"` because SSE keeps `networkidle0` from ever settling, and `CI=1` for Chrome.
  - The floors it enforced: chips at least 11 px, prose blocks at most 80ch, phone-width names wrap rather than truncate.
- **Phone:** the page is reachable on a phone through google-auth plus the Menu drawer. `/hq` is the Telegram path with no google-auth. Putting the Control Surface there would need `initData` gating and would contradict NFR-6 ("Holocene's Google sign-in at Traefik is the only gate for people", prd.md:428-431).
- **Language:** Holocene is TypeScript (ES2022, `moduleResolution: Bundler`, tsconfig.base.json). The hub's "Node 24 ESM `.mjs`, never Python" rule binds hub code only. Holocene's API runs on Node 26 and its web container on Node 22.

---

## 9. Contradictions and divergences found

- **The contract's reserved `GET /capacity`** is described as "the Capacity Estimate (how many Leases a Pool can take now)" (contract:57). PRD FR-19 defines it as arrival rate, hold mean and variance, measured and p95 wait, and wait with one more Resource as a range (prd.md:313-325). The description has to be corrected when v1c claims the route.
- **`via: control-surface`** is in the code (lock.mjs:192) and the v1b spine, but not in the contract. Since the contract is additive only, documenting it is an additive change.
- **NFR-6 "Google sign-in is the only gate for people"** holds only on the Traefik path. Holocene's API answers on `0.0.0.0:4000` with `CORS *`. This is accepted under `homelab-is-not-a-nasa-lab`, but the spine should say so rather than imply the API is gated.
- **"Built like the Candybar page"** in PRD §4.6 is ambiguous: the Definitions half polls every 15 s, which cannot meet FR-24's 2 s. The spine should name the Schedule half: snapshot, SSE and `createScheduleSync`.
- **FR-24 "offers no write actions" when unreachable** is not template behaviour (see §1.4).
- **FR-26 "Lease … survives closing the tab"** is true of a granted lock-only Lease. A *waiting* or *booting* request made from the browser through the rewrite cannot survive 30 s of silence, let alone a closed tab (headline 2).
