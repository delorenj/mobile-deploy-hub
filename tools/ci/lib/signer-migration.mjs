// Operator text only: no command runner belongs in this module.
export const migrationWarning = 'Uninstall deletes app data for ALL Android users. Explicit operator authorization is required; the hub never runs this sequence.';
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

export function signerMigrationGuidance(slug, mismatch) {
  const { target, package: pkg } = mismatch;
  const { lock, adb_id: id, adb_host: host, adb_port: port, android_user: user } = target;
  // The Lease checks identity again, queues on the same Resource as catch-up, and releases before retry.
  // Removal must be global: a per-user removal can leave another user's incompatible package signer behind.
  const operation = [
    `test "$ANDROID_SERIAL" = ${quote(id)}`,
    `test "$ANDROID_ADB_SERVER_PORT" = ${quote(port)}`,
    `printf '%s\\n' ${quote(`${migrationWarning} Type DELETE to authorize ${pkg} on ${id} (Android user ${user}; removal affects all users):`)}`,
    'read -r consent',
    'test "$consent" = DELETE',
    `env -u ADB_SERVER_SOCKET -u ANDROID_ADB_SERVER_ADDRESS adb -H ${quote(host)} -P ${quote(port)} -s ${quote(id)} uninstall ${quote(pkg)}`,
  ].join(' && ');
  const device = lock === 'adb' ? 's26' : lock;
  return {
    warning: migrationWarning,
    context: `On the hub Linux host, using the same HUB_LOCK_DIR as catch-up: ${lock}, ADB ${host}:${port}, device ${id}, package ${pkg}, Android user ${user} (package signer is shared across users). Do not bypass an existing Lease or deploy; this sequence waits for its own Lease.`,
    command: `hub-device run ${quote(device)} --for 10m --wait 2m --why 'operator-authorized signer migration' -- sh -eu -c ${quote(operation)} &&\nnode "$HOME/.local/share/mobile-deploy-hub/current/tools/catchup/catchup.mjs" retry ${quote(slug)} android`,
  };
}
