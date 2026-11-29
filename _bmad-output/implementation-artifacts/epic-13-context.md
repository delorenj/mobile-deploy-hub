# Epic 13 Context: The hub is watched without opening a port

<!-- Generated from planning artifacts. Regenerate with compile-epic-context if planning docs change. -->

## Goal

Give the hub the observability v1b deferred, without a listener, a hub timer, or an ssh to the Mac. A probe reads the Hub API's own answers, turns them into Prometheus metrics in a node-exporter textfile, and runs as a Candybar job on the one clock. It ships as its own hub release so the v1c close-out has series to alert on. The Prometheus alert rules are not part of this epic; they land in the closing epic (Epic 17).

## Stories

- Story 13.1: The probe reads the Hub API and writes the textfile
- Story 13.2: The probe runs as a Candybar job
- Story 13.3: Ship the probe release

## Requirements & Constraints

- The probe reads only the Hub API (`/health`, `/status`) through `tools/hub-client.mjs` and never ssh-es the Mac. The hub service itself writes no metrics file and opens no port. No Bloodbank Hold or starvation events are added.
- No new clock: the one recurring job is a Candybar manifest. No systemd timer, cron, or launchd `StartInterval`.
- Nothing alerts on the Mac, because a sleeping Mac is normal. The Mac's view age and unreachable state are exposed as series only, and the probe never reads the Mac directly.
- When the Hub API is down the probe writes `up 0` and no signal samples, and exits 0. The alerting decision belongs to Prometheus.
- Labels are bounded: `host` is a host key and `kind` is a fixed set. `lease_id`, `holder`, `run`, `request` and event ids never become labels.
- Backward compatibility: everything is additive to contract 1, so pinned readers are unaffected. A probe change reaches production only with a hub release.
- Tests are hermetic: a fake `fetchImpl` serves `/health` and `/status` fixtures, a temp dir receives the file, and nothing touches live hosts, ports or the live build bucket.

## Technical Decisions

- **Module:** `tools/probe/health-probe.mjs`. It depends only on `hub-client.mjs` and `node:` builtins. Write hub code as Node 24 ESM `.mjs`.
- **Textfile output:** the file is `mobile-deploy-hub.prom`. The target directory is an argument, defaulting to `~/.local/state/node-exporter-textfile`. Write to `.mobile-deploy-hub.prom.tmp` (the name must not end in `.prom`), set mode 0644 because node-exporter reads as `nobody`, then rename. Log `HUB_PROBE service=hub-api up=<0|1>`.
- **Series, exactly these:**
  - `mobile_deploy_hub_service_up{service="hub-api"}`.
  - `mobile_deploy_hub_probe_timestamp_seconds`.
  - `mobile_deploy_hub_peer_view_age_seconds{host}`, for every spoke host. The value is 0 when there is no `stale.<host>` key, otherwise the probe's clock minus `stale.<host>.since`. There is no sample when `since` is null.
  - `mobile_deploy_hub_peer_unreachable{host}`: 1 while `stale.<host>.unreachable` is non-null, else 0.
  - `mobile_deploy_hub_signals{host, kind}` with kind in `starving`, `pending`, `away`, `retire`. It counts the entries `/status.signals` serves whose `*_at` time (`starving_at`, `flag_at`, `suggest_at`) is at or before the probe's own clock, plus every `pending` entry.
- **Signals shape (from `/status.signals`):** `starving`, `pending`, `away` and `retire` are lists of entries keyed by `host`. They carry absolute times only, so the consumer compares them with its own `now` and the hub does no countdown. The `away` gate (unreachable-only) is already applied by the hub; the probe does not restate it.
- **Candybar manifest (13.2):** `.candybars/mobile-deploy-hub-health.candybar.toml` is a runner `exec` job. Its `argv` is the mise `node/24` path plus `tools/probe/health-probe.mjs` in the installed release tree that `hosts:install` maintains, never a working checkout. It has `schedule = "*/2 * * * *"` and a `timeout_s`. It sits beside the desk directory `.candybars/mobile-deploy-hub-health/`, like the iPad catch-up's. It must pass `uv run candybar doctor --repo . --live --json` with no policy finding.
- **Installed means proven:** a job counts as installed only when it is registered, read back through the Candybar API, and shown by one terminal invocation whose textfile write is verified. No competing native clock may exist.
- **Release (13.3):** `mise run check` is green on Node 24 and Node 26. Then `mise run release -- X.Y.Z` (every app's strict dry run is green, `v1` moves), then `mise run hosts:install` from a clean checkout at the tag on big-chungus. The Mac needs nothing from this release. Release notes state that the hub opens no port and writes no metrics file itself, that nothing alerts on the Mac, and that the Prometheus rules land with the v1c close-out.
- **Rollback:** disable the Candybar job first, then roll back with the release tag's `Roll back:` line.

## Cross-Story Dependencies

- 13.2 depends on 13.1 (the probe it schedules). 13.3 depends on both being on main.
- The Prometheus rules (a warning when the Hub API has been down 10 minutes or the probe timestamp is over 10 minutes old, with a promtool test) land in Epic 17 in the `33GOD/monitoring` repo. This epic only provides the series they alert on.
- The probe depends on the `/status.signals` and `stale.<host>` (with `since` and `unreachable`) fields that earlier v1c hub epics add. It reads them and never recomputes them.
- Live checks, such as node-exporter's next scrape, are operator checks and are counted as passed.
