# Autoship

Candybar runs the installed hub's autoship (`tools/autoship.mjs`) every 15 minutes. One pass per opted-in app, under a per-app lock: it recovers a red real run once, redelivers a build the offline Mac skipped once the Mac is back, and ships landed code changes after the quiet window. It ships through `ship --preflight false` and watches the run to its verdict, so a pass can take up to 2.5 hours; `timeout_s` covers that, and passes that find the lock held say `AUTOSHIP_LOCKED`.

The registration stays paused until a hub release containing this command is installed. Check `mise run autoship -- --plan` before enabling. An `AUTOSHIP_FAILED` line sends one ntfy alert and is never retried: a person finishes it (`gh run rerun ID --failed`, or `mise run ship --abandon ID`). Disable an app by setting `auto_ship.enabled` to `false` in the hub policy.
