# Hub release notes

One section per hub release, headed `## vX.Y.Z`. `mise run release -- X.Y.Z` (`tools/release.mjs`) puts the section of the version it tags into that tag's annotation, above the dry-run lines (`git show vX.Y.Z`), so the notes travel with the tag. A release with no section is annotated as before. Write the section before you release: the file is tracked, the release refuses a dirty tree, and the section is read from the commit being tagged.

A section is plain text read in a terminal: everything after its heading up to the next `## ` heading. Use `###` for sub-headings and `-` lists; do not start a section line with `## `.

## v1.2.79

- Fixed (MOBI-70(b) re-review of v1.2.78): a 401/403/404 whose body stalled past the probe deadline was still marked a refusal, so plan and announce gave up the run's places on a timeout. A body read the deadline aborts is now a timeout (a failure that keeps the place).
- Fixed: announce counted a plan refusal from any downloaded plan receipt. A rerun whose plan failed before writing a receipt could find the earlier attempt's refusal and release a place the rerun still needed. `refusedPlan` (`commands/announce.mjs`) now requires the receipt's `run_id` and `run_attempt` to be this job's.
- Tests: the probe deadline is now proven for a stalled error body and a stalled DELETE after a read, and `refusedPlan` for a stale attempt.
- Docs: the dry-run sentence says what a dry run never does instead of listing every write.
- No caller change. Roll back: move `v1` back to v1.2.78.

## v1.2.78

- Fixed (MOBI-70(b) independent review, 2026-12-10): a local real `--play` plan without `PLAY_TOKEN` skipped the access probe and Play's maximum-versionCode check and could spend a version unproven. It now refuses (`HUB_PLAY_ACCESS_REFUSED ... a real --play plan needs PLAY_TOKEN`); a local dry plan still logs `HUB_PLAY_ACCESS_SKIPPED`.
- Fixed: the probe's Play requests had no deadline while it held `play-edit-<package>`, so a hung Play answer could make another run's upload (its version already spent) time out waiting for the lock. Every probe request, body included, now ends within 60 s (`PROBE_REQUEST_MS`); a timeout is a failure that keeps the run's place, not a refusal.
- Fixed: a plan refused before the bump released the Android place (v1.2.77) but left the `mac-ios` Reservation preflight-ios took. The plan receipt now carries `refused`, and announce releases `adb` and, when preflight-ios reserved it, `mac-ios` over ssh for such a run.
- Docs: a dry run "spends nothing"; its only writes are the gate's S3 write probe (one `.probe/<run>` object put and deleted) and the Play access probe's uncommitted edit.
- Follow-up filed: MOBI-79 (uploads of two concurrent deploys of one app can land out of version order; pre-existing).
- No caller change. Roll back: move `v1` back to v1.2.77.

## v1.2.77

- Fixed (MOBI-76): a plan that refused before the bump kept the run's Reservation of its Android target, so the next deploy of that target waited out the refused run's grace (10 minutes) for a run that could not go on. The Holocene dry run of v1.2.75 stalled 03:10 to 03:20Z behind the `--play` probe run that Play refused with 403. A refusal (an error marked `refused`: a policy or pin refusal, the Play probe's 401/403/404 or missing token, a planned code at or below the S26's, the build directory's or Play's, an iPad that runs a newer build, a lane or Play input that does not fit the manifest) now logs `HUB_PLAN_REFUSED_RELEASE <lock>` and releases the run's place, as plan already did for a run that skips the Android lane. A failure that is not a refusal (Play 5xx or 429, a network error, a lock timeout) keeps the place for `gh run rerun --failed`, and a rerun after a release plans as a newcomer. Tests in `v3.test.mjs` fail on v1.2.76.
- No caller change. Roll back: move `v1` back to v1.2.76.

## v1.2.76

- Fixed (MOBI-70(b) independent review): a committed Play listing sync read its result back in a second Play edit after the `play-edit-<package>` lock had been released, so an upload of another run could open its edit in between and be invalidated by the verification after its version was spent. The sync and the verification now share one hold of the lock; `play-listing.test.mjs` proves every edit of a committed listing run opens while the lock is held.
- Fixed: the caller check (gate, plan, play-listing) and the store preflight ran git with the full job environment, which in plan and play-listing now includes `PLAY_TOKEN` and the OIDC request pair. Every git child under `tools/ci` now gets `withoutCredentials(env)` (`lib/config.mjs`), and a test fails on any git spawn that names the job's own environment or none.
- Docs: a `--play` dry run's only Play calls are the access probe's (one edit opened, read and deleted uncommitted); the README no longer says it "never writes to Play".
- No caller change. Roll back: move `v1` back to the previous release tag.

## v1.2.74

- New: the Play access probe (MOBI-70(b)). Every `--play` run, dry or real, proves Play access in the plan job before anything is spent: the job mints the keyless token (it gains `id-token: write`), and plan opens a Play edit on the Play package, reads the highest versionCode from its bundles and APKs, and deletes the edit (never committed; `probeRequest` allows nothing else). A publisher never invited in Play Console stops the run with `HUB_PLAY_ACCESS_REFUSED <package> 403` and the exact Console fix; a 404 names a missing Play app; a planned versionCode at or below Play's is `HUB_PLAN_REFUSED`. Nothing is bumped, tagged or pushed. A pass logs `HUB_PLAY_ACCESS_OK` and the plan receipt carries `play_access`. Every step that opens a Play edit (probe, upload, readback, listing) now holds the host lock `play-edit-<package>`, because Google's one-open-edit-per-publisher rule would let a probe invalidate another run's upload. The plan's Bloodbank contract check runs git without job credentials. Why: Holocene Auto shipped 0.2.12 to 0.2.17 green while Play, the car's only path, stayed at code 13, and no dry run could have told. No caller change: callers already grant `id-token: write`.
- Fixed: the compliance declarations list Holocene Auto (`delorenj/holocene`, `apps/auto`), so the two compliance tests that went red when Holocene joined the policy are green.
- Also ships since v1.2.73 (landed on main by the 2026-12-08 landing sweep): MOBI-11 TestFlight upload recovery evidence, MOBI-62 catch-up signer-migration guard, MOBI-12 Play controls spec, MOBI-57 iPad touch docs and helpers, MOBI-22 compliance advisory adapter.
- Roll back by moving `v1` to v1.2.73.

## v1.2.73

- New: private build pages get their Install APK button (MOBI-59). The policy gains `delivery.install_base`, `https://big-chungus.burro-salmon.ts.net:8794`, the tailnet-only origin of the Hub API's `GET /install/<slug>/android`. Every private app's page (Green In Between and any later private edition) links `<install_base>/install/<slug>/android` the next time its page is rendered, with no app change.
- New: `mise run hosts:install` gains the step "install route on the tailnet": `tailscale serve --bg --https=8794 --set-path /install http://127.0.0.1:8794/install` on big-chungus (tailnet only, never funnel, only `/install`), read back and probed through the origin. docs/private-device-builds.md, "The tailnet-only install endpoint".
- Also ships since v1.2.72: the install route itself (a Hub API from before this release answers HUB_NO_ROUTE there) and `hub-device` device enrollment (MOBI-8).
- Roll back by moving `v1` to v1.2.72; remove the serve entry with `sudo tailscale serve --https=8794 off`.

## v1.2.71

- Changed: TestFlight is owed by every deploy of an app with an App Store app (MOBI-52, the owner's rule "TestFlight for every deploy"): Tower, Green In Between, Gruvato and Navi, no per-app opt-out. The policy gains `completion: { required: { devices: never, testflight: store }, lane_unavailable: refuse, reruns: 0 }`. The caller's `--testflight` input is no longer read.
- A real deploy that cannot deliver TestFlight is refused at the gate before a version is spent: the Mac offline, a metered link over the data budget (`--metered allow` goes on), or `--platform android` on a store app. A dry run still changes nothing and reports TestFlight as owed. An app with no App Store app keeps skipping an away iPad, and absent devices are still pending.
- `mise run ship` stops early on an offline Mac only when the policy owes the iPad or TestFlight for that app.
- Roll back by moving `v1` to v1.2.70, or by deleting the `completion` block in a later release.

## v1.2.70

- New: the Play store listing from the repo (MOBI-61). The caller template gains one input, `play_listing` (default false); dispatching an app's `deploy.yml` with `play_listing=true` runs only the new `play-listing` job: it reads the app's `store/play/listing.json`, compares each image's sha256 and the listing text with what Play serves, and on `dry_run=false` deletes + uploads what differs, validates, commits and reads Play back. `dry_run=true` only reports the diff. Idempotent. The new template's hash joins `callers.accept`; older callers keep working and gain the input when they copy the template. README, "The Play listing".

## v1.2.69

v1.2.68 with no hub change. v1.2.68 was tagged and rolled back, never on `v1`: Tower was green, then Green-in-Between's release dry run went red in its own `ios.device` hook, because its Godot import refused `res://ui/screens/hall_screen.gd` (it used `BallAvatar` as a type without preloading it, from Green-in-Between `f9d456ee`, POOL-312; fixed in Green-in-Between `657114c`). The failed job rerun on the same commit was red the same way, so it was the app, not the runner. Everything in the v1.2.68 section below ships in this pin, and with it the v1.2.67 and v1.2.66 sections: the paused `mobile-deploy-hub-health` job (resume it only after `hosts:install` of this release), the probe smoke phase and the rollback: `candybar pause mobile-deploy-hub-health`, then `v1.2.65` (`mise run hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.65`).

## v1.2.68

v1.2.67 with no hub change. v1.2.67 was tagged and rolled back, never on `v1`: Tower, Green-in-Between and Gruvato were green, then Navi's release dry run went red in its own `android.export` hook (Gradle `:app:packageRelease`, `IncrementalSplitterRunnable`) with no Navi app change since its last green dry run. The failed job alone, rerun on the same run (47408993120), was green, so the failure was transient on the runner. Everything in the v1.2.67 section below ships in this pin, and with it the v1.2.66 section: the paused `mobile-deploy-hub-health` job (resume it only after `hosts:install` of this release), the probe smoke phase and the rollback: `candybar pause mobile-deploy-hub-health`, then `v1.2.65` (`mise run hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.65`).

## v1.2.67

v1.2.66 (Epic 13: the health probe) with no hub change beyond TOLT-180's `tools/iap-review-shot.mjs` (a local App Store Connect tool, not on the deploy path; see the README) and two test clocks: `tools/device/lease.test.mjs` and one `tools/hub-api/server.test.mjs` test mixed fixed November dates with events written on the real clock, and the month-per-file Event Log read them back out of order once December began (this release's first check, red before any tag). v1.2.66 was tagged and rolled back, never on `v1`: Tower, Green-in-Between and Gruvato were green, then Navi's release dry run was refused at its gate (`HUB_GATE_REFUSED`, s3) because the build store (MinIO on big-chungus) had reached its minimum free drive threshold with 32 GiB free on `/`. Nothing in the hub caused it; the disk has since been freed. Everything in the v1.2.66 section below ships in this pin, including the paused `mobile-deploy-hub-health` job (resume it only after `hosts:install` of this release), the probe smoke phase and its rollback: `candybar pause mobile-deploy-hub-health`, then `v1.2.65` (`mise run hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.65`).

## v1.2.66

Epic 13 (the hub is watched without opening a port), on top of v1.2.65, plus MOBI-7's read-only farm snapshot. A probe now reads the Hub API's own answers and writes them as Prometheus gauges into a node-exporter textfile, and a Candybar job fires it every 2 minutes on the one clock. The hub itself opens no port and writes no metrics file: the probe is the only writer. Nothing alerts on the Mac (NFR-8): a sleeping Mac is normal, so its view age and unreachable state are exposed as series only, and the probe never reads the Mac directly. The Prometheus rules that alert on these series land with the v1c close-out (Epic 17, `33GOD/monitoring`), not in this release.

### What changed

