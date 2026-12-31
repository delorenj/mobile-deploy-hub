// The version of an app on the Android target, for the plan and the Android lane. It is its own file because android-target.mjs is
// pinned byte for byte by the catch-up's recovery (tools/catchup/recovery-provenance.mjs), which does not use this read.
import { findAndroid, targetLabel, targetMarker } from './android-target.mjs';

// adb's own words for a connection that went away under a command, measured on adb 37 with a disconnect: exit 255 when it dropped
// mid-command, `device '<id>' not found` or `device offline` when it was gone before the command started.
const droppedLink = error => /\(exit 255\)|\bdevice (?:'[^']*' )?(?:not found|offline)\b|^(?:adb: )?error: closed$/m.test(String(error?.message ?? ''));

// Finds the target and reads the version of `pkg` on it: `{id, installed}`. A phone that is found and then drops off before the
// read (MOBI-113) is looked for again for `dropWaitMs`: one that stays away throws findAndroid's own HUB_PHONE_AWAY, one that comes
// back is read once more, and one that drops again is away too (reason `dropped`). A read that fails for any other reason while the
// phone answers is a real fault and is thrown as it is.
export async function findInstalled(adb, devices, pkg, { waitMs, dropWaitMs = Math.min(waitMs ?? 15_000, 15_000), ...options } = {}) {
  let id = await findAndroid(adb, devices, { ...options, waitMs });
  try {
    return { id, installed: await adb.installed(id, pkg) };
  } catch (error) {
    (options.log ?? console.log)(`${targetMarker(devices)}_READ_RETRY ${targetLabel(devices)} was found, then its version could not be read: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`);
  }
  try {
    id = await findAndroid(adb, devices, { ...options, waitMs: dropWaitMs });
    return { id, installed: await adb.installed(id, pkg) };
  } catch (error) {
    if (error?.code || error?.refused || !droppedLink(error)) throw error;
    throw Object.assign(new Error(`${targetLabel(devices)} keeps dropping off adb while its version is read`, { cause: error }), { code: 'HUB_PHONE_AWAY', reason: 'dropped' });
  }
}
