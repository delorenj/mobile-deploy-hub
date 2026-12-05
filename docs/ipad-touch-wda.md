# Physical iPad touch route (WebDriverAgent over Wi-Fi)

Verified 2026-12-05 under hub Lease `l-3dbb3081f4a2` (MOBI-57). Normal touch works
on the shared QA iPad over the wireless (`localNetwork`) connection. No setting on
the iPad had to be changed, and none is asked of anyone.

## Read this before blaming the iPad

On 2026-12-04 two runs failed with `Timed out while enabling automation mode`. An
agent guessed the cause was Settings > Developer > Enable UI Automation and
Auto-Lock, and that guess was copied into tickets and agent memory as fact. It was
never checked. The owner confirms both were already correct, and on 2026-12-05 the
same iPad, same boot, same `testmanagerd` process, ran WebDriverAgent with nothing
changed on it (five launches in a row, 10 to 28 s each). Do not ask for either
setting unless you have shown it is off. What the failed run actually recorded: the
runner started on the iPad ("Running tests...") and the 60 s wait for automation
mode then expired with no device-side message. That is the signature of a device
that was not in an interactive state at that moment, not of a missing setting.

## Check the device state first (read-only, no lease needed)

```sh
ssh hub-mac 'D=00008112-000138390CFB401E
xcrun devicectl device info displays --device $D | grep -E "backlightState"
xcrun devicectl device info lockState --device $D | grep -E "passcodeRequired|unlockedSinceBoot"
xcrun devicectl device info details --device $D | grep -E "Device State|Transport Type"'
```

Healthy: `backlight is on and active`, `Device State: connected`. If the backlight is
off or the state is not `connected`, the device is not interactive: wait and
re-check, or report that exact reading. Do not guess a setting.

## Run it

1. Take the Lease (it is the `mac-ios` lock on the Mac):
   `vars="$(hub-device lease ipad --for 40m --wait 2m --why '<ticket> touch proof' --holder <you>)" && eval "$vars"`.
   Release with `hub-device release "$HUB_LEASE_ID" --resource ios-lane --holder <you>`.
2. WebDriverAgent lives on the Mac at `~/code/_tools/WebDriverAgent` (team
   `YJ7W7Z36FP`, runner bundle `io.automaticai.wda.runner`, derived data
   `/tmp/wda-dd`). Over ssh the login keychain must be unlocked in the same session
   first (`security unlock-keychain`, password from the `op://` ref over stdin, never
   a file or argv) or signing fails with `errSecInternalComponent`. Put the commands
   in a script on the Mac and pipe only the password in.
3. Build once (or after a WDA change), then start the runner:
   `xcodebuild build-for-testing ... -derivedDataPath /tmp/wda-dd DEVELOPMENT_TEAM=YJ7W7Z36FP PRODUCT_BUNDLE_IDENTIFIER=io.automaticai.wda.runner -allowProvisioningUpdates`
   then `xcodebuild test-without-building` with the same project, scheme
   `WebDriverAgentRunner`, `-destination id=<iPad UDID>` and those settings. Run it
   in the background; it prints `ServerURLHere->http://<ipad-ip>:8100<-ServerURLHere`
   within about 10 s. Stop it with `pkill -f "xcodebuild test-without-building"`.
4. Drive it from the Mac with `curl` (the iPad is on the LAN): `POST /session` with
   `{"capabilities":{"alwaysMatch":{"bundleId":"io.lasertoast.tolt","shouldWaitForQuiescence":false}}}`
   launches the installed app fresh (no install), `GET /screenshot`, and taps go
   through W3C actions (`POST /session/<id>/actions`, pointer type `touch`);
   `/wda/tap/0` does not exist in this WDA. Coordinates are points: the window
   reported 768x1024 and screenshots came back 1536x2048.
