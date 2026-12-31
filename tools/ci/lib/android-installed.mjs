// The version of an app on the Android target, for the plan and the Android lane. It is its own file because android-target.mjs is
// pinned byte for byte by the catch-up's recovery (tools/catchup/recovery-provenance.mjs), which does not use this read.
import { findAndroid, targetLabel, targetMarker } from './android-target.mjs';

// runBounded puts its command/status on the first line and the captured adb output on later lines. Exit 255 alone
// is ambiguous: a remote command can return it too. Only recognize explicit adb transport diagnostics, or a silent
// 255 followed by a read-only listing showing that exact transport absent/offline. A broken server stays an error.
const linkDiagnostic = line => /^(?:adb:\s*)?(?:(?:error:\s*)?(?:device (?:'[^']*' )?(?:not found|offline)|no devices\/emulators found|closed|transport disconnected))\s*$/i.test(line);
async function droppedLink(error, adb, id, signal) {
  signal?.throwIfAborted();
  if (error?.code || error?.refused || error?.timedOut) return false;
  const [header, ...tail] = String(error?.message ?? '').split(/\r?\n/);
  const diagnostics = tail.map(line => line.trim()).filter(Boolean);
  if (diagnostics.length) return diagnostics.every(linkDiagnostic);
  if (!/\(exit 255\)$/.test(header)) return false;
  signal?.throwIfAborted();
  const seen = await adb.devices();
  signal?.throwIfAborted();
  return !seen.some(device => device.id === id && device.state === 'device');
}

// Finds the target and reads the version of `pkg` on it: `{id, installed}`. A phone that is found and then drops off before the
// read (MOBI-113) is looked for again for `dropWaitMs`: one that stays away throws findAndroid's own HUB_PHONE_AWAY, one that comes
// back is read once more, and one that drops again is away too (reason `dropped`). A read that fails for any other reason while the
// phone answers is a real fault and is thrown as it is.
export async function findInstalled(adb, devices, pkg, { waitMs, dropWaitMs = Math.min(waitMs ?? 15_000, 15_000), ...options } = {}) {
  let id = await findAndroid(adb, devices, { ...options, waitMs });
  try {
    return { id, installed: await adb.installed(id, pkg) };
  } catch (error) {
    if (!await droppedLink(error, adb, id, options.signal)) throw error;
    (options.log ?? console.log)(`${targetMarker(devices)}_READ_RETRY ${targetLabel(devices)} was found, then its version could not be read: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`);
  }
  id = await findAndroid(adb, devices, { ...options, waitMs: dropWaitMs });
  try {
    return { id, installed: await adb.installed(id, pkg) };
  } catch (error) {
    if (!await droppedLink(error, adb, id, options.signal)) throw error;
    throw Object.assign(new Error(`${targetLabel(devices)} keeps dropping off adb while its version is read`, { cause: error }), { code: 'HUB_PHONE_AWAY', reason: 'dropped' });
  }
}
