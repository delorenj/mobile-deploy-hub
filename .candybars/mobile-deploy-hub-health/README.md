# mobile-deploy-hub-health (desk)

The clock of the hub health probe. Candybar on big-chungus fires `tools/probe/health-probe.mjs` every 2 minutes
(`*/2 * * * *`, America/New_York). The probe asks the Hub API for `/health` and `/status` through `tools/hub-client.mjs`
and writes `mobile-deploy-hub.prom` into `~/.local/state/node-exporter-textfile`, where node-exporter serves it. It
never touches the Mac and the hub itself opens no port and writes no metrics file.

It runs the installed tree, never a checkout: argv is the mise `node/24` binary plus
`~/.local/share/mobile-deploy-hub/current/tools/probe/health-probe.mjs`, and `workdir` is `current`. `mise run
hosts:install` maintains `current`, so a probe change reaches production only with a hub release. The probe reads the
policy file next to its own module, so it uses its release's policy. Every path is absolute: registering from any
checkout or worktree produces the same row.

## Created paused

The manifest has `enabled = false` (creation-time only). The job is resumed only after a release that contains the
probe is installed. Until then `current` (v1.2.65 at the time of writing) has no `tools/probe/`, and every fire would
fail. The proof of the first terminal run belongs to the release story (13.3).

```sh
candybar register -n mobile-deploy-hub-health      # created disabled
candybar show mobile-deploy-hub-health             # read-back: schedule, absolute argv, enabled false
candybar resume mobile-deploy-hub-health           # only after the release is installed
```

## Reading `candybar history`

| result | meaning |
|---|---|
| success, `HUB_PROBE service=hub-api up=1` | the Hub API answered; the textfile is current |
| success, `HUB_PROBE service=hub-api up=0` | the Hub API is down; the probe wrote `up 0` and exited 0. Alerting is Prometheus's decision |
| **fail**, `HUB_PROBE_FAILED` / exit 1 | the textfile write failed (directory missing, permissions, disk) |
| **fail**, module not found | the installed tree predates the probe: pause the job and run `mise run hosts:install` from a release that has it |

## Proving a run

`candybar run mobile-deploy-hub-health --wait` has no effect beyond rewriting the probe's own textfile (the probe only
reads the Hub API). Then check the textfile: its mtime is within the last 2 minutes and `mobile_deploy_hub_probe_timestamp_seconds`
in `~/.local/state/node-exporter-textfile/mobile-deploy-hub.prom` is current.

`mise run hosts:smoke` does that check for you: its probe phase (step 5h, on by default, `--no-probe` skips it) reads the
textfile and requires it to be present, world-readable, under 6 minutes old and `up 1`, with only the bounded series.
It never runs the probe, so a paused job shows as a missing or stale file. Run it after the job has fired at least once.

## Rollback

Pause first, so no fire runs against a half-rolled-back tree, then roll back with the `Roll back:` line of the release
tag's notes (since v1.2.66 that line also names `candybar pause <name> on big-chungus` for every project candybar the
release adds that its rollback target lacks):

```sh
candybar pause mobile-deploy-hub-health
# run the release tag's "Roll back:" line
```
