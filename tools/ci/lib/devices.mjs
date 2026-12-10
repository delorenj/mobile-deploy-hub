// The devices every deploy targets, kept once in tools/ci/devices.json: the S26 on big-chungus's adb server (any
// further phones for hub-device in android_extra), the iPad behind the Mac's devicectl, the Apple team and
// development signer, the Mac (its ssh alias on big-chungus, its tailscale peer, the handoff folders and the IPA
// outbox) and big-chungus (its ssh alias on the Mac, the staging folder).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extraPhoneRefusal, nameRefusal } from './lock.mjs';

const defaultFile = fileURLToPath(new URL('../devices.json', import.meta.url));
const fail = message => { throw new Error(`devices.json: ${message}`); };

export function parseDevices(source) {
  let devices;
  try { devices = JSON.parse(source); } catch (error) { fail(`not valid JSON (${error.message})`); }
  if (devices?.schema !== 1) fail('schema must be 1');
  const { android, ios, apple, mac, linux } = devices;
  if (!/^[A-Za-z0-9]+$/.test(android?.serial ?? '')) fail('android.serial must be the ro.serialno of the phone');
  if (!/^[A-Za-z0-9_-]+$/.test(android?.model ?? '')) fail('android.model must be the ro.product.model');
  // Extra phones for hub-device alone (leases and interactive runs); deploys, the gate and the catch-up read
  // android only. The lowercase of each name is hub-device's device word and its own lock name.
  if (devices.android_extra !== undefined) {
    if (!Array.isArray(devices.android_extra) || devices.android_extra.length === 0) fail('android_extra must be a list of extra phones for hub-device');
    const serials = new Set([android.serial]);
    const names = [];
    for (const entry of devices.android_extra) {
      if (!/^[A-Za-z0-9]+$/.test(entry?.serial ?? '')) fail('android_extra[].serial must be the ro.serialno of the phone');
      if (!/^[A-Za-z0-9_-]+$/.test(entry?.model ?? '')) fail('android_extra[].model must be the ro.product.model');
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(entry?.name ?? '')) fail('android_extra[].name must be a phone name like S24 (its lowercase is hub-device\'s device word and lock)');
      if (serials.has(entry.serial)) fail(`android_extra lists serial ${entry.serial} twice (android_extra and android name different phones)`);
      serials.add(entry.serial);
      names.push(entry.name.toLowerCase());
    }
    if (new Set(names).size !== names.length) fail('android_extra[].name must be unique');
    // One name rule for every Resource word and lock (lock.mjs): a reserved word (a hub-device device word, a deploy lock, an id
    // shape) is refused unless it is the seeded Resource's own. An extra phone named "Adb" would build a second fleet entry on the lock deploys take.
    for (const name of names) {
      const reason = extraPhoneRefusal(name);
      if (reason) fail(`android_extra[].name may not be "${name}" (${reason})`);
    }
  }
  // Optional AAOS Resources: the broker seed and deploys share exactly these ids and lock names. `model` is
  // optional: an emulator's ro.product.model is not knowable from its image, so the live AAOS feature check carries
  // compatibility (lib/android-target.mjs); a declared model is still verified.
  if (devices.android_targets !== undefined) {
    const targets = devices.android_targets;
    if (!targets || typeof targets !== 'object' || Array.isArray(targets) || Object.keys(targets).length === 0) fail('android_targets must map res-<slug> to AAOS targets');
    const serials = new Set([android.serial, ...(devices.android_extra ?? []).map(entry => entry.serial)]);
    for (const [id, target] of Object.entries(targets)) {
      if (!/^res-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 32) fail('android_targets key must be res-<slug>, at most 32 characters');
      const wordRefusal = nameRefusal(id.slice(4));
      if (wordRefusal) fail(`android_targets key ${id}: its word "${id.slice(4)}" is not allowed (${wordRefusal})`);
      const keys = ['name', 'serial', 'model', 'adb_port', 'user', 'avd'];
      const required = ['name', 'serial', 'adb_port', 'user'];
      if (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).some(key => !keys.includes(key)) || required.some(key => !(key in target))) fail(`android_targets.${id} needs ${required.join(', ')} (model optional)`);
      if (typeof target.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_. -]*$/.test(target.name)) fail(`android_targets.${id}.name must be a display name`);
      if (target.name.length > 40) fail(`android_targets.${id}.name must be at most 40 characters`);
      if (typeof target.serial !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(target.serial)) fail(`android_targets.${id}.serial must be a ro.serialno or an emulator adb id`);
      if ('model' in target && (typeof target.model !== 'string' || !/^[A-Za-z0-9_. -]+$/.test(target.model))) fail(`android_targets.${id}.model must be the ro.product.model`);
      if (/^emulator-/.test(target.serial) && (!/^emulator-\d+$/.test(target.serial) || typeof target.avd !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(target.avd))) fail(`android_targets.${id}.avd must pin the emulator AVD name`);
      if ('avd' in target && !/^emulator-\d+$/.test(target.serial)) fail(`android_targets.${id}.avd is only for emulator ids`);
      if (serials.has(target.serial)) fail(`android_targets.${id} repeats a phone or target serial`);
      serials.add(target.serial);
      if (!Number.isSafeInteger(target.adb_port) || target.adb_port < 1024 || target.adb_port > 65535) fail(`android_targets.${id}.adb_port must be 1024..65535`);
      if (!Number.isSafeInteger(target.user) || target.user < 0) fail(`android_targets.${id}.user must be an Android user id`);
    }
  }
  if (!/^[0-9A-F]{8}-[0-9A-F]{16}$|^[0-9a-f]{40}$/.test(ios?.udid ?? '')) fail('ios.udid must be the device UDID');
  if (!/^[A-Za-z]+\d+,\d+$/.test(ios?.model ?? '')) fail('ios.model must be a product type like iPad14,5');
  if (!/^[A-Z0-9]{10}$/.test(apple?.team ?? '')) fail('apple.team must be a 10-character team id');
  if (!/^[0-9A-F]{40}$/.test(apple?.dev_signer_sha1 ?? '')) fail('apple.dev_signer_sha1 must be an uppercase SHA-1');
  if (!Number.isSafeInteger(apple?.profile_min_days) || apple.profile_min_days < 0) fail('apple.profile_min_days must be a whole number');
  if (!/^[A-Za-z0-9.-]+$/.test(mac?.host ?? '')) fail('mac.host must be a host name (an ssh alias on big-chungus)');
  if (!/^[a-z0-9-]+$/.test(mac?.peer ?? '')) fail('mac.peer must be the Mac\'s tailscale MagicDNS name');
  const under = path => /^[A-Za-z0-9._/-]+$/.test(path ?? '') && !path.startsWith('/') && !path.split('/').includes('..');
  for (const key of ['handoff_dir', 'handoff_cache', 'outbox']) if (!under(mac?.[key])) fail(`mac.${key} must be a path under the Mac home`);
  if (!(Number(mac?.min_free_gib) > 0)) fail('mac.min_free_gib must be positive');
  // Each app's own Mac runner (its GitHub name and its folder under the Mac home): three runners share the one Mac, and
  // only an app's own runner can take that app's iPad jobs, so the gate and the watchdog check that one.
  if (mac?.runners !== undefined) {
    if (mac.runners === null || typeof mac.runners !== 'object' || Array.isArray(mac.runners)) fail('mac.runners must map owner/repo to {name, dir}');
    for (const [repo, entry] of Object.entries(mac.runners)) {
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) fail(`mac.runners key "${repo}" must be owner/repo`);
      if (!/^[A-Za-z0-9._-]+$/.test(entry?.name ?? '')) fail(`mac.runners.${repo}.name must be the runner's GitHub name`);
      if (!under(entry?.dir)) fail(`mac.runners.${repo}.dir must be a path under the Mac home`);
    }
  }
  if (android?.syncthing !== undefined && !/^[A-Z0-9]{7}(-[A-Z0-9]{7}){7}$/.test(android.syncthing)) fail('android.syncthing must be the S26\'s Syncthing device ID');
  if (!/^[A-Za-z0-9.-]+$/.test(linux?.host ?? '')) fail('linux.host must be a host name (an ssh alias on the Mac)');
  if (!under(linux?.staging_dir)) fail('linux.staging_dir must be a path under the big-chungus home');
  return devices;
}

export function loadDevices(env = process.env) {
  return parseDevices(readFileSync(env.HUB_DEVICES || defaultFile, 'utf8'));
}