- **The probe reads the Hub API and writes the textfile (Story 13.1).** `tools/probe/health-probe.mjs` reads `GET /status` through `tools/hub-client.mjs` and writes `mobile-deploy-hub.prom` into `~/.local/state/node-exporter-textfile` (a temp name that does not end in `.prom`, mode 0644 because node-exporter reads as `nobody`, then a rename). It logs `HUB_PROBE service=hub-api up=<0|1>`. When the Hub API is down it writes `up 0` and the timestamp, no peer or signal samples, and exits 0: the alerting decision belongs to Prometheus. A failed write is `HUB_PROBE_FAILED` on stderr and exit 1.
- **The probe runs as a Candybar job (Story 13.2).** `.candybars/mobile-deploy-hub-health.candybar.toml` is an exec job, `*/2 * * * *` America/New_York, whose argv is the mise Node 24 binary and `tools/probe/health-probe.mjs` in the installed release tree (`~/.local/share/mobile-deploy-hub/current`, which `hosts:install` maintains), never a working checkout, so a probe change reaches production only with a hub release. It is created paused (`enabled = false`), and its desk is `.candybars/mobile-deploy-hub-health/README.md`. `tools/candybars.test.mjs` holds every hub candybar manifest to one shape: a 5-field schedule, `exec`, Node 24 `argv[0]`, a `timeout_s`, created paused and a desk README. No `.timer`, cron or launchd interval is added.
- **A read-only farm snapshot (MOBI-7).** `tools/device/hub-farm-snapshot.mjs --json` prints one bounded JSON document of the device farm (`docs/device-farm-snapshot.md`). It is a local CLI, not a route: the Hub API gains none. The shared readers (`tools/ci/lib/lock.mjs`, `tools/ci/lib/events.mjs`) gain an optional `onReadError` diagnostic, and every return shape is unchanged, so a caller that passes nothing sees no difference.

### The series

Exactly these, with labels bounded to the host keys (`linux`, `mac`) and four kinds (`starving`, `pending`, `away`, `retire`); a lease id, holder, run, request or event id never becomes a label:

- `mobile_deploy_hub_service_up{service="hub-api"}`: 1 when the Hub API answered, else 0.
- `mobile_deploy_hub_probe_timestamp_seconds`: the probe's own clock when it wrote the file.
- `mobile_deploy_hub_peer_view_age_seconds{host}`: for each spoke host, seconds since the hub received its pushed view (0 when current; no sample when the hub reports no `since`).
- `mobile_deploy_hub_peer_unreachable{host}`: 1 while the hub holds the spoke marked unreachable, else 0.
- `mobile_deploy_hub_signals{host,kind}`: the `/status.signals` entries due at the probe's clock, by host and kind (`pending` counts every open delivery).

### The job is created paused, then resumed and proven

The installed `current` is `v1.2.65`, which has no `tools/probe/`, so the job is registered paused and stays paused until this release is installed. After `mise run hosts:install` on big-chungus, resume it (`candybar resume mobile-deploy-hub-health`), read it back through the Candybar API, and prove it with one run (`candybar run mobile-deploy-hub-health --wait`) whose textfile is present and current. Resuming earlier would fail every 2 minutes.

### The probe smoke phase

`mise run hosts:smoke` gains a default-on, read-only phase, step 5h (`probeCheck`; `--no-probe` skips it), after the capacity phase and before the retire. It never runs the probe (that would rewrite the file and hide a paused job); it reads the job's own output, `~/.local/state/node-exporter-textfile/mobile-deploy-hub.prom`, and requires it to be present, world-readable (node-exporter reads as `nobody`), current (written under 6 minutes ago, three fires, and not more than 60 s in the future) and to say `up 1`. It must carry only the five series above, with bounded labels, a `peer_unreachable` sample of 0 or 1 for each spoke host, and a non-negative integer `signals` sample for every host and kind. It logs `HUB_SMOKE probe: <path> written <n> s ago (mode 644): up 1, peer mac unreachable 0 ..., signals ...`. A missing file names `candybar resume mobile-deploy-hub-health`. The `HUB_SMOKE_OK` line is unchanged, and a failure retires the smoke phone like any other. Run the smoke after the job has fired at least once.

### Additive to contract 1

`contract` stays 1. No route, response key or error code is added, and no unit or plist is added, so `hosts:install` restarts the Hub API and the Host Agent onto this release as before. The Mac needs nothing from this release. The deploy path is unchanged: `tools/deploy-path.test.mjs` now also forbids a deploy command from importing `tools/probe/`, and its `V1C` table names `tools/probe/health-probe.mjs`.

### Rolling back

Pause the job first: `candybar pause mobile-deploy-hub-health`. The tag's `Roll back:` line now names `candybar pause <name> on big-chungus` for every project candybar a release adds that its rollback target lacks (no installer resumes or pauses a job, so a resumed job would otherwise keep firing at a tree with no probe). After that, rolling back is `hosts:install` of `v1.2.65`: move `v1` back to `v1.2.65`, then run `mise run hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.65` (the installer refuses to move `current` back to an ancestor of the installed commit, and `v1.2.65` is one). No unit or plist is added, so there is no `systemctl disable` or `launchctl bootout` step. The textfile is left where it is; delete `mobile-deploy-hub.prom` from the node-exporter directory if it should stop being scraped.

### Test changes you will see

- Changed suites since `v1.2.65`: `tools/device/emulator.test.mjs`, `tools/ci/v11.test.mjs` (the v1.2.66 notes test and the rollback candybar rows), `tools/hosts/smoke.test.mjs` (the probe phase and `--no-probe`) and `tools/deploy-path.test.mjs` (`tools/probe/` forbidden, and the probe in the `V1C` table).
- New suites: `tools/candybars.test.mjs`, `tools/device/farm-lifecycle.test.mjs`, `tools/device/farm-read-health.test.mjs`, `tools/device/farm-snapshot.test.mjs` and `tools/probe/health-probe.test.mjs`.

## v1.2.65

Epic 12 (ask how much waiting one more device would save), on top of v1.2.64, plus MOBI-9's release-notes integrity. The hub now answers, for any Pool or Resource and any window, "how much waiting would one more device save?" from its own Event Log, and serves the answer over one new route, `GET /capacity`, which `hub-device capacity` prints. Every number is computed in the hub; a client (the Holocene page, later) only renders. This is the second half of v1c; Epic 13's health probe, then the Holocene relay, module and page (Epics 14 to 16), come after this release.

### The method, in one paragraph

The hub replays a bounded trace of the target's logged demand at its device count c and again at c + 1 (a bounded trace replay: no random generator, no timer, and the event loop is given a turn between targets), runs it as an optimistic, a middle and a pessimistic scenario over the full window and every leave-one-day-out window, and reports the paired difference of replayed total waiting as hours per week. The measured figures (arrivals per week, hold mean and variance, wait mean and 95th percentile, utilisation, abandoned share) always come from logged outcomes and never from a replay. The one-more-device figure is always a `{lo, hi}` range, never a lone point. The modelled point (Erlang C times Allen-Cunneen over the flexible demand) appears only where its math is valid, and `model` is `null` everywhere else. Every answer states its sample size, its method, its window and its flags (`low-data`, `no-flexible-demand`, `high-abandonment`, `model-mismatch`, `transient`, `partial`, `ios-contention-revisit`). A single Resource is all pinned demand, so its saving is 0 with `no-flexible-demand`. Method notes say that membership uses the current Registry attributes and that a no-wait try on a busy lock writes no event, so arrivals are undercounted while a device is busy.

### The low-data rule

A low-data answer shows a replayed range and no point number. With fewer served holds than the one ETA low-data threshold (`queue.eta_low_data_min_holds`, the only low-data threshold), the answer carries `low-data` and `low_data: true`, the replay still gives its `{lo, hi}` range, and `model` is `null` (`model: null`: no modelled point is invented from a thin sample). `model` is also `null` on a pinned share at or over `capacity.model_max_pinned_share` and on fewer than 3 flexible arrivals; at an offered load of c or more it is an unstable object with no figure and the replay is `transient`. No Erlang A figure is ever served.

### What changed

- **The demand sample is defined once (Story 12.1).** `tools/hub-api/capacity-fold.mjs` alone turns Event Log events into trace records (pinned, flexible or fixed, with arrival, deadline, start, end, outcome and hold), with the sample's exclusions (`hub-job`, internal, smoke and administrative Holds) kept as fixed blocks on their device.
- **The fold advances on request and never blocks the loop (Story 12.2).** It reads each host's Event Log months once and afterwards only the appended bytes, in 256 KiB chunks with a turn for the event loop between them, memoized by target, window and log positions. It keeps nothing on disk, starts no timer and does no start-up work.
- **The replay is bounded, deterministic and honest about its range (Story 12.3).** `tools/registry/capacity.mjs` is pure (no I/O, no clock, no random generator) and exports `estimate` and `replay`; its tests include the M/M/c property test and the closed-form vectors.
- **The modelled number appears only where it is valid (Story 12.4).** Erlang C times Allen-Cunneen, flexible demand only, with the fidelity band and the flags above.
- **`GET /capacity` is one additive route of contract 1 (Story 12.5).** `GET /capacity?from&to[&pool|&resource]`, Hub API only (the Host Agent answers 404 `HUB_NO_ROUTE`), the refusals all `HUB_USAGE` 400 (`bad-query`, `bad-range`, `bad-window`, `bad-target`) raised before any read, and one `HUB_CAPACITY` log line per answer. `tools/hub-api/capacity-answer.mjs` builds the answer.
- **`hub-device capacity` asks the Hub API (Story 12.6).** `hub-device capacity [--pool|--resource] [--days n | --from --to] [--json]` prints the served answer (verbatim with `--json`), computes nothing itself and exits with the existing Hub API-down code when the API is down.
- **Release notes stay canonical (MOBI-9, `c9ef1cd`, `0c334e3`).** The Release freezes `builds/<slug>/<version>/release-notes.json` before publication, platform delivery and reruns reuse it byte-for-byte, a missing plan artifact is refused instead of becoming an invented absence, legacy and unknown provenance are marked and never rewritten, canonical notes objects are excluded from binary pruning, and every new edition page references the validated notes object. `tools/ci/policy.json` is not changed by it. This touches the deploy commands (`tools/ci/commands/android.mjs`, `common.mjs` and `deliver.mjs`) and `tools/ci/lib/{pages,release-notes,s3}.mjs`; Epic 12 touches none of them.

### Additive to contract 1; pinned readers ignore the new route

`GET /capacity` is additive to contract 1, Hub API only, and pinned readers ignore it: a reader pinned at an older hub never calls it and no existing route, response key or error code changes. `contract` stays 1, no error code is added, and the route's row, its `Capacity` shape and a dated note are in `docs/hub-api-contract.md` and in `tools/hub-api/contract-freeze.json`, which is extended (a floor: additions only). No deploy command imports a v1c module (`tools/deploy-path.test.mjs`, the `V1C` table, which names `tools/registry/signals.mjs`, `tools/registry/capacity.mjs`, `tools/hub-api/capacity-fold.mjs`, `tools/hub-api/capacity-answer.mjs` and `tools/hub-api/pending.mjs`). No unit or plist is added, so `hosts:install` restarts the Hub API and the Host Agent onto this release as before.

### The capacity smoke phase

`mise run hosts:smoke` gains a default-on, read-only phase, step 5g (`capacityCheck`; `--no-capacity` skips it), after the signals phase and before the retire. It takes nothing, so there is nothing to undo. It reads `GET /capacity?pool=phone` (the hub's default window) and `hub-device capacity --pool phone --days <capacity.default_window_days> --json`, and the two must serve the same answer: `format`, `contract`, `window`, `partial` and `targets` deep equal (`checked_at` and `synced_through` are per call and never compared). A pair that differs (a minute boundary between the two reads, or a peer's push) is read again, at most 3 pairs, and then it fails naming the first differing key. The agreed answer must list exactly the `phone` Pool, with `method.name` `btr`, whole non-negative sample counts, flags from the closed set, and a window of exactly the policy's default length. It logs `HUB_SMOKE capacity: pool <pool> over <from>/<to>: /capacity and hub-device capacity agree (method btr, c <c>, <n> arrivals: ...), pair <n>, in <ms> ms`; a failure (a 404 `HUB_NO_ROUTE` means the installed service predates `/capacity`) retires the phone, and the `HUB_SMOKE_OK` line is unchanged. By hand, the same two reads (`curl` the route against `hub-device capacity`) must show one answer; note that the route takes `from`, `to`, `pool` and `resource` only, so `?days=14` is a `bad-query`.