5. The side-button lock call (`/wda/lock`) times out on this iPad ("Timed out while
   waiting until the screen gets locked"), so do not use it to test lock behaviour.

## Capture, fresh-launch identity, save backup and verified restore (Tower)

Verified 2026-12-05 under hub Lease `l-e0ba184e2fcf` (MOBI-57 item 3). Tower
(`io.lasertoast.tolt`) is the permitted test target. Nothing is reinstalled or erased;
only five small files under `Documents/` are touched, and the iPad's progress ended
byte for byte as it was found. The other app on the iPad (`io.automaticai.towerofdumbthings`)
is never touched.

Helpers (run on the Mac, copy with `scp`): `tools/device/ipad-tower-save.zsh` (backup,
verify, restore: devicectl only, no keychain, no sudo) and `tools/device/ipad-wda.zsh`
(launch, shot, tap, drag through a running WebDriverAgent).

1. Lease and runner as above. Fresh launch records the identity: the WDA `POST /session`
   with `bundleId` returns a session id, `POST /session/<id>/wda/apps/state` returns `4`
   (running, foreground), and `xcrun devicectl device info processes --device <udid>`
   lists a NEW pid whose bundle path is the one `xcrun devicectl device info apps
   --device <udid> --bundle-id io.lasertoast.tolt --verbose` prints under
   `url: file:///private/var/containers/Bundle/Application/<GUID>/TowerOfLostThings.app/`.
   Two apps are both called `TowerOfLostThings`; match on that GUID, not the name.
   Capture is `GET /screenshot` (raw device orientation, 2048x1536 on a landscape iPad;
   Tower is portrait-only so it arrives rotated, rotate it 90 degrees clockwise).
2. Back up with the app stopped (`xcrun devicectl device process terminate --device
   <udid> --pid <pid>`), so nothing is mid-write:
   `zsh ipad-tower-save.zsh backup /tmp/save-S0`. It copies
   `progress.json discovery-identity.json native-launch-installation.json
   native-launch-outbox.json diag.log` with `xcrun devicectl device copy from --device
   <udid> --domain-type appDataContainer --domain-identifier io.lasertoast.tolt --source
   Documents/<file> --destination <dir>/<file>`, writes `SHA256SUMS` (the journal) and
   re-reads the device to confirm a second copy hashes the same. Keep a second copy off
   the Mac (`scp -r`).
3. A launch alone rewrites only `diag.log` and `native-launch-outbox.json`; a tap on Play
   changes nothing. A won game changes `progress.json` (height +1, the game added to
   `played`, next game picked). That is the ordinary progress change to test with.
4. Restore with the app terminated: `zsh ipad-tower-save.zsh restore /tmp/save-S0`. It
   terminates Tower if running, copies each file back with `xcrun devicectl device copy to
   ... --source <dir>/<file> --destination Documents/<file>` (no `--remove-existing-content`),
   then re-reads the device and diffs against the journal (`VERIFY OK` or `VERIFY DRIFT`,
   exit 1). `zsh ipad-tower-save.zsh verify /tmp/save-S0` re-checks any time.
5. Prove the in-game state too: fresh launch again and compare with the pre-change
   screenshot (same title screen, and Play opens the same game with the same floor
   counter). Launching rewrites the two bookkeeping files, so finish by terminating Tower
   and running `restore` once more; then the device hashes equal the journal and the
   household is exactly where it started.
6. Stop the runner (`pkill -f "xcodebuild test-without-building"`) and release the Lease.

## Evidence

Capture/backup/restore proof (MOBI-57 item 3): https://s3.delo.sh/projects/tower-of-lost-things/2026-12-05/mobi57-ipad-save-restore-proof/index.html

Screenshots before and after one tap on Play (Tower 1.0.7 build 45, fresh launch,
title screen to first game):
https://s3.delo.sh/projects/tolt/2026-12-05/mobi57-ipad-touch-proof/index.html

Where a failed run's device-side log lives: `xcrun xcresulttool export diagnostics
--path <Test-*.xcresult> --output-path <dir>` yields the iPad's `testmanagerd.log`
and the runner's session log. Use that, not a theory, before asking anyone for
anything.
