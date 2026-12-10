// Operator text only: no command runner belongs in this module.
export const migrationWarning = 'Uninstall deletes app data for ALL Android users. Explicit operator authorization is required; the hub never runs this sequence.';
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

// MOBI-62 (Jarad, 2026-12-05): a hub-owned emulator holds no one's real data, so catch-up migrates its signer itself (uninstall,
// install, read back, record what it did). A phone, the S26 or a QA phone, keeps the operator-only path below. Hub-owned means a
// devices.json android_targets entry that names its AVD and whose serial is an emulator's; anything else is a phone.
export function hubOwnedTarget(target) {
  return typeof target?.avd === 'string' && target.avd.trim() !== '' && /^emulator-\d+$/.test(String(target.serial ?? ''));
}

export function signerMigrationGuidance(slug, mismatch) {
  const { target, package: pkg } = mismatch;
  const { lock, adb_id: id, adb_host: host, adb_port: port, android_user: user } = target;
  // Consent is obtained before the finite Lease is acquired. `run` exports its own Lease id;
  // the guard rechecks that same owner against the Resource lock and stops the child on loss/expiry.
  const operation = [
    `test "$ANDROID_SERIAL" = ${quote(id)}`,
    `test "$ANDROID_ADB_SERVER_PORT" = ${quote(port)}`,
    `node "$HOME/.local/share/mobile-deploy-hub/current/tools/ci/signer-migration-guard.mjs" ${quote(lock)} "$HUB_LEASE_ID" ${quote(host)} ${quote(port)} ${quote(id)} ${quote(pkg)}`,
  ].join(' && ');
  const device = lock === 'adb' ? 's26' : lock;
  const consent = [
    `printf '%s\\n' ${quote(`${migrationWarning} Type DELETE to authorize ${pkg} on ${id} (Android user ${user}; removal affects all users):`)}`,
    'read -r consent',
    'test "$consent" = DELETE',
  ].join(' && ');
  return {
    warning: migrationWarning,
    context: `On the hub Linux host, using the same HUB_LOCK_DIR as catch-up: ${lock}, ADB ${host}:${port}, device ${id}, package ${pkg}, Android user ${user} (package signer is shared across users). Do not bypass an existing Lease or deploy; this sequence waits for its own Lease after authorization.`,
    command: `${consent} &&\nhub-device run ${quote(device)} --for 10m --wait 2m --why 'operator-authorized signer migration' -- sh -eu -c ${quote(operation)} &&\nnode "$HOME/.local/share/mobile-deploy-hub/current/tools/catchup/catchup.mjs" retry ${quote(slug)} android`,
  };
}