### Rolling back

Rolling back is `hosts:install` of `v1.2.64`: move `v1` back to `v1.2.64`, then run `mise run hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.64` (the installer refuses to move `current` back to an ancestor of the installed commit, and `v1.2.64` is one). No unit or plist is added, so there is no `systemctl disable` or `launchctl bootout` step. The fold keeps nothing on disk, so there is nothing to remove, and the older pin answers `/capacity` with 404 `HUB_NO_ROUTE`. One hazard is not undone by moving `v1` back: MOBI-9's plan writes a `provenance` key (`first`, `unknown` or `legacy`) into the `builds/<slug>/<version>/release-notes.json` of a first-build or legacy-plan deploy, and v1.2.64's notes validator refuses any object with that key (an unknown key), so its page publish fails for that app. Once such an object exists for an app, fix it by rolling forward, not back.

### Test changes you will see

- Changed suites since `v1.2.64`: `tools/ci/editions.test.mjs`, `tools/ci/play-evidence.test.mjs`, `tools/ci/release-notes.test.mjs`, `tools/ci/v11.test.mjs` (the v1.2.65 notes test), `tools/ci/v3.test.mjs`, `tools/host-agent/server.test.mjs`, `tools/hub-api/contract.test.mjs` (`/capacity` joins the Hub-only list and the freeze), `tools/hub-api/leak.test.mjs`, `tools/thresholds.test.mjs`, `tools/hosts/smoke.test.mjs` (the capacity phase and `--no-capacity`) and `tools/deploy-path.test.mjs` (the `V1C` table).
- New suites: `tools/ci/release-notes-integrity.test.mjs`, `tools/ci/release-notes-review-regressions.test.mjs`, `tools/device/capacity-cli.test.mjs`, `tools/hub-api/capacity-answer.test.mjs`, `tools/hub-api/capacity-fold-reader.test.mjs`, `tools/hub-api/capacity-fold-timing.test.mjs`, `tools/hub-api/capacity-fold.test.mjs` and `tools/registry/capacity.test.mjs`.

## v1.2.64

v1.2.63 (Epic 11: the Signals) with no hub change beyond one test: `tools/hub-api/changes.test.mjs` now waits (bounded) for the status frame a re-read owes instead of a fixed number of flush rounds, which raced the loaded release host once (`no frame before 250 ms of a burst`, 0 frames). v1.2.63 was tagged and rolled back, never on `v1`: Tower and Green-in-Between were green, then Gruvato's release dry run went red in its own hooks (`android.export` and `ios.device`), because Gruvato's Open source licences files were stale against its `build.gradle.kts` (its `notices-check`; fixed in Gruvato `2d70ac71` by `mise run licences`). Nothing in the hub caused it. Everything in the v1.2.63 section below ships in this pin, including its install steps, the signals smoke and its rollback to `v1.2.62` (`mise run hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.62`).

## v1.2.63

Epic 11 (see who is starving, what went pending, and what has been away too long), on top of v1.2.62. The hub now computes every v1c judgement except capacity once, and serves it as figures and absolute times: `/status` carries a `signals` key, a `timeout` event names the Holds that blocked it, every Reachability reading says how long its state has held, and `hub-device status` shows the same Signals section the Holocene page will later render. The one rule: the hub decides, and a consumer only compares a served absolute time with its own `now`. This is the first half of v1c; Epic 12 adds `GET /capacity` (the Capacity Estimate) and the Holocene page comes after it.

Every new field is additive to contract 1 and ignored by pinned readers. `contract` stays 1, and v1c adds no hub error code, no route and no response key beyond the additive ones named below (each has a dated note at the top of `docs/hub-api-contract.md`). A reader pinned at an older hub ignores `signals` in `/status`, `claimant_kind` on a waiter row, `since` on a reading, `holds` and `holds_more` on a `timeout` event, and the new `delivered` event name (a reader folds only the event names it knows). No unit or plist is added, so `hosts:install` restarts the Hub API and the Host Agent onto this release as before. The deploy path's only touches go through `lock.mjs` (`holds` on timeouts, `noteDelivered`), and no deploy command imports a v1c module (`tools/deploy-path.test.mjs`).

### What changed

- **Two strict policy blocks (Story 11.1).** `tools/ci/policy.json` gains `signals` (`starvation_wait_min`, `away_flag_min`, `retire_suggest_absent_days`, `pending_lookback_days`) and `capacity` (inert until Epic 12), each parsed with an exact key list and range checks. Changing any threshold is a hub release, and no reader is given one: `queue.eta_low_data_min_holds` stays the one low-data threshold.
- **Waiter rows carry their Claimant kind (Story 11.2).** Every waiter row of `Status` and `HostView` gains `claimant_kind`, the ticket's value as written. Rows from older pins fall back to `hub-job` or `deploy` from the row's `kind`, and read `null` when nothing is known.
- **A timeout event names the Holds that blocked it (Story 11.3).** A `queuedLock` `timeout` gains `holds` (the first 8 blockers, each `why` cut to 120 code points) and `holds_more`; the 4 KiB line shrinks `holds` before any free text. `blocked_by`, `HUB_LOCK_TIMEOUT` and the receipt's `contention.blocked_by` are unchanged and uncut.
- **The catch-up writes `delivered`, and the pending fold keeps the ledger (Story 11.4).** The catch-up writes one `delivered` event on `adb` or `mac-ios` for every build its live pass installs or confirms (`by: catch-up` or `manual`), through `noteDelivered` in `lock.mjs`. The Hub API folds its own log into the pending ledger (`tools/hub-api/pending.mjs`). A pending delivery now closes only at a `delivered` of the same repo and lock whose run is at least the entry's, a same-repo `refused`, or a same-repo deploy `acquire`. It never closes on time, on `latest.json`, or on a `hub-job` acquire. The fold never calls `coverPeers` or `/agent/sync` and starts no timer; its first snapshot reads back `signals.pending_lookback_days` of the own log in 256 KiB chunks.
- **Every Reachability reading says how long its state has held (Story 11.5).** A reading gains `since`, the `ts` of the first event of the current unbroken run of its state in the owning host's own log (`null` when the log has no event for the state). The Mac's Host Agent now keeps its own readings cache over its lanes and writes the `reachability` events of its lanes to the Mac's own log, and a pushed reading carries `since` through.
- **One pure function decides starving, away and retire (Story 11.6).** `tools/registry/signals.mjs` exports `signals(views, readings, registry, pending, stale, policy)` plus `isStarving` and `pendingOpen`: no I/O, no clock beyond the `at` it is given, no threshold beyond `policy`. Epic 12 imports these predicates and never restates them.
- **`/status` carries `signals` in every frame (Story 11.7).** `GET /status` and every `ready`, `status` and `reset` stream frame carry `signals: {starving, pending, away, retire}`, computed once per render at the same instant as `stale` and never cached. Each entry carries the absolute time it crosses its threshold (`starving_at`, `flag_at`, `suggest_at`); the change feed sends no frame for a change only time causes, and the thresholds themselves are never served. The Host Agent's `GET /status` carries no `signals`.
- **`hub-device status` shows the Signals section (Story 11.8).** It lists the entries whose threshold time has come by its own clock, says `unavailable` when the Hub API is down while the rest of status works, and `status --json` gains the additive `signals` key (the served object verbatim, `null` when unavailable).
- **The Reservation force-release forwards by name (Story 11.9).** The Hub API's `POST /reservations/{run_key}/force-release` is forwarded by its body's `name` to the host that owns that Resource (the Mac's `mac-ios`), the body as received, and the Mac's answer is relayed as it came. A Mac that does not answer is `HUB_DEVICE_AWAY` (exit 75, `reason: host-unreachable`). The Host Agent's public route stays gated.

### The signals smoke phase

`mise run hosts:smoke` gains a default-on phase, step 5f (`signalsCheck`; `--no-signals` skips it), on the test phone, so it touches no real device and follows every `hosts:install`. Holder `hosts:smoke`, ids `<phone>-a-sig` and `<phone>-b-sig`. It needs the phone free with nobody waiting (else it fails and takes nothing), takes it as A through `POST /leases`, and queues B behind it with `wait_ms`. Within 10 s both `GET /status` and `hub-device status --json` must list B under `signals.starving` as the same entry: `claimant.kind` `agent`, `claimant.holder` `hosts:smoke`, an ISO `since`, `starving_at` exactly `since` plus the policy's `signals.starvation_wait_min` minutes, and no entry for A. Then A is released, B must be granted, and neither id may be listed within 10 s. It logs `HUB_SMOKE signals: <B> waiting on <target> listed under signals.starving by /status and hub-device status (host <host>, since <iso>, starving_at <iso>, +<min> min), in <n> ms; cleared <m> ms after the release`; a failure releases every id still live (newest first, each logged), then retires the phone, and the `HUB_SMOKE_OK` line is unchanged. The flag itself (a reader's own `now >= starving_at`) is pinned by the Story 11.6 and 11.8 suites.

### Rolling back

Rolling back is `hosts:install` of `v1.2.62`: move `v1` back to `v1.2.62`, then run `mise run hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.62` (the installer refuses to move `current` back to an ancestor of the installed commit, and `v1.2.62` is one). No unit or plist is added, so there is no `systemctl disable` or `launchctl bootout` step. The `delivered` events stay in the log and the older pin ignores them; Leases, Reservations and the Registry are on disk and untouched.

### Test changes you will see

