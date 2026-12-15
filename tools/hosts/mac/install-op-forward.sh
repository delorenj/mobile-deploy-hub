#!/bin/bash
# Installs op-forward as the `op` of every GitHub runner on this Mac (MOBI-104), then proves it.
#
#   install-op-forward.sh <path to op-forward>      (mise run hosts:op-forward copies it over and runs this)
#
# 1. op-forward -> ~/.local/share/delosecrets/bin/op (0755).
# 2. That directory goes first on every runner's .path (~/actions-runner/.path and ~/actions-runner/*/.path), which is
#    the PATH a runner gives its job steps; an existing entry is moved to the front, nothing else in .path changes.
#    A runner whose .env sets PATH gets the same front entry there too: that PATH wins over .path for job steps, which is
#    how Tower's runner (carries-macbook-air, the root runner) kept calling /usr/local/bin/op after the first install.
# 3. Proves the forward: `op whoami` and one real `op read` through the installed op must answer from big-chungus.
# 4. Restarts each runner LaunchAgent that has no job running (launchctl kickstart -k), so it re-reads .path; a busy
#    runner is listed and left alone (it picks the new .path and .env up at its next restart).
# Idempotent. Never touches /usr/local/bin/op, the keychain or runsvc-op.sh.
set -euo pipefail
[ "$(uname -s)" = Darwin ] || { echo "install-op-forward: macOS only" >&2; exit 2; }
src=${1:?usage: install-op-forward.sh <op-forward>}
[ -r "$src" ] || { echo "install-op-forward: cannot read $src" >&2; exit 2; }

dir="$HOME/.local/share/delosecrets/bin"
mkdir -p "$dir"
install -m 0755 "$src" "$dir/op.part"
mv -f "$dir/op.part" "$dir/op"
echo "OPFWD_INSTALLED $dir/op"

# Proof before any runner sees it.
"$dir/op" whoami >/dev/null 2>&1 || { echo "install-op-forward: op whoami through $dir/op failed" >&2; "$dir/op" whoami >&2 || true; exit 1; }
probe=${OP_FORWARD_PROBE_REF:-op://DeLoSecrets/App Store Connect API Key/key_id}
bytes=$("$dir/op" read --no-newline "$probe" </dev/null | wc -c | tr -d ' ')
[ "${bytes:-0}" -gt 0 ] || { echo "install-op-forward: op read $probe through $dir/op returned nothing" >&2; exit 1; }
echo "OPFWD_PROBE ok ($probe resolves, value not printed)"

uid=$(id -u)
for path_file in "$HOME/actions-runner/.path" "$HOME"/actions-runner/*/.path; do
  [ -f "$path_file" ] || continue
  runner=$(dirname "$path_file")
  old=$(tr -d '\n' < "$path_file")
  new="$dir"
  IFS=: read -r -a parts <<< "$old"
  for p in ${parts[@]+"${parts[@]}"}; do [ "$p" = "$dir" ] || [ -z "$p" ] || new="$new:$p"; done
  if [ "$new" != "$old" ]; then
    printf '%s\n' "$new" > "$path_file.part" && mv -f "$path_file.part" "$path_file"
    echo "OPFWD_PATH $runner"
  else
    echo "OPFWD_PATH_OK $runner"
  fi
  env_file="$runner/.env"
  if [ -f "$env_file" ] && grep -q '^PATH=' "$env_file"; then
    old=$(sed -n 's/^PATH=//p' "$env_file" | head -n 1)
    new="$dir"
    IFS=: read -r -a parts <<< "$old"
    for p in ${parts[@]+"${parts[@]}"}; do [ "$p" = "$dir" ] || [ -z "$p" ] || new="$new:$p"; done
    if [ "$new" != "$old" ]; then
      awk -v line="PATH=$new" 'BEGIN{done=0} /^PATH=/{ if (!done) { print line; done=1 }; next } { print }' "$env_file" > "$env_file.part" \
        && mv -f "$env_file.part" "$env_file"
      echo "OPFWD_ENV_PATH $runner"
    else
      echo "OPFWD_ENV_PATH_OK $runner"
    fi
  fi
  plist=""
  for candidate in "$HOME"/Library/LaunchAgents/actions.runner.*.plist; do
    [ -f "$candidate" ] || continue
    [ "$(plutil -extract WorkingDirectory raw "$candidate" 2>/dev/null || true)" = "$runner" ] && { plist=$candidate; break; }
  done
  if [ -z "$plist" ]; then echo "OPFWD_NO_AGENT $runner (no LaunchAgent found; restart it by hand)"; continue; fi
  label=$(basename "$plist" .plist)
  if pgrep -f "$runner/bin/Runner.Worker" >/dev/null 2>&1; then
    echo "OPFWD_BUSY $label (a job is running; it picks up .path at its next restart)"
    continue
  fi
  launchctl kickstart -k "gui/$uid/$label" && echo "OPFWD_RESTARTED $label" || echo "OPFWD_RESTART_FAILED $label"
done
echo "OPFWD_OK"
