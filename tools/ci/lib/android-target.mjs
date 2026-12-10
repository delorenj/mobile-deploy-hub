// Policy-selected Android deploy targets. An app's Android lane installs on the S26 unless the policy pins
// `android.target`: the Resource id (`res-<slug>`) of an Android Automotive OS target declared once in devices.json
// (`android_targets`). The id is the lock deploys, the gate, the plan and the catch-up all take, so a target and its
// leases exclude each other exactly like the S26's `adb`. devices.json stays the Registry's seed; no Registry import
// enters the deploy path (tools/deploy-path.test.mjs) — broker and deploy derive the same Resource and lock by name.
//
// A policy target devices.json does not declare is a refusal (HUB_ANDROID_TARGET_REFUSED), never a fall-back to the
// S26: the policy said where the app may land, and anywhere else is the wrong device.
import { createAdb, findPhone } from './adb.mjs';
import { refuseTarget } from './target-refusal.mjs';
import { pause, sleep as realSleep } from './pause.mjs';

export const androidLockOf = app => app?.android?.target ?? 'adb';
export const phoneTargetOf = app => !app?.android?.target;

// `devices` with `android` meaning the app's policy-selected target. The rest of the file (ios, mac, linux) is
// passed through untouched.
export function devicesForApp(devices, app) {
  const resource = app?.android?.target;
  if (!resource) return devices;
  const target = devices.android_targets?.[resource];
  if (!target) throw refuseTarget(`HUB_ANDROID_TARGET_REFUSED ${resource}: not declared in devices.json android_targets; never falling back to the S26`);
  return { ...devices, android: { ...target, resource, lock: resource } };
}

// A target lane's adb talks to the target's own server port; a caller's ANDROID_SERIAL may never redirect a step.
export function targetEnv(env, target) {
  const next = { ...env, ANDROID_ADB_SERVER_PORT: String(target.adb_port) };
  for (const key of ['ANDROID_SERIAL', 'ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_ADDRESS']) delete next[key];
  return next;
}

export function androidEnv(env, devices) {
  if (!devices.android.resource) return env;
  return targetEnv(env, devices.android);
}

export const targetAdb = ({ env, home, devices, factory = createAdb }) => factory({ env: androidEnv(env, devices), home });

// The device id of the policy-selected target. A phone serial matches ro.serialno (findPhone); an emulator's adb id
// (`emulator-<port>`) is its identity — its ro.serialno is not — so it matches the id the port pins. A declared model
// is checked either way. A target must then prove it is Android Automotive OS: the feature flag is the compatibility
// evidence, so a phone can never be declared an AAOS target and pass.
export async function findAndroid(adb, devices, { waitMs = 180_000, pollMs = 3000, sleep = realSleep, now = Date.now, ...options } = {}) {
  const target = devices.android;
  let id;
  if (/^emulator-\d+$/.test(target.serial)) {
    const deadline = now() + waitMs;
    options.signal?.throwIfAborted();
    await adb.startServer();
    for (;;) {
      options.signal?.throwIfAborted();
      const seen = await adb.devices();
      const found = seen.find(entry => entry.id === target.serial && entry.state === 'device');
      if (found) {
        id = found.id;
        break;
      }
      if (now() >= deadline) {
        const listed = seen.map(entry => `${entry.id} (${entry.state})`).join(', ') || 'none';
        throw Object.assign(new Error(`the ${target.name} (${target.serial}) is not on this host's adb server after ${Math.round(waitMs / 1000)}s (devices: ${listed}); start it with the app's own sim tooling`), { code: 'HUB_PHONE_AWAY', reason: 'absent' });
      }
      await pause(pollMs, { signal: options.signal, sleep });
    }
    if (target.resource) {
      const avd = await adb.avd(id);
      if (avd !== target.avd) {
        const message = `HUB_ANDROID_TARGET_REFUSED ${target.resource}: emulator AVD does not match pinned ${target.avd}`;
        throw avd ? refuseTarget(message) : new Error(message);
      }
    }
    if (target.model) {
      const actual = await adb.prop(id, 'ro.product.model');
      if (actual !== target.model) {
        const message = `adb device ${id} is ${target.serial} but model ${actual}, not ${target.model}`;
        throw actual ? refuseTarget(message) : new Error(message);
      }
    }
  } else {
    id = await findPhone(adb, { serial: target.serial, model: target.model, waitMs, pollMs, sleep, now, ...options });
  }
  if (target.resource) {
    const feature = String(await adb.feature(id, 'android.hardware.type.automotive')).trim();
    if (feature !== 'true') {
      const message = `HUB_ANDROID_TARGET_REFUSED ${target.resource}: ${id} is not Android Automotive OS (pm has-feature android.hardware.type.automotive)`;
      throw feature === 'false' ? refuseTarget(message) : new Error(message);
    }
    const user = await adb.currentUser(id);
    if (!Number.isSafeInteger(user) || user !== target.user) {
      const message = `HUB_ANDROID_TARGET_REFUSED ${target.resource}: foreground user ${user} does not match pinned user ${target.user}`;
      throw Number.isSafeInteger(user) ? refuseTarget(message) : new Error(message);
    }
  }
  return id;
}

// How the lane's log lines and notes name the device, and which marker family they emit (the S26 keeps its own).
export const targetLabel = devices => (devices.android.resource ? `the ${devices.android.name}` : 'the S26');
export const targetMarker = devices => (devices.android.resource ? 'HUB_TARGET' : 'HUB_S26');
