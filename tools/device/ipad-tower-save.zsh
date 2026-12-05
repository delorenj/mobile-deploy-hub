#!/bin/zsh
# Back up, journal, verify and restore Tower's save files on the shared QA iPad.
# Runs ON THE MAC (hub-mac), under the hub's iPad lease. Needs only devicectl: no
# keychain, no sudo, no WebDriverAgent. Never reinstalls or erases anything.
#
#   ipad-tower-save.zsh backup  DIR   copy the save files off the device into DIR and write DIR/SHA256SUMS
#   ipad-tower-save.zsh verify  DIR   re-read the device and compare with DIR/SHA256SUMS (exit 1 on drift)
#   ipad-tower-save.zsh restore DIR   terminate Tower, copy DIR's files back, then run verify
#
# Scope: the five small state files under Documents/ (progress.json is the save; the
# others are launch bookkeeping that every launch rewrites). The ~60 MB Documents/content
# pack cache is re-downloadable and is left alone.
UDID=${IPAD_UDID:-00008112-000138390CFB401E}
BUNDLE=io.lasertoast.tolt
FILES=(progress.json discovery-identity.json native-launch-installation.json native-launch-outbox.json diag.log)
cmd=$1; DIR=$2
[ -n "$cmd" ] && [ -n "$DIR" ] || { sed -n '2,12p' $0; exit 2 }

pull() { # pull DEST
  rm -rf "$1"; mkdir -p "$1"
  for f in $FILES; do
    xcrun devicectl device copy from --device $UDID --domain-type appDataContainer \
      --domain-identifier $BUNDLE --source Documents/$f --destination "$1/$f" >/dev/null 2>&1 || { echo "FAIL copy from $f"; return 1 }
  done
  (cd "$1" && shasum -a 256 $FILES > SHA256SUMS)
}

tower_pid() { # Tower's pid, matched by the bundle path devicectl reports for the bundle id
  local guid=$(xcrun devicectl device info apps --device $UDID --bundle-id $BUNDLE --verbose 2>&1 \
    | sed -n 's#.*Bundle/Application/\([0-9A-F-]*\)/.*#\1#p' | head -1)
  [ -n "$guid" ] || return 0
  xcrun devicectl device info processes --device $UDID 2>/dev/null | awk -v u="$guid" 'index($0,u) {print $1; exit}'
}

verify() {
  local tmp=$(mktemp -d /tmp/ipad-save-verify.XXXXXX)
  pull $tmp || return 1
  if diff "$DIR/SHA256SUMS" $tmp/SHA256SUMS; then echo "VERIFY OK: device matches $DIR/SHA256SUMS"; rm -rf $tmp; return 0
  else echo "VERIFY DRIFT (see diff above; device copy kept in $tmp)"; return 1; fi
}

case $cmd in
  backup)
    pull "$DIR" || exit 1
    echo "journal:"; cat "$DIR/SHA256SUMS"
    # a backup is only trusted when a second read agrees byte for byte
    verify ;;
  verify) verify ;;
  restore)
    [ -f "$DIR/SHA256SUMS" ] || { echo "no SHA256SUMS in $DIR"; exit 2 }
    pid=$(tower_pid)
    if [ -n "$pid" ]; then echo "terminating Tower pid $pid"; xcrun devicectl device process terminate --device $UDID --pid $pid >/dev/null 2>&1; sleep 2; fi
    for f in $FILES; do
      xcrun devicectl device copy to --device $UDID --domain-type appDataContainer \
        --domain-identifier $BUNDLE --source "$DIR/$f" --destination Documents/$f >/dev/null 2>&1 || { echo "FAIL copy to $f"; exit 1 }
    done
    verify ;;
  *) sed -n '2,12p' $0; exit 2 ;;
esac