- Changed suites since `v1.2.62`: `tools/catchup/catchup.test.mjs`, `tools/ci/access.test.mjs`, `tools/ci/editions.test.mjs`, `tools/ci/event-vocabulary.test.mjs` (the v1c pinned-reader fixture: `delivered` events and `holds` on a timeout change no older reader's answer), `tools/ci/hub.test.mjs`, `tools/ci/policy.test.mjs`, `tools/ci/v11.test.mjs` (the v1.2.63 notes test), `tools/device/claims.test.mjs`, `tools/device/forward.test.mjs`, `tools/device/status-view.test.mjs`, `tools/host-agent/push.test.mjs`, `tools/host-agent/server.test.mjs`, `tools/hosts/hosts.test.mjs`, `tools/hosts/smoke.test.mjs` (the signals phase and `--no-signals`), `tools/hub-api/agent-push.test.mjs`, `tools/hub-api/changes.test.mjs`, `tools/hub-api/contract.test.mjs` (the dated-note test), `tools/hub-api/forward.test.mjs`, `tools/hub-api/reachability-discovery.test.mjs`, `tools/hub-api/reservation-force-release.test.mjs`, `tools/hub-api/server.test.mjs`, `tools/hub-api/status.test.mjs` and `tools/registry/reachability.test.mjs`.
- New suites: `tools/ci/timeout-holds.test.mjs`, `tools/device/status-signals-cli.test.mjs`, `tools/hub-api/pending.test.mjs`, `tools/hub-api/readings-since.test.mjs`, `tools/hub-api/reservation-forward.test.mjs`, `tools/hub-api/status-signals.test.mjs`, `tools/registry/signals.test.mjs` and `tools/thresholds.test.mjs`.

## v1.2.62

Three review findings on the v1.2.61 Play-evidence change, fixed (GRUV-184 independent review, findings H1-H3). No behaviour a caller sees changes; all three are evidence-honesty fixes inside the Play lane.

### What changed

- **The changed-bundle refusal now runs in production (H1).** `play()` read the android lane's staged sha256 from `hub-out/receipts`, but the android lane writes its receipt to `hub-out/android/hub-receipt-android.json` (the `android-out` artifact), and only the plan-out download lands in `hub-out/receipts`, after the play step — so `HUB_PLAY_BUNDLE_REFUSED changed` was dead code outside the unit test. `play()` now reads the receipt from where the lane writes it, and a real run whose android receipt (or its staged sha256) is absent fails as `HUB_PLAY_BUNDLE_REFUSED missing-stage` before contacting Play, instead of silently skipping the chain-of-custody check.
- **The play-readback receipt tells the truth (H2).** It no longer carries the dispatch config's deploy defaults (`dry_run: true`, `channel: sideload`, an empty version and the dispatch sha as `sha`). It now records `dry_run: false`, `channel: play-readback`, a `readback: true` marker, null version/code/sha (the dispatch commit stays, honestly named, in `dispatch_sha`), and a `candidate_hint` naming the retained release asset when there is one, so the receipt binds to its build without the evidence file.
- **A public repo's play receipt records the artifact fallback (H3).** It used to say `retained.via: release` from the policy alone even though the public Release held the bundle off; the release lane now rewrites the receipt to `retained.via: run-artifact` with the reason before the `android-out` upload carries it.

### Test changes you will see

- Changed suites since `v1.2.61`: `tools/ci/play-evidence.test.mjs` (the changed-bundle test seeds the android receipt where the lane really writes it, plus a new missing-stage refusal test; readback-receipt truth assertions; the public-repo hold asserts the rewritten `retained.via`) and `tools/ci/hub.test.mjs` (the play-command test seeds the android-lane receipt at the real path).
- New suites: none.

## v1.2.61

Everything of v1.2.60, with one fix: `actions/hub/action.yml` parsed no longer (a `'` inside a plain scalar description of `play_bundle_release` broke the action manifest), so every job of the v1.2.60 release dry runs died at Set up job and v1 rolled back. That is the only change since v1.2.60; the GRUV-184 Play evidence and Epic 10 it ships are unchanged. Rollback is the same as v1.2.60's: move `v1` back to `v1.2.59`, then `mise run hosts:install` on big-chungus from a clean checkout at `v1.2.59`.

### Test changes you will see

- Changed suites since `v1.2.60`: none (one YAML description line).
- New suites: none.

## v1.2.60

Epic 10 (ask what happened, on either host), on top of v1.2.59. Agents, Holocene's future page and Jarad can ask the Hub API what each Resource did and how it was used, on both hosts, even while the Mac sleeps. This is v1b: it is complete with this release, and v1c adds `GET /capacity` (the Capacity Estimate) and the Holocene page on top of it. `contract` stays 1: every change to `docs/hub-api-contract.md` is additive. No unit or plist is added, so `hosts:install` restarts the Hub API and the Host Agent onto this release as before.

Pinned readers are untouched. A reader pinned at an older hub ignores the Registry (`registry.json`), ignores `replicas/` (a reader lists only the `<YYYY-MM>.jsonl` files at the top of the event dir) and skips the new event names by name (`registry-*`, `reachability`, `host-reachability` and `prune`). Deploy jobs and the catch-ups never depend on either service: neither the Hub API nor the Host Agent is called from the deploy path (AD-22, AD-25, `tools/deploy-path.test.mjs`).

### What changed

- The Mac's Event Log is replicated to big-chungus: `HUB_EVENT_DIR/replicas/<host>/<YYYY-MM>.jsonl`, a byte-for-byte prefix copy of each source month, written by the Hub API alone (never `lock.mjs`). It rides the one existing push, `POST /agent/push`, in its `events` field `{month, from_offset, lines}` (complete lines only, never across two months). The Hub API appends only when `from_offset` is the replica's size; otherwise it answers 409 `HUB_REPLICA_GAP` with `{size}` and appends nothing, and every push answer carries `replica: {<month>: size}`. The Host Agent keeps no cursor: it resumes from that acknowledgement, including at start, so a retried or torn delivery leaves no duplicate or shifted line. The Host Agent's `POST /agent/sync` takes the replica sizes and makes it push from them; the Hub API calls it when a range the replica lacks is asked for.
- `GET /history?resource&pool&claimant&repo&from&to&cursor&limit`: the Event Log of both hosts (this host's own log and each peer's replica), filtered, merged and paged with an opaque per-host cursor (`{<host key>: "<month>/<offset>"}`). The answer says `partial` (a peer's replica cannot be shown to cover the window), `synced_through` per host, `unreachable_ranges` (from the `host-reachability` events) and `cross_host_order: display-only`: order is total per host, and a consumer never derives an order between hosts from the merge. Time the Mac slept but later synced is complete. Nothing is ever compacted or deleted.
- `GET /utilisation?from&to`: per Resource, the share of the window spent `held`, `idle_while_reserved`, `idle`, `away` or `unknown` (five classes that add up to the window), with the emulator Pool rolled up from its slots. It is answered from folded timelines the service keeps in memory and advances over the bytes appended since the last request, never a walk of the whole log per request.
- The frozen contract: `tools/hub-api/contract-freeze.json` is a floor (only additions pass; a removal or a rename fails), every route in `docs/hub-api-contract.md` has a `Calls` cell naming the Claims or store function behind it, and `GET /capacity` is reserved for v1c and absent from the code. The QA leak sweep walks every key path of `/status`, `/stream`, `/history`, `/resources` and `/discovery` with a QA serial seeded and finds it nowhere; the Lease `env.ANDROID_SERIAL` is `null` for a `dedicated_qa` Resource.
- `mise run hosts:smoke -- --lanes --history` is the post-install check that each spoke's Event Log reaches `/history`. The lanes phase writes one `acquire` and one `release` in the Mac's own log; the history phase then reads `GET /history?claimant=hosts:smoke` on big-chungus (polling for at most 10 s, following the cursor) and requires both events under the Mac's host key, `partial: false`, an ISO `synced_through` for the Mac, and nothing for the id in big-chungus's own log. It logs `HUB_SMOKE history: <lane> on <host>: acquire and release of <id> read back from <host>'s log (<event ids>), partial false, <host> synced_through <iso>, in <n> ms`. `--history` needs `--lanes`, is opt-in and read-only, and the `HUB_SMOKE_OK` line is unchanged.

Rolling back is moving `v1` back, then `mise run hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.59` (`v1.2.59`'s installer refuses to move `current` back to an ancestor of the installed commit, and `v1.2.59` is one, so the rollback needs the flag). No unit or plist is added, so there is no `systemctl disable` or `launchctl bootout` step (the tag's computed `Roll back:` line has none). Leave `replicas/` in place: `v1.2.59` ignores it, and its Host Agent sends no `events`, so nothing writes the replica until this release is installed again. Leases, Reservations and the Registry are on disk and untouched.

The sleep/wake proof is by hand, once per release that touches replication, because nothing can wake a sleeping laptop: take and release the lane, close the Mac's lid, query `/history` (it is `partial: true` with a `mac` range in `unreachable_ranges`), open the lid, query again (`partial: false`, with the events).

### Play evidence (GRUV-184, one level up: every app with android.bundle)

- **The upload is checked byte for byte.** The play step hashes the exact AAB bytes it sends and holds Play's own upload answer to them (`sha256`/`sha1` of what Play stored). A mismatch fails the lane as `HUB_PLAY_BUNDLE_MISMATCH` before any track write or commit and the edit is deleted uncommitted; a match logs `HUB_PLAY_BUNDLE_VERIFIED <package> versionCode=<n> sha256=<local> play_sha256=<play> bytes=<n>`. A bundle that changed between the android job and the upload step is refused (`HUB_PLAY_BUNDLE_REFUSED changed`).
- **The exact AAB is retained** under `<slug>-<version>-<code>.aab` with a sha256sum file (`HUB_PLAY_BUNDLE_RETAINED`): on a private repository it rides the app's private Release (the release lane re-hashes it against the play receipt first, and a mismatch fails there), and anywhere else — an app with no release lane, or a public repository — the workflow keeps it as the `play-bundle` run artifact (30 days). The `android-play` receipt's `play.bundle` and `play.retained` say which, and the release notes of a private Release name it.
- **A read-only readback for any app.** Dispatching the app's `deploy.yml` with `play_readback=<versionCode>` runs only the new `play-readback` job (the gate and announce skip; everything else needs one of them, and the `play-readback` run artifact carries the universal APK and receipts). It opens a Play edit only to read the bundle listing and deletes it again whatever happens — never committed, and the API allowlist in `lib/play.mjs` makes a commit, a track change or an upload impossible by construction. It records the bundle's `sha256`/`sha1`, downloads the Google-generated universal APK, reads its package, versionCode and signer back, and cross-checks the retained deploy-time evidence against what Play reports (`HUB_PLAY_READBACK_RETAINED`, failing as `HUB_PLAY_READBACK_MISMATCH`; `HUB_PLAY_READBACK_OK`, `HUB_PLAY_READBACK_ABSENT`, `HUB_PLAY_READBACK_PENDING` name the other endings). The template gained the optional `play_readback` input and its new caller hash joins `callers.accept`; old callers keep working (they never pass the input, whose default is the empty string, and `HUB_PLAY_BUNDLE_UNCHECKED` is retired in favour of `HUB_PLAY_BUNDLE_READ`: an app with no store split has its bundle's package and versionCode read out of it all the same).
- **App callers that copy the new template** (any app that wants the readback input in its own dispatch form) copy `templates/deploy.yml` over their `.github/workflows/deploy.yml` once, after `v1` moves. Rollback caveat: a caller that copied the new template is refused by a hub rolled back before this release (its hash is not in the old `callers.accept`); such a caller reverts to the old template if `v1` moves back to `v1.2.59`.

### Test changes you will see

- Changed suites since `v1.2.59`: `tools/device/claims.test.mjs`, `tools/device/lease-lane.test.mjs`, `tools/host-agent/push.test.mjs`, `tools/host-agent/server.test.mjs`, `tools/hub-api/agent-push.test.mjs`, `tools/hub-api/contract.test.mjs` (the freeze floor, the `Calls` cells and the absent `/capacity`), `tools/hub-api/unreachable.test.mjs`, `tools/hosts/smoke.test.mjs` (the history phase and `--history`) and `tools/ci/v11.test.mjs` (the v1.2.60 notes test). For the Play evidence: `tools/ci/hub.test.mjs` (the Play answer carries sha256/sha1, the workflow's `play-bundle` and `play-readback` wiring), `tools/ci/v3.test.mjs` (`HUB_PLAY_BUNDLE_READ`, the receipt's staged sha256/bytes, `HUB_PLAY_BUNDLE_VERIFIED`/`HUB_PLAY_BUNDLE_RETAINED`), `tools/ci/deadline.test.mjs` (the job list gains `play-readback`).
- New suites: `tools/device/lease-view.test.mjs`, `tools/host-agent/replicate.test.mjs`, `tools/hub-api/{history,leak,replica,utilisation}.test.mjs` and `tools/registry/{history,utilisation}.test.mjs`. For the Play evidence: `tools/ci/play-evidence.test.mjs` (byte-for-byte upload verification and mismatch refusal, retention through the release lane and the public-repo hold, the readback's edit lifecycle and allowlist).

## v1.2.59

The dedicated QA phones (MOBI-48) and forward-only installs (MOBI-51), on top of v1.2.58. A release or `hosts:install` can no longer take a host back to an older hub: the catch-up on big-chungus lost the S24's QA pass on 2026-11-26 when an install put `current` back on v1.2.58, which predates it.

### What changed

- The catch-up brings every dedicated QA phone (the private QA file's `dedicated` entries; today the S24) to the current build of every hub app, under the phone's own lock, with `adb install -r --user N` for its `allowed_users` only, the same sha256, signer and no-downgrade checks as the S26 and a version and `base.apk` sha256 readback. A phone that is away or busy reads `pending` and never fails a run. One Bloodbank event per status change, `data.trigger: catch-up`, on the deploy's correlation. State: `~/.local/state/mobile-deploy-hub/qa-delivery.json`; `catchup.mjs qa-retry <lock> <slug>` clears a parked build.
- `hub-device lease|run` on a dedicated phone takes a hub-owned adb server on a fixed port (`HUB_QA_ADB_PORT_BASE`, default 5060, plus the phone's place in `android_extra`), started and reaped under the lease, and hands the port to QA tools as `ANDROID_ADB_SERVER_PORT`. Another adb server holding the phone's USB interface is named in the away reason and never stopped.
- `tools/catchup/units/install.sh` records the installed commit (`releases/<ref>/.hub-commit`) and refuses to move `current` back to an ancestor of the installed commit (exit 3, `HUB_INSTALL_REFUSED`, both refs named) unless `--allow-downgrade`; `hosts:install` passes the flag through, writes the record for the Mac's copy, and stops at a refusal before it touches the Hub API or the Host Agent.

### Rolling back

Move `v1` back as the tag's `Roll back:` line says, then run `mise run hosts:install -- --allow-downgrade` from a clean checkout at the older tag if that checkout's installer is this release's or newer. An older tag's own installer predates the guard and needs no flag.

## v1.2.58

Epic 9 (the Mac and its iPad, visible and leasable from big-chungus), on top of v1.2.57. Agents, Holocene's future board and Jarad can see the Mac's `ios-lane` and take it from big-chungus without ssh by hand. The Mac's lock dir stays authoritative: `mac-ios` lives on the Mac's disk and the Mac renders its own state, so every Queue timestamp on it comes from the Mac's clock. Every cross-host action is a forward to the owning host's own loopback service, and the Mac pushes only changes, never a stream, because it is a laptop that sleeps. `contract` stays 1: every change to `docs/hub-api-contract.md` is additive. Deploy jobs and the iPad catch-up are unchanged (AD-22, AD-25): nothing under `tools/ci/commands/` or `tools/catchup/` imports `claims.mjs`, the Registry, the Hub API, the Host Agent or `hub-client`, or calls a service (`tools/deploy-path.test.mjs` asserts it), and `HUB_MAC_BUSY` is still reported as success.

### What changed

- `tools/hub-client.mjs` is the one cross-host transport: `ssh -T -o BatchMode=yes -o ConnectTimeout=<api.peer_connect_timeout_s> ...` to the peer's loopback, running `hub-client.mjs relay <method> <path>` from the peer's installed release (the host alias comes from the host key). Its relay carries the body and a stdin heartbeat every `api.stream_keepalive_s`, so a forwarded wait is one chain end to end and a dead ssh leg is a cancel on the far side. A host that does not answer is `HUB_DEVICE_AWAY` (exit 75, `reason: host-unreachable`) with the connect timeout in the message; a call is bound by its wait plus 30 s.
- The Host Agent: the Mac's own service, `tools/host-agent/server.mjs`, on `127.0.0.1:8795` only (`api.host_agent_port`). `GET /health`, `GET /status` (the Mac's own view, rendered on the Mac's clock), and the Hold routes `/leases`, `/leases/{id}` and its `extend`, `release` and `force-release`, `/requests/{id}/cancel` and `/reservations/{run_key}/force-release` for its host only; `/registry/*` and everything else is 404. The iPad's Reachability is read through `devicectl` on request only, never by a timer.
- Forwarding: an action on a Resource runs on that Resource's host and no host writes another host's lock dir. A forward is the public route plus the header `X-Hub-Forwarded` and a carried `resource` (`{id, lock, host, rev, retired_at}`); a request that names a Resource of another host there is `HUB_WRONG_HOST`, and a forward is never forwarded again. The Hub API, the Host Agent and `hub-device` all forward through one module, `tools/device/forward.mjs`; `hub-device` with `--resource` forwards `release`, `extend`, `cancel` and `force-release`.
- `lease ipad` and `lease mac` take the `ios-lane` (lock `mac-ios`), capped at 60 min like a deploy target. `lease ipad` needs the iPad's Reachability `reachable` unless `--no-connect` is given (the iPad gate is on `ipad` only); `lease mac` needs only the host. Exit codes and `HUB_DEVICE_*` lines are as today.
- `POST /agent/push` (`AgentPushAck`): the Host Agent pushes changes and only changes, through `hub-client`: at its own start, when its lock dir or event dir is written (one push per burst, at most 250 ms after the first write) and when the iPad's Reachability reading changes. There is no timer or poll, and a failed push is one `HUB_AGENT_PUSH_FAILED` stderr line, never retried on a timer. `/status.hosts.mac` is the pushed view and `stale` comes from the push's age on the reader's clock.
- An unreachable host reads `offline` and fails fast: a forward that fails at the ssh leg marks the host unreachable, every Resource on it reads `offline` (`source: host`) in `/resources` and `/status`, and an action on it fails at once as `HUB_DEVICE_AWAY` `host-unreachable`, with no place in line. The Hub API appends one `host-reachability` event `{host, from, to, reason}` per change, retries only when a push arrives or a request comes 5 x `registry.reachability_max_age_s` after the failure (judged at request time, no timer), and a push or an answer restores the host with one event.
- The Host Agent runs on the Mac as its own LaunchAgent, `sh.delo.mobile-deploy-hub.host-agent`, from `releases/<ref>` (never `current`), `KeepAlive {SuccessfulExit: false}`, `RunAtLoad`, `LimitLoadToSessionType Aqua`, no `StartInterval`, logs at `~/Library/Logs/mobile-deploy-hub/host-agent.out.log` and `host-agent.err.log`, Node >= 24.15. `tools/hosts/units/install.sh <ref>` renders `*.plist` beside the catch-up's label, which it never touches. `mise run hosts:install` gains two steps after the Mac's catch-up: the host agent (bootout then bootstrap, then `/health` read back through `hub-client` as `mobile-deploy-hub-host-agent` at this release and contract) and services agree (both services' `/health` must report one `contract` and one `hub_version`).
- `mise run hosts:smoke -- --lanes` is the live pair check, opt-in: for every lane another host owns (the Mac's `ios-lane`), it takes the lane through `hub-device` from big-chungus (forwarded, `--no-connect --wait 0 --for 2m`, only when the lane is free), requires the Lease to show in the Mac's own view of `status --json` within 10 s with the Mac's `started_at`, requires that big-chungus wrote no lock for it, releases it with `--resource` and requires the lane free again. It logs `HUB_SMOKE lanes: ios-lane on mac held as <id> (mac clock started_at <iso>, <n> ms from this host), shown in <n> ms, free again in <n> ms`. It is opt-in because a sleeping laptop fails it and the lane is a deploy target; the `HUB_SMOKE_OK` line is unchanged.

Rolling back is `hosts:install` of `v1.2.57`, after one extra step, because this release adds the Host Agent's LaunchAgent plist and `v1.2.57`'s installer does not know it: move `v1` back, run the tag's computed `Roll back:` line's `ssh hub-mac 'launchctl bootout gui/$(id -u)/sh.delo.mobile-deploy-hub.host-agent; rm -f ~/Library/LaunchAgents/sh.delo.mobile-deploy-hub.host-agent.plist'`, then run `mise run hosts:install` from a clean checkout at `v1.2.57`. No systemd unit is added, so there is no `systemctl disable` step. Leases, Reservations and the Registry are on disk and untouched; `v1.2.57`'s Hub API has no `/agent/push`, so the Mac reads `unavailable` in `hub-device status` again.

### Test changes you will see

- `tools/ci/v11.test.mjs`: the v1.2.58 notes test. `tools/deploy-path.test.mjs`: the deploy path imports none of the Host Agent, `hub-client` or the forwarding module.
- `tools/device/claims.test.mjs`, `tools/device/lease-match.test.mjs`: the lane's cap and device gate, and a Resource of another host. `tools/hostkey.test.mjs`, `tools/hosts/hosts.test.mjs`: the host agent and services agree steps, the host key of each host.
- `tools/hub-api/cancel.test.mjs`, `tools/hub-api/extend-release.test.mjs`, `tools/hub-api/force-release.test.mjs`, `tools/hub-api/leases.test.mjs`: the Hold routes forward a Resource of another host. `tools/hub-api/contract.test.mjs`: the Host Agent routes and `POST /agent/push` are in the contract's tables and their key sets are checked against both route tables. `tools/hub-client.test.mjs`: the relay, the heartbeat and `host-unreachable`.
- `tools/hosts/smoke.test.mjs`: the lanes phase, `--lanes` and the entry flag.
- New suites: `tools/device/{forward-cli,forward,lease-lane}.test.mjs`, `tools/host-agent/{push,server}.test.mjs`, `tools/hub-api/{agent-push,forward,unreachable}.test.mjs` and `tools/hub-client-forward.test.mjs`.

## v1.2.57

Epic 8 (see every hold and waiter live), on top of v1.2.56. Agents, Holocene's future board and Jarad can read one status document and one change-driven stream of every Resource's Reachability, Hold and Queue, and the Hub API can be restarted at will without losing anything. The read half is two Hub API routes on one Claims library: `statusView` renders a host from disk, and nothing recomputes a queue position or an ETA. `contract` stays 1: every change to `docs/hub-api-contract.md` is additive, and `hosts:install` now reads it back. No service unit is added: `mobile-deploy-hub-api` is the unit v1.2.53 installed, and `mise run hosts:install` restarts it onto this release.

### What changed

- `GET /status`: one document, `{format, contract, hosts: {<host key>: view}, registry, stale, checked_at}`. Each Resource shows its Reachability (`reachable`, `unauthorized`, `offline`, `absent` or `unknown`), its Hold (Claimant, kind, why, since, `expires_at` and the new `expected_end`, never later than the expiry) and its Queue (position, Claimant, since, the Reservation or queued request); deploy targets are marked and a waiting Pool request is listed once. Everything that passes with time (expiry, grace, staleness) is derived from `now` on every read. For the `service` audience the serial, udid and adb id of a QA device are `null`. Until Epic 9 the document holds one host, `linux`; `hub-device status` on big-chungus adds the Mac from `/status` when the API answers and lists it `unavailable` (`api-down`, `not-served`, `bad-answer`) otherwise.
- `GET /stream`: the Candybar SSE wire (`text/event-stream`, `Cache-Control: no-store`, `X-Accel-Buffering: no`). Every connection starts `retry: 3000`, then its opening frame: `ready` (the whole `/status`) for a new connection, `reset` (`reason: unresumable`, the whole `/status`, after which the client refetches `/history`) for an unknown boot, a malformed id or an evicted one. Frames are `id: <boot>-<seq>` (12 hex characters minted at start), one-line JSON; types `status` (the whole document, absolute) and `event` (one Event Log line, deduped by its id). An exact resume with `Last-Event-ID` replays strictly after it from a ring of the last 1024 frames. A `: keepalive` comment goes out after `api.stream_keepalive_s` (15 s) with nothing sent, owned by the open connection.
- A change reaches subscribers within 2 s, from any process: the service watches the lock dir, `emulators/`, every `<name>.lock`, `<name>.queue` and `<name>.reservations` and the event dir with `fs.watch`, and any notification schedules one re-read after a trailing debounce of at most 250 ms (an `event` frame per new Event Log line, then a `status` frame). No frame is emitted for a change only time causes.
- Reads and waits never block the event loop: the `/proc` scan, the emulator inventory, the adb queries and the service-side waits run in a worker thread, or use the cached process-start seam, and a read answers from an in-memory snapshot. The service holds one `host:track-devices-l` socket on the hub's adb server (never starting a server, never by timer): while it is open the readings are live (`source: track`); when it closes one `reachability` event (`reason: track-lost`) is written per Resource and the probe takes over until the next request reopens it.
- Restart safety: the disk (the lock dir and `registry.json`) is the only state, so no Lease, Job Hold, Reservation or Registry entry is lost, and the emulators the service started keep running (`KillMode=mixed`, the `heavy` scope). On `SIGTERM` an open wait is answered `HUB_API_RESTARTING` with `retry: requeue`; after a crash `hub-client` treats a connection reset during a wait the same way (`requeueable(error)` is the one predicate a waiting caller uses to place the wait again with the same id, and a dead process's waiter ticket no longer blocks that id). A second service exits `HUB_API_ALREADY_RUNNING`. A new boot id means an old `Last-Event-ID` gets `reset`.
- `mise run hosts:install` now reads `contract` back as well as `hub_version`: it succeeds only when `/health` names this release and the code's one `HUB_API_CONTRACT`, and its line prints both (`<ref> serves 127.0.0.1:<port>, contract 1 (...)`). `mise run hosts:smoke` requires the same in its health step.
- `mise run hosts:smoke` gains a stream phase (on by default; `--no-stream` skips it): on the smoke phone, `GET /stream` opens (`retry: 3000`, then `ready`), a `hub-device` Lease shows in a `status` frame within 2 s, the release shows in another, and a `: keepalive` arrives while the stream is idle. `mise run hosts:smoke -- --restart` adds the restart half: it restarts the unit mid-session, then requires the old stream to end, `/health` to answer as this release and contract, the Lease to be still held, and a reconnect with the old `Last-Event-ID` to open `reset` on a new boot. It bounces the service (a wait in flight is answered `HUB_API_RESTARTING` and requeues), so ask for it at release time, not after every install. The `HUB_SMOKE_OK` line is unchanged.

Rolling back is `hosts:install` of `v1.2.56`: move `v1` back, then run `mise run hosts:install` from a clean checkout at `v1.2.56`; no `systemctl disable` step is needed, because no unit is added (the tag's computed `Roll back:` line has no stop step). `v1.2.56`'s service has no `/status` or `/stream`, so a reader of either gets a 404 until it is installed again; Leases, Reservations and the Registry are on disk and are untouched by the rollback.

### Test changes you will see

- `tools/ci/eta.test.mjs`: `expectedEnd` (the Hold's end from the one ETA, never past `expires_at`).
- `tools/clock.test.mjs`: the stream's one-shot change debounce joins the keepalive as a named clock in `tools/hub-api/stream.mjs`, and the comment stripper moved to `tools/ci/lib/source-scan.mjs`.
- `tools/device/claims.test.mjs`: `status --json` carries `remote_hosts`, the client's `HUB_API_RESTARTING` has the exit table's code, and `checkLeaseId` ignores a dead process's waiter ticket.
- `tools/device/hub-device.test.mjs`: the month of Event Log fixtures moved to `writeMonthOfEvents` in `tools/ci/test-fixtures.mjs` (no assertion changed).
- `tools/device/status-view.test.mjs`: remote hosts from `/status` and `expected_end` on every Hold.
- `tools/hub-api/contract.test.mjs`: `GET /status` and `GET /stream` are in the route table and their key sets are asserted against handler output, with a map notation (`a.{name}`) for keyed objects.
- `tools/hub-client.test.mjs`: a reset during a wait is `HUB_API_RESTARTING` with `retry: requeue`, and the other failures of a wait keep their codes.
- `tools/hosts/hosts.test.mjs`, `tools/hostkey.test.mjs`: the `/health` fakes answer `contract` 1, and the readback rejects another contract; `tools/hosts/smoke.test.mjs`: the stream phase, `--restart` and the entry flags.
- New suites: `tools/ci/process-start-seam.test.mjs` and `tools/device/track-devices.test.mjs`, and `tools/hub-api/{snapshot,event-loop,track,stream,changes,status,restart}.test.mjs`.

## v1.2.56

Epic 7 (Leases through the API, cancel and force-release), on top of v1.2.55. Agents and Jarad can take, wait for, extend, release, cancel and force-release holds through the Hub API with the semantics of `hub-device`, without a shell on big-chungus: the routes and the CLI verbs are two front doors on one Claims library (`tools/device/claims.mjs`), and `lock.mjs` stays the only protocol writer. `contract` stays 1: every change to `docs/hub-api-contract.md` is additive. No service unit is added: `mobile-deploy-hub-api` is the unit v1.2.53 installed, and `mise run hosts:install` restarts it onto this release.

Two limits to know before you use it:

- A Job Hold (a deploy job's lock, or its place in line: a `job` or `hub-job` Hold, ids `job:...`) cannot be force-released, released, extended or cancelled through the hub, by the API or by `hub-device`. The answer names the run and points to `gh run cancel <run> --repo <repo>` (`HUB_FORCE_RELEASE_JOB`, or `HUB_DEVICE_JOB_ID` for a `job:` id; a local run or the catch-up says to stop the process). Deploy jobs never call a service to release their Reservation: `announce` and the ssh `reservation release` verb are unchanged, and `tools/deploy-path.test.mjs` fails if a deploy-path file names the force-release route or passes an actor to `releaseReservation`.
- A Lease on a deploy target (the S26, `adb`) is capped at 60 min in total, and any Lease at 48 h; a longer request is refused naming the cap and pointing to the S24 or an emulator. An extension is refused while anyone waits (`HUB_LEASE_EXTEND_REFUSED`, `reason: waiters`; `cap`, `too-long` and `expired` also refuse), unless it is sent with an override that says why, which skips the waiters check and nothing else.

Rolling back is `hosts:install` of `v1.2.55`: move `v1` back, then run `mise run hosts:install` from a clean checkout at `v1.2.55`; no `systemctl disable` step is needed, because no unit is added (the tag's computed `Roll back:` line has no stop step). An API Lease already taken keeps its expiry under `v1.2.55` (it is a lock with `holder_pid: null` and an `expires_at`) and ends at that time; `v1.2.55`'s service has no Hold routes.

### What changed

- Hub API routes (all additive, Lease views through `leaseView`): `POST /leases` (take, with `wait_ms` and a client-minted `id` to wait; by word, Resource id or `match`; `claimant_kind` `agent` or `person`; phones and emulators), `GET /leases/{id}`, `POST /leases/{id}/extend`, `POST /leases/{id}/release`, `POST /leases/{id}/force-release` (a Lease, or an emulator slot `emulator-<n>`), `POST /requests/{id}/cancel`, `POST /reservations/{run_key}/force-release`. Loopback only, `snake_case`, problem+json errors with `code`, `exit` and `reason`.
- API Leases are lock-only and expiry-bound: a phone Lease is `hub-device lease <word> --no-connect` (no `adb_id`), is never reclaimed on a service restart, and status shows its `holder`, never the service pid. The service strips every `GITHUB_*` variable from its environment. A wait keeps its HTTP connection open and is bound to it: a disconnect withdraws the place in line (`cancel`, `reason: aborted`), a Hold granted after the socket closed is released at once, and `SIGTERM` answers open waits `HUB_API_RESTARTING` (`retry: requeue`).
- `hub-device` verbs on the same library: `extend [<id>] --for <dur> [--override <why>]`, `release <id>` (refuses a `job:` id, exit 2), `cancel <id> [--resource R] [--pool P] [--why <text>]`, `force-release <id> --why <text>`, `force-release emulator-<n> --why <text>` and `force-release --reservation <run_key> --why <text> [--name adb|mac-ios]`. Every manual action records `actor {holder, via}` and `why` on its event; a force-release writes one `force-release` event (`hold_kind` `lease`, `reservation` or the emulator slot's Lease) with `lease_id` or `run_key`, `held_ms`, `actor` and `why`.
- The emulator Pool through the API: the emulator boots and tears down in a worker thread, so no other request waits for it. The Pool's size is the `emulator-pool` file, the Registry's `pools.emulator.size`, then 2 (each 1 to 8; `HUB_EMULATOR_POOL` is the CLI's alone).
- `mise run hosts:smoke` gains a holds phase (on by default; `--no-holds` skips it): the same Hold sequence through the API and through `hub-device` on one target, `status --json` read after every step, and the two traces required equal: take A, B waits first in line, extend A refused while B waits, force-release A and B is granted, extend B by exactly 60 s, release B and the target is free. By default it runs on the smoke phone, so it touches no real device and can run after every `hosts:install`; `hosts:smoke -- --holds-on s24` runs it on the S24 (the target must be free with nobody waiting, else nothing is taken). Its ids are `smoke-<id>-<a|b>-<api|cli>`, its holder `hosts:smoke`, and a failure releases every id it started before it retires the phone. The `HUB_SMOKE_OK` line is unchanged.

### Operator-visible changes

- `HUB_LEASE_EXTEND_REFUSED` now exits 76 (busy), not 1, on `hub-device extend` and in the API's `exit`; the refusal names each waiter and its place. An extension at or after `expires_at` is refused (`expired`); extending a Lease that does not exist is `HUB_LEASE_NOT_FOUND` (exit 2) with `reason` `waiting` or `unknown`, where it was `HUB_LEASE_LOST`. `HUB_LEASE_LOST` (exit 1) now means the lock changed hands between the read and the write.
- `hub-device lease phone` with every phone held says `HUB_DEVICE_BUSY phone host lock s24 is held by ...; host lock adb is held by ... (every phone is held); gave up after <n>s`: each held member is named with the library's own `host lock <name> is held by` wording, the same text the API puts in `detail`.

### Test changes you will see

- `tools/device/claims.test.mjs`: `HUB_LEASE_EXTEND_REFUSED` exits 76 (it was 1); an extend of a waiting or unknown id is `HUB_LEASE_NOT_FOUND` (it was `HUB_LEASE_LOST`); `HUB_LEASE_LOST` is only a change of hands; the exit table lists the new codes; the Pool size order has its own test.
- `tools/device/hub-device.test.mjs`: the `phone` busy line keeps `host lock <name> is held by` for each member (one assertion).
- `tools/device/lease.test.mjs`: `claimantKind` and `actor` on the owner record and the events.
- `tools/ci/pool-request.test.mjs`: a Pool timeout keeps the `host lock <name> is held by` wording for every held member, and tickets carry `claimant_kind`.
- `tools/device/emulator.test.mjs`: the emulator fixtures moved to `tools/device/emulator-fixtures.mjs` (no assertion changed).
- `tools/deploy-path.test.mjs`: no deploy-path file force-releases a Reservation or names its route (AD-25).
- `tools/hub-api/contract.test.mjs`: the AD-42 Hold routes are frozen with their field lists.
- New suites: `tools/ci/extend.test.mjs`, `tools/ci/cancel-request.test.mjs`, `tools/ci/force-release.test.mjs` and `tools/hub-api/{leases,waits,extend-release,cancel,force-release,reservation-force-release,emulator-lease,emulator-force-release}.test.mjs`; `tools/hosts/smoke.test.mjs` covers the holds phase.

## v1.2.55

v1.2.54 plus an installer readback fix. v1.2.54 is on `v1` with all six dry runs green, but its `mise run hosts:install` reported `HOSTS_FAILED hub api on big-chungus` although the service was up and healthy: the readback waited for `/health` to say `service: hub-api`, while the server answers `mobile-deploy-hub-api` (the name in `docs/hub-api-contract.md`). The tests faked the readback with the same wrong name, so they agreed with it.

### What changed

- `installHubApi` (`tools/hosts.mjs`) checks `/health` for `HUB_API_SERVICE` from `tools/hub-client.mjs`, and the server's `SERVICE` (`tools/hub-api/routes.mjs`) is that same constant, so the server, the installer's readback and `hosts:smoke` share one name. The failure line now reads `did not report mobile-deploy-hub-api <ref> within 10s`.
- Rolling back is the same as for v1.2.54: the `Roll back:` line names `v1.2.54`.

### Test changes you will see

- `tools/hosts/hosts.test.mjs` and `tools/hostkey.test.mjs`: the `/health` fakes answer with `HUB_API_SERVICE`; the timeout test matches the new wording.

## v1.2.54

v1.2.53 (Epic 6: the Registry and the Hub API) plus a dispatch retry. v1.2.53 was tagged and rolled back, never on `v1`: no lane ran. GitHub answered the dispatch of Tower's release dry run with `HTTP 500` (`could not create workflow dispatch event`), and the release took the failed dispatch as a red dry run. Everything in the v1.2.53 section below ships in this pin, including its install steps and its rollback to `v1.2.52` with the `systemctl --user disable --now mobile-deploy-hub-api.service` step; install it on both hosts (`mise run hosts:install` on big-chungus), then run `mise run hosts:smoke`.

### What changed

- `dispatchRun` (`tools/deploy.mjs`), the one dispatch path for `mise run deploy`, the release dry runs and `ship`, sends a DRY dispatch again when GitHub answers it with a 5xx or drops the connection: at most twice more, each only after waiting up to 30 s for the dry run the failed attempt may have started anyway (a failing run list during that wait counts as nothing seen yet). If that run appears it is used (`DEPLOY_DISPATCH_RECOVERED` / `SHIP_DISPATCH_RECOVERED`) and nothing is sent again; otherwise it logs `DEPLOY_DISPATCH_RETRY attempt <n> of 3: ...` and sends again. A REAL dispatch is never sent twice (a run GitHub created late would be a second real run and a second bump): it fails as before. A 4xx (bad inputs, no such workflow) is thrown at once, as before.

### Test changes you will see

- `tools/ci/v11.test.mjs`: two new tests for the retry (5xx with and without a run started, a failing run list, a foreign REAL run never adopted, a real dispatch never resent, 4xx, three 5xx) and for the front door riding out one `HTTP 500` on a dry run. No existing assertion changed.

## v1.2.53

Epic 6 (Jarad registers a device and every agent can use it), on top of v1.2.52: the Registry and the Hub API. This release installs a service on big-chungus: `mobile-deploy-hub-api`, a systemd user service on `127.0.0.1:8794`, the Registry's only writer. The Mac gets no service: only the `hub-device` and `host-key` changes (its Host Agent is Epic 9); `mise run hosts:install` on big-chungus installs both hosts as before.

The deploy path ignores the Registry and the API (AD-25). The workflow, `actions/hub`, `tools/ci/commands/*` and `tools/catchup/*` never import the Claims library, `tools/registry/*`, `tools/hub-api/*` or `tools/hub-client.mjs` (`tools/deploy-path.test.mjs` and conformance check it), so what a deploy may install and where it may go is unchanged: deploy targets change only by hub release (`devices.json`, `policy.json`), never by a Registry write. A stopped API only disables Registry writes: `hub-device lease`, `run`, `release` and `status` never call it, and `registry list` reads `registry.json` from disk, so holds keep working and no deploy waits on it. A write with the API down fails plainly (`HUB_API_DOWN`, exit 1; `HUB_API_UNKNOWN` when it may have applied).

Rolling back is `hosts:install` of `v1.2.52`, with one extra step first: `v1.2.52`'s installer knows no Hub API unit, so it would leave the service running from `releases/v1.2.53`. Move `v1` back to `v1.2.52`, run `systemctl --user disable --now mobile-deploy-hub-api.service` on big-chungus, then run `mise run hosts:install` from a clean checkout at `v1.2.52` (it installs the Mac through hub-mac). The tag's own annotation carries the computed `Roll back:` line, which now names that stop for every service unit a release adds and its rollback target lacks. `registry.json` and the `registry-*` events stay in the lock directory and are harmless to `v1.2.52`: its `lock.mjs` skips event names it does not know, and its `hub-device` reads the lock directory by lock name, so it leases the S24 and the S26 and ignores a registered phone.

### What changed

- The Registry. `<lock dir>/registry.json` (mode 0600, `{format, rev, resources, pools}`) holds every Resource the hub knows, written only by the Hub API with `if_rev` checks. At each start the service seeds it from `devices.json` (seeded identity, lock, name and `deploy_target` follow the file; Capabilities, retirements and runtime Resources are kept; a Resource `devices.json` drops is marked `seed_missing`, never deleted). The QA phones are imported once, when the file is first created, as `dedicated_qa`; their serials, UDIDs, adb ids and `allowed_users` never reach the file, an event or an API answer. A missing or unreadable file falls back to the in-memory seed, and an unreadable one is never written.
- The Hub API (`tools/hub-api/server.mjs`, contract in `docs/hub-api-contract.md`, contract 1): `GET /health`, `/resources`, `/resources/{id}`, `/pools`, `/discovery`, and `POST /registry/resources` (register), `/registry/resources/{id}` (edit) and `/registry/resources/{id}/retire`. Loopback only, `snake_case` JSON, `application/problem+json` errors with `code`, `exit` and `reason`, `Cache-Control: no-store`. A second instance is refused on the port bind (`HUB_API_ALREADY_RUNNING`). Each `/resources` row carries a `reachability` reading from a cache the service refreshes in the background (a read never waits for a probe).
- `hub-device registry add|edit|retire|list`. `add` mints `res-<slug>` ids and locks that are never reused; a phone needs `--model`; a duplicate serial or UDID among live Resources is refused with the holder's id, and a reserved, taken or malformed name with a machine-readable reason (exit 2). Seeded Resources cannot be retired or have their identity edited (a hub release changes them). `retire` hides a Resource once it is idle: it keeps its Hold, serves queued waiters and refuses new takes (`HUB_RESOURCE_RETIRED`, exit 2, `reason` `retired` or `seed-missing`). `registry add` prints `HUB_DEVICE_REGISTERED <id> <name>`, `edit` `HUB_DEVICE_EDITED <id> <name>`, `retire` `HUB_DEVICE_RETIRED <id> <visibility>`, then `HUB_DEVICE_REV <rev>`.
- A registered phone is leasable by name or by Resource id on the next call, with no release and no reinstall (the fleet is read from `registry.json` on every call), and it joins the `phone` word after the S24 and the S26 (`dedicated_qa` ones only when asked for by name or `dedicated_qa`). One registered without a serial leases only with `--no-connect`.
- Event Log. New names `registry-add`, `registry-edit`, `registry-retire`, `reachability`, `host-reachability`, `prune` and `force-release`, and additive fields `resource`, `actor {holder, via}` and `why`. Each change is logged exactly once, with an id a consumer can resume from. Old pins skip the names they do not know.
- `hub-device discover` and `GET /discovery` list the devices on the hub's adb server that no live Resource names (read only; a QA phone is never listed), so a freshly paired phone is visible before anyone registers it.
- The service runs from a release, never from a checkout: `hosts:install` puts `releases/<ref>` in place, renders `~/.config/systemd/user/mobile-deploy-hub-api.service` for it (`Type=simple`, `Restart=on-failure`, `KillMode=mixed`, no timer), enables and restarts it, and reads `/health` back for at most 10 s until it answers as this release. A stop never kills an emulator: on Linux every emulator and adb server the pool launches goes through `heavy`, which gives each its own systemd scope.
- `policy.json` gains the strict `api` block (`hub_api_port` 8794, `host_agent_port` 8795, `stream_keepalive_s` 15, `peer_connect_timeout_s` 5); no rule a deploy reads changed.
- `mise run hosts:smoke` (new, `tools/hosts/smoke.mjs`): after `hosts:install`, run it on big-chungus. It reads `/health` as this release, lists the Registry, registers a test phone `smoke-<id>`, leases it by name within 60 s, checks the `phone` word and `status` list it, releases it, retires it and checks it is gone, and ends `HUB_SMOKE_OK <ref> <id> leasable after <n> ms` (exit 1 and `HUB_SMOKE_FAILED <step>: ...` otherwise; a failure after the register releases and retires first). It is a separate command on purpose: every run leaves one retired record in `registry.json` (names and ids are never reused).
- The release tool: the `Roll back:` line also names `systemctl --user disable --now <unit>` for each `tools/hosts/units/*.service` this release adds and the rollback target does not have, before the `hosts:install` of the target.

### Test changes you will see

- `tools/ci/reservation.test.mjs`: a set-aside unreadable Reservation is now one `prune` event before the `claim` (Story 6.1).
- `tools/device/emulator.test.mjs`: a fake `heavy` goes first on PATH, plus one seam test (Story 6.11).
- `tools/device/hub-device.test.mjs`: one added test, "lease, status and release work with the Hub API down" (Story 6.8).
- `tools/hostkey.test.mjs`: the `hostsInstall` tests answer the Hub API `/health` and pass `home` (Story 6.11).
- `tools/ci/test-fixtures.mjs`: `heavyShim`, and `hermetic()` puts it first on PATH.
- `claims`, `lease-match` and `policy` gained cases; new suites cover `tools/hub-api/*`, `tools/hub-client.mjs`, the Registry store, changes, seed and view, the Event Log vocabulary, the no-new-clock rule, `tools/hosts/*` and the smoke.

## v1.2.52

Epic 5 (agents can tell which phone is free, and wait in line for one), on top of v1.2.51. Nothing in this release is a service: everything runs inside `hub-device` and `lock.mjs` on the host that runs it, and nothing listens, polls or starts at boot. The deploy path (the workflow, `actions/hub`, `tools/ci/commands/*`, `tools/catchup/*`), `policy.json`'s rules, the Queue protocol, the Event Log format and every `HUB_DEVICE_*` line, exit code (75 away, 76 busy, 2 usage) and existing `--json` key are unchanged. Install it on both hosts (`mise run hosts:install`); that also writes each host's key.

Rolling back is `hosts:install` of `v1.2.51`: move `v1` back to `v1.2.51` and run `mise run hosts:install` on big-chungus from a clean checkout at `v1.2.51` (it installs the Mac through hub-mac). The tag's own annotation carries the computed `Roll back:` line, from where `v1` pointed before this release. An older pin keeps working against what this release writes (new fields and files are additive): `v1.2.51`'s `lock.mjs` reads the lock directory and Event Log of this release, sees a `phone` Pool ticket as an ordinary waiter ahead of it (and so waits behind it and refuses an extension while it waits), and ignores the `resource` field.

### What changed

- One Claims library (`tools/device/claims.mjs`). `hub-device` keeps only argument parsing and output; resolving a name, taking a Lease or a phone, releasing, extending, the 48 h and 60 min bounds and the code-to-exit table live in the library, so the CLI and the later services refuse and report the same action the same way. The deploy path never imports it (a conformance table in `tools/deploy-path.test.mjs` checks).
- Names. `lock.mjs` has one `RESERVED` list and one `SLUG` rule (`devices.mjs`'s own list is gone); a `res-<slug>` lock is a Queued lock like `adb`. Every Hold event gains an additive `resource` field (the Resource the lock belongs to).
- `host-key`. `hosts:install` writes `~/.config/mobile-deploy-hub/host-key` (`linux` on big-chungus, `mac` on the Mac) and reads it back. A command that must know which host it is on, with no file or a file that disagrees with the OS, fails with `HUB_HOST_UNKNOWN` (exit 1). Until `hosts:install` has run after this release, `hub-device status` on that host shows every reading as `unknown` (and stale), and `hub-device discover` fails with `HUB_HOST_UNKNOWN`.
- `hub-device status`: every row of `phones`, `locks`, `waiters`, `reservations` and `emulators` has a `resource`, a `deploy_target` and a `reachability` `{state, checked_at, age_ms, stale}` beside the unchanged `presence`. `state` is `reachable`, `unauthorized`, `offline`, `absent` or `unknown`; `unknown` is never shown as `reachable`. The text view gets a `DEPLOY TARGET <resource> ...` line for each deploy target that is held, waited on or reserved. `stale` follows the new strict `policy.json` key `registry.reachability_max_age_s` (60).
- Status reads the phones on the adb wire only (`host:version`, `host:devices-l`): it never runs the adb binary, starts a server or connects. `deploy_target` is true for `s26` and `ios-lane`, false for `s24`, the emulators and `res-<slug>`.
- `hub-device discover` lists the devices adb sees that no declaration names, from the same read-only query, and says `no adb server` when there is none.
- `hub-device lease --match key=value[,key>=n]` asks for a phone by Capability (equality, `>=`, `<=`). No match is `HUB_NO_MATCH` and candidates on two hosts are `HUB_POOL_CROSS_HOST`, both exit 2; every match offline, absent or unauthorized is `HUB_DEVICE_AWAY` (75). A dedicated-QA phone is served only to a request that names it or asks for `dedicated_qa`; a deploy target whose cap the request exceeds is dropped.
- `phone` holds a place in line. `lease phone` and `run phone` write one identical ticket in every member's queue (the S24 and the S26, then Resources of kind `phone` on `linux`) and take the first member that serves them; the Event Log gets one Pool-level `request` and one `acquire`, `timeout` or `cancel`. It fails at once with `HUB_DEVICE_AWAY` only when every member is away. A request that ends up holding two members releases the later one (`reason: pool-duplicate`). `status` lists a Pool request once, with `pool` and `positions` in `--json`.
- No extension while anyone waits. The library's `extend` (`lock.mjs` `extendLease`; `hub-device` has no extend command) refuses with `HUB_LEASE_EXTEND_REFUSED`, naming every waiter with its position, while a Pool request waits in the Resource's queue or a waiter sits in the `emulator` gate behind an emulator slot; the extender's own ticket and a Pool request that already holds a member do not count.

### Test changes you will see

- `tools/device/hub-device.test.mjs`: the status fixtures answer on the adb wire (`wire-fixtures.mjs`) instead of through the adb binary, and the tests assert the binary never ran (Story 5.4).
- `tools/device/lease.test.mjs`: `body()` strips the additive `resource` field (Story 5.2).
- `tools/device/emulator.test.mjs`: unchanged. No `phone` ordering assertion changed (Story 5.8).
- New suites: `claims`, `lease-match`, `phone-queue`, `status-view`, `hostkey`, `names`, `pool-request`, `deploy-path`, and `tools/registry/*`; `extend`, `eta` and `policy` grew by this epic's cases.

## v1.2.51

v1.2.49 (story 3.5) plus an adb fix; install it on both hosts (`mise run hosts:install`). v1.2.50 was tagged and rolled back, never on `v1`: Tower's release dry run (45523879648) went red in `plan` because big-chungus's adb server died while it was starting (`daemon started successfully`, then `daemon still not running`), and the first `adb devices` failure killed the job.

### What changed

- `findPhone` (`lib/adb.mjs`), which the plan, the android lane, the gate, the catch-up and `hub-device` all use, retries a server that will not start or list: it logs `HUB_S26_ADB_RETRY poll <n>: <error>`, runs `adb start-server` again on the next poll and keeps waiting until the usual deadline. An adb that never lists once in the whole wait still fails with its own error (a broken adb is red, never "the phone is away"); a server that listed and then died ends as `HUB_PHONE_AWAY`, as before.

## v1.2.50

v1.2.49 re-released; no hub code changed. v1.2.49 was tagged and rolled back, never on `v1`: green-in-between's release dry run (45520180065) went red in the `ios` job when the Mac's network dropped. The app's `ios-build.py` timed out after 90 s reading its godot-tests status from big-chungus over ssh, and GitHub's artifact service timed out on the same job. Tower's dry run on v1.2.49 was green. Everything in the v1.2.49 section below ships in this pin; install it on both hosts (`mise run hosts:install`).

## v1.2.49

Story 3.5 (AD-22): iOS contention is red, and says who. Nothing here changes the Queue protocol, the policy, the deadline or `latest.json`; install it on both hosts (`mise run hosts:install`).

### What changed

- The `ios` job's two `mac-ios` takes (the device build, then the store IPA build) go through one `macLane` helper in `ios.mjs`. A wait that runs out before the hold is `HUB_LOCK_TIMEOUT`, rethrown, so the job goes red. The lock writes the one `timeout` event on the Mac with `reason: ios-lane-contention`; the receipt records `contention {lock: mac-ios, reason: ios-lane-contention, blocked_by}` (the same shape Android writes), the job summary lists the holder and the waiters ahead, and the log has `HUB_IOS_LANE_BUSY <device|store> code=HUB_LOCK_TIMEOUT`. An error raised inside a hold fails as before. The run's Reservation is kept for the rerun.
- A store-IPA take that times out after the iPad install was read back is reported at stage `deliver` with a failed `store` record (`mac-ios busy: the App Store IPA was not built; the iPad's delivery stands`). The iPad stays `installed`; only the store step is red.
- Public copies stay coarse. `publicReason(receipt)` (`lib/receipt.mjs`) turns the reason of a lane receipt that recorded `contention` for the wait that failed it into `mac-ios busy: the wait for it ran out (HUB_LOCK_TIMEOUT); the run summary names who held it` for the bucket receipts, `latest.json`'s failed reason and the Bloodbank event. Holder names stay in the receipt, the summary, the log and the Event Log.

## v1.2.48

v1.2.47 plus the Mac disk fix. v1.2.47 was tagged and rolled back, never on `v1`: green-in-between's release dry run stopped in `preflight-ios` with the Mac at 14.9 of the 15 GiB floor. Everything in the v1.2.47 section below ships in this pin; install it on both hosts (`mise run hosts:install`).

### What changed

- The iOS disk check frees stale DerivedData before it refuses. Every CI checkout path gets its own Xcode DerivedData folder (`<Project>-<28 letters>`, ~200 MB each), so every iOS run of every app left one behind until the Mac hit the floor (v1.2.4 died on it too). When `preflight-ios` or the `ios` job finds less than `mac.min_free_gib` free, it removes those per-project folders, oldest first and none used within a day, until there are 5 GiB above the floor, and logs `HUB_DISK_PRUNED <n> DerivedData folder(s) unused for a day; <free> GiB free now`. Xcode's shared caches (`ModuleCache.noindex`, SDK caches) are never touched, and a disk still short after that refuses as before.

## v1.2.47

Epic 3 (deliveries survive contention) and Epic 4 (know where you stand and how long it will be), on top of v1.2.46. The Queue protocol and the Event Log format are unchanged; nothing here needs both hosts on the same hub version at the same instant, but install it on both (`mise run hosts:install`).

### What changed

- Peek under a Lease. The catch-up and the deploy's device checks read the S26 without disturbing a Lease holder.
- `S26 busy` is pending. An Android delivery blocked by a Lease goes `pending` (not failed) and the catch-up delivers it in its turn.
- The catch-up takes its turn in the FIFO with the Leases, so contention-pending builds are delivered when the line reaches it.
- A newer installed build is refused with a name: `refused` is written to the Event Log, naming the Leases that held the device since the build went pending (`installed_by`).
- Enqueue ETA. Every ticket and `request` event carries an `eta` (`{lo_ms, hi_ms, low_data}`): the 25th to 75th percentile of matching past holds in the last `eta_window_days` (30), added along the Queue; fewer than `eta_low_data_min_holds` (20) matching holds widens it to the stated durations and sets `low_data`. Two new keys in the `queue` block of `policy.json`.
- Wait line. A waiter prints `HUB_LOCK_WAIT <name> held by <holder> position=<n> eta=<lo>-<hi>[ low-data]` in the job log (deploy jobs) or on stderr (`hub-device lease --wait`), only when its position changes or the range moves by more than a minute; at most one recompute every 5 minutes.
- `hub-device status`. Every waiter is listed by kind (Lease, `JOB <repo> run <run> job <job>`, `CATCH-UP`) with its position and live ETA, and a RESERVATIONS section shows each run's place, grace state and expiry. `--json` adds `waiters[].kind/repo/run/job/eta` and `reservations[]`; no key is renamed or removed. Status stays read-only and answers from one windowed read of the Event Log.
- `hub-device release job:<repo>#<run>.<attempt>/<job>` exits 2 with `HUB_DEVICE_JOB_ID ...` naming the run to cancel (`gh run cancel <run> --repo <repo>`). It never touched a job before; now it says why.

### Wording change you will see

The wait line is new text on the same `HUB_LOCK_WAIT <name> held by <holder>` prefix: it now ends with `position=<n> eta=<lo>-<hi>`. A caller that matched the whole line must match the prefix only (the old wait-line test was updated as an intended text change, AD-17).

- `hub-device release job:<repo>#<run>.<attempt>/<job>` used to exit 0 with `HUB_DEVICE_NOT_HELD`; it now exits 2 with `HUB_DEVICE_JOB_ID`. A script that checked `release`'s exit code for a job id now sees 2.

## v1.2.46

Freeze set of the v1a queue protocol (design AD-20): the Event Log from v1.2.45 (tagged, rolled back, never on `v1`), and all of Epic 2. v1.2.44 was the last release on `v1`; this one carries every change since it, in one pin so no pin ever holds half the format.

### Read this first: fairness needs this pin

Fairness holds only among runs on this pin and later. A run still on an older pin (a caller pinned to an exact earlier tag, or a job that started before `v1` moved) does not write tickets, Reservations or events in the new format and does not look at them, so it can take a device ahead of the Queue. Older pins age out within 30 days: every app's caller pins `@v1`, so each new deploy run moves to this pin by itself, and the last holdout is a run started from an old exact tag. Until then, treat the Queue as advisory for those runs. Install this release on both hosts (`mise run hosts:install`, from a clean checkout at the tag, on big-chungus and on the Mac): the Mac's `hub-device` needs the `reservation release` verb, and a Mac without it logs `HUB_RESERVATION_RELEASE_SKIPPED` and leaves the Reservation to its 180-minute ceiling.

### What changed

- Event Log. Every hold of a lock, ticket and Reservation writes one JSON line (`format`, `ts`, `host`, `host_id`, `hub_version`, `event`, `lock`, `hold_kind`, `claimant`, waits and holds in ms) to `HUB_EVENT_DIR/<YYYY-MM>.jsonl` on the host that owns the lock. Events are `request`, `acquire`, `release`, `reclaim` (a dead holder's lock taken back), `timeout`, `cancel`, `claim`, `grace`, `expiry`, `extend`, each written once by whoever won the unlink or rename that decided it. `hub_version` is the hub ref the run pinned.
- Queue. Deploy jobs (`plan`, `android`, `ios`), the iPad catch-up and every Lease take a ticket and are served first come, first served on `adb`, `s24`, `mac-ios` and the emulator slots. One `queueView` answers who holds, who waits and in which place; a ticket carries a machine identity and a liveness order, so a dead waiter never blocks the line.
- Reservations. The gate reserves `adb` for a run with an Android lane, and `preflight-ios` reserves `mac-ios` on the Mac, when the run starts, so a build does not lose its place while it compiles. Only the first Reservation in line blocks, and only for `grace_min` (10); the ceiling is `reservation_ceiling_min` (180). A lane releases its Reservation inside its last hold, before the lock is freed; `announce` backstops it, over ssh on the Mac. By hand: `hub-device reservation release --run <owner--repo--run> [--name adb|mac-ios]`. A failed lane keeps its Reservation, so `gh run rerun --failed` is served at the original place.
- Deadlines. A deploy job that waits in the Queue stops at `job_start + timeout - wait_margin_min - hold_allowance_min` and reports its own reason before GitHub kills it (a killed job ends `cancelled`: no `finally`, no `deliver-*`).
- Lease cap. A Lease on `adb` (the S26) or `mac-ios` may run at most `deploy_target_lease_max_min` (60 minutes). `hub-device lease s26 --for 2h` exits 2, naming the cap and pointing at `s24` or an emulator; `lease phone` over the cap skips the S26. `s24`, emulators and every other lock keep the 48 h limit. A Lease can be extended only by `extendLease`, which refuses while anyone waits (`HUB_LEASE_EXTEND_REFUSED`); there is no CLI verb yet (v1b). An owner rewrite checks the lock is still the writer's (`HUB_LEASE_LOST`).
- Concurrency groups. `android` and `ios` no longer carry a GitHub `concurrency` group (AD-21): the Queue orders them, and GitHub's group could cancel a pending job the Queue still held a place for. `plan`, `ios-export` and `deliver-*` keep theirs.

### Wording change you will see

A queued timeout now names the holder and, when anyone waits ahead, each waiter with its place, for a deploy job and the catch-up as well as a Lease; and every `withLock` and Lease timeout carries the code `HUB_LOCK_TIMEOUT`.

- Before (v1.2.44), a Lease: `host lock adb has 2 waiters ahead of lease <id> (held by ...); gave up after Ns`. A deploy job: `host lock adb is held by ...; gave up after N min. Another deploy is using the device; run again when it finishes.`
- Now, all three: `host lock adb is held by <holder>; 2 waiters ahead of <self> (1. <holder> (why), 2. ...); gave up after ...`; a deploy job's with its own deadline ends `gave up after M min, ahead of this job's N-minute timeout. ...`. With nobody ahead the wording is the old `host lock adb is held by ...; gave up after ...`.

Anything that matches the old sentence by regex must match the code (`HUB_LOCK_TIMEOUT`) instead. The catch-up's own idle checks were moved with it and still match.

### Proven by

`mise run check` is green on Node 24 and Node 26 (`mise run --tool node@26 check`; `check.yml` runs both), including two event-sequence tests: a whole deploy run (claim, request, acquire, release, Reservation release, every event stamped with the pinned `hub_version`) and a timed-out wait (request, timeout, `HUB_LOCK_TIMEOUT`, holder and waiters named).
