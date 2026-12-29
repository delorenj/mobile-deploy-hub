// ios-export (Linux, Tower) and ios (Mac). v1.1: the Xcode handoff is a delta into a cache on the Mac; the IPA goes to
// the Mac outbox (real runs; the iPad catch-up installs from there) and back to big-chungus for deliver only when the
// iPad will need it over the air or the link is not metered; an unreachable iPad is pending, a newer one is refused.
// v1.1.3: the verified IPA is in the receipt as soon as it is checked, and an iPad that refuses the install or the
// readback still gets its IPA published (device failed), as Android does; the link is read again on the Mac right
// before the IPA is sent; the send resumes a broken transfer (--partial-dir) and counts the bytes of failed attempts;
// a TestFlight upload that fails is reported at stage deliver, with the iPad's own delivery unchanged.
// v1.3 (TOWE-76): the receipt carries TestFlight as its own status (`store`: checked, assigned or failed, and who
// uploaded), and an app that declares ios.store.state is asked first whether App Store Connect already has the planned
// (version, build): if it does, upload is skipped and assign still runs, so a rerun never uploads twice.
// JIMB-466: the receipt's `store` also names the beta groups the policy gave the app (HUB_TESTFLIGHT_GROUPS, Owner Testing
// by default) and the iOS marketing version of its train (HUB_IOS_VERSION), and an app that declares ios.store.review is
// asked, after assign, where Apple's beta review stands (waiting, in review, approved, rejected), so "uploaded" and
// "testers can install" are told apart in the receipt.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportIpa, inspectIpa } from '../lib/apple.mjs';
import { hookEnvironment } from '../lib/config.mjs';
import { createDevicectl, createIpad } from '../lib/devicectl.mjs';
import { loadDevices } from '../lib/devices.mjs';
import { hook, hookOutput, runBounded } from '../lib/exec.mjs';
import { rememberCheckout } from '../lib/git.mjs';
import { readHistory } from '../lib/history-probe.mjs';
import { handoffFolder, receiveHandoff, repoFolder, retried, sendHandoffDelta } from '../lib/handoff.mjs';
import { recoveryRoot, recoverySelection, saveRecovery } from '../lib/handoff-recovery.mjs';
import { compareBuild, compareSemver, ipaName } from '../lib/latest.mjs';
import { holdsOf, withLock } from '../lib/lock.mjs';
import { dropHandoffGeneration, pruneHandoffFolders, touchRunFolder } from '../lib/retention.mjs';
import { loadManifest } from '../lib/manifest.mjs';
import { macGatewayLink, parseRsyncStats } from '../lib/metered.mjs';
import { buildReceipt, sha256File, writeReceipt } from '../lib/receipt.mjs';
import { buildStoreIpa, receiptStoreIpa } from '../lib/store.mjs';
import { defaultGroups, groupsLabel, testflightPolicyOf } from '../lib/policy.mjs';
import { applyBump, checkAppReceipt, checkDisk, exists, firstLine, guarded, installCurrent, policyBanner, reachIpad, requirePlan, short, testflightHookEnv } from './common.mjs';

// ---------------------------------------------------------------------------------------------------- ios-export (Linux)

// One exported Xcode project: present, for this bundle and version, and the distribution it claims. The iPad's project
// must be the PRIVATE staging: a store staging (Tower's bundled_only feature) turns off remote packs.
async function checkExport(out, archiveName, receiptName, { config, spec, distribution }) {
  const archive = join(out, archiveName);
  const receiptFile = join(out, receiptName);
  if (!exists(archive)) throw new Error(`the export hook did not produce ${archiveName} in $HUB_OUT/ios`);
  if (!exists(receiptFile)) throw new Error(`the export hook did not produce ${receiptName} in $HUB_OUT/ios`);
  const receipt = await checkAppReceipt(receiptFile, config, receiptName);
  if (receipt.bundle && receipt.bundle !== spec.bundle) throw new Error(`${receiptName} names bundle ${receipt.bundle}, the manifest pins ${spec.bundle}`);
  if (distribution === 'private' && receipt.distribution !== 'private') throw new Error(`${receiptName} must say "distribution": "private": the iPad gets the private staging, never the store one (bundled_only hides remote packs), got ${JSON.stringify(receipt.distribution)}`);
  if (distribution === 'store' && receipt.distribution !== undefined && receipt.distribution !== 'store') throw new Error(`${receiptName} says distribution ${receipt.distribution}; TestFlight takes the store staging`);
  const digest = await sha256File(archive);
  if (receipt.tarball_sha256 && receipt.tarball_sha256 !== digest) throw new Error(`${archiveName} sha256 ${digest} differs from the receipt ${receipt.tarball_sha256}`);
  return [{ name: archiveName, sha256: digest }, { name: receiptName, sha256: await sha256File(receiptFile) }];
}

export async function iosExport(config, { env = process.env, log = console.log, runner = runBounded, custodyRoot = recoveryRoot() } = {}) {
  const { policy } = policyBanner(log);
  const manifest = await loadManifest(config.cwd, config.manifest);
  return guarded('ios-export', join(config.out, 'ios'), config, env, async track => {
    const spec = manifest.ios ?? (() => { throw new Error('the manifest has no ios section'); })();
    if (!spec.export) throw new Error(`${manifest.project.slug} has no ios.export; its iPad build happens on the Mac (ios.device)`);
    const devices = loadDevices(env);
    requirePlan(config);
    const out = join(config.out, 'ios');
    await mkdir(out, { recursive: true });
    track.receipt = { version: config.version };
    track.stage = 'build';
    applyBump(config, env);
    const hooks = hookEnvironment(config, env, { HUB_TEAM: devices.apple.team, ...testflightHookEnv(policy, env) });
    if (spec.prepare) hook('ios.prepare', spec.prepare, { cwd: config.cwd, env: hooks });
    hook('ios.export', spec.export, { cwd: config.cwd, env: hooks });
    const artifacts = await checkExport(out, spec.archive, spec.receipt, { config, spec, distribution: 'private' });
    if (config.testflight) artifacts.push(...await checkExport(out, spec.store.archive, spec.store.receipt, { config, spec, distribution: 'store' }));
    track.receipt.artifacts = artifacts;
    const notes = [`Xcode projects exported on Linux: ${artifacts.filter(item => item.name.endsWith('.tgz')).map(item => item.name).join(', ')}`];
    let handoff = null;
    if (!config.dryRun || config.dryHandoff) {
      const archives = [{ name: spec.archive, tgz: join(out, spec.archive) }, ...(config.testflight ? [{ name: spec.store.archive, tgz: join(out, spec.store.archive) }] : [])];
      const receipts = [join(out, spec.receipt), ...(config.testflight ? [join(out, spec.store.receipt)] : [])];
      handoff = await sendHandoffDelta({ host: devices.mac.host, base: devices.mac.handoff_dir, cache: devices.mac.handoff_cache, archives, receipts, unpackInto: join(config.out, 'handoff-trees'), env, runner, log, generation: true });
      notes.push(`handed to ${devices.mac.host}:${handoff.folder} as a delta: ${handoff.mac_bytes.in} bytes in, ${handoff.mac_bytes.out} out (${handoff.archives.map(item => `${item.name} ${item.mode}`).join(', ')})`);
    } else {
      notes.push('handoff skipped: a dry run hands the Xcode project to the Mac only with dry_handoff=true, so the iPad build is not checked');
    }
    const exportReceipt = buildReceipt({ lane: 'ios-export', config, env, version: config.version, build: config.iosBuild || null, artifacts, notes, handoff, recovery: handoff ? { schema: 2 } : null, mac_bytes: handoff?.mac_bytes ?? null });
    if (handoff) {
      // Receipt publication is downstream: a successful producer must already
      // have the exact bytes available under its own attempt.
      await saveRecovery({ root: custodyRoot, env, config, out, files: artifacts.map(item => item.name), receipt: exportReceipt });
      log(`HUB_HANDOFF_RECOVERY_SAVED attempt=${env.GITHUB_RUN_ATTEMPT}`);
    }
    await writeReceipt(out, exportReceipt, env);
    log(`HUB_IOS_EXPORTED ${artifacts.map(item => `${item.name}=${short(item.sha256)}`).join(' ')}`);
    return { out, artifacts, handoff };
  });
}

// ---------------------------------------------------------------------------------------------------- ios (Mac)

const sshOptions = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=30', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4'];

// Recover the exact producer-attempt exports from big-chungus. The calling
// composite action has already authenticated the independent export receipt.
// Transfer into private scratch, verify every byte, then make the files visible.
export async function recoverExport({ names, receipt, config, env, devices, out, runner = runBounded, log = console.log, scratch = tmpdir() }) {
  const selection = recoverySelection({ env, config, files: names, receipt });
  const dir = mkdtempSync(join(scratch, 'hub-export-recovery-'));
  try {
    const remote = `.cache/mobile-deploy-hub/handoff-recovery/${selection.folder}`;
    for (const name of selection.names) {
      runner('rsync', ['-t', '-e', `ssh ${sshOptions.join(' ')}`, `${devices.linux.host}:${remote}/${name}`, join(dir, name)], { env, timeout: 30 * 60_000, label: `recover ${name}` });
      const file = join(dir, name);
      if (!lstatSync(file).isFile() || await sha256File(file) !== selection.digests.get(name)) throw new Error(`recovered export digest mismatch: ${name}`);
    }
    for (const name of selection.names) copyFileSync(join(dir, name), join(out, name));
    log(`HUB_HANDOFF_RECOVERED attempt=${receipt.run_attempt}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function newerOnDevice(before, facts) {
  try {
    const byVersion = compareSemver(before.version, facts.version);
    if (byVersion !== 0) return byVersion > 0;
  } catch { /* a non-semver version on the device: the build decides */ }
  try { return compareBuild(before.build, facts.build) > 0; } catch { return false; }
}

// The IPA facts a receipt carries (no Mac paths).
const receiptIpa = ipa => { const { path: _path, outbox: _outbox, ...rest } = ipa; return { ...rest }; };

// The Mac outbox keeps the newest IPA per app for the iPad catch-up.
export function keepInOutbox({ ipa, home, devices, slug, version, build, keep = 1, log = console.log }) {
  const dir = join(home, devices.mac.outbox, slug);
  mkdirSync(dir, { recursive: true });
  const name = `${version}-${build}.ipa`;
  copyFileSync(ipa, join(dir, name));
  const parse = file => /^(\d+\.\d+\.\d+)-([0-9.]+)\.ipa$/.exec(file);
  const files = readdirSync(dir).filter(parse).sort((a, b) => {
    const [x, y] = [parse(a), parse(b)];
    return compareSemver(y[1], x[1]) || compareBuild(y[2], x[2]);
  });
  for (const old of files.slice(keep)) rmSync(join(dir, old), { force: true });
  log(`HUB_OUTBOX_KEPT ${slug}/${name} (${files.slice(0, keep).join(', ')})`);
  return join(dir, name);
}

// The IPA back to big-chungus's staging for deliver, over ssh from the Mac (openrsync as the sender, big-chungus's GNU
// rsync as the receiver). A broken transfer keeps its partial file on big-chungus (--partial-dir), so a retry sends only
// the rest; the partial's size before each retry counts the bytes the failed attempts already moved.
export function sendIpa({ ipa, name, devices, env, runner, log, sleep }) {
  const folder = `${devices.linux.staging_dir}/${repoFolder(env)}/${handoffFolder(env).split('/')[1]}/ios`;
  const retryOptions = sleep ? { sleep } : {};
  retried(() => runner('ssh', [...sshOptions, devices.linux.host, `mkdir -p '${folder}'`], { env, timeout: 90_000, label: `ssh ${devices.linux.host}` }), { log, label: `ssh ${devices.linux.host}`, ...retryOptions });
  let failed = 0;
  let tries = 0;
  const partialSize = () => {
    try {
      const out = runner('ssh', [...sshOptions, devices.linux.host, `stat -c %s '${folder}/.rsync-partial/${name}' 2>/dev/null || echo 0`], { env, timeout: 60_000, label: `ssh ${devices.linux.host} stat` });
      return Number(String(out).trim().split('\n').pop()) || 0;
    } catch { return 0; }
  };
  const out = retried(() => {
    tries += 1;
    if (tries > 1) failed = Math.max(failed, partialSize());
    return runner('rsync', ['--stats', '-t', '--partial-dir=.rsync-partial', '-e', `ssh ${sshOptions.join(' ')}`, ipa, `${devices.linux.host}:${folder}/${name}`], { env, timeout: 30 * 60_000, label: `rsync IPA to ${devices.linux.host}` });
  }, { log, label: 'rsync IPA', ...retryOptions });
  const stats = parseRsyncStats(out);
  if (failed > 0) log(`HUB_MAC_BYTES_RETRIED ${failed} bytes moved by failed IPA attempts (kept as a partial and resumed)`);
  return { out: (stats.sent ?? statSync(ipa).size) + failed, in: stats.received ?? 0, failed };
}

// The store hooks the ios lane runs (a seam for tests: the hooks are the app's own tools).
export const storeHooks = { run: hook, output: hookOutput };

// ios.store.state: one line of JSON on stdout, {"present": true|false, "version": "X.Y.Z", "build": "N", "state": "..."},
// for the planned HUB_VERSION and HUB_IOS_BUILD. present means App Store Connect already has that exact (version, build):
// the upload is skipped and assign still runs. An answer about another build, or no answer, is a failure (stage deliver):
// guessing could upload twice or skip an upload that never happened.
export function parseStoreState(text, { version, build }) {
  const line = String(text ?? '').trim().split('\n').filter(Boolean).pop() ?? '';
  let answer;
  try { answer = JSON.parse(line); } catch { throw new Error(`hook ios.store.state must print one line of JSON ({"present": true|false, "version", "build"}), got ${JSON.stringify(line.slice(0, 80))}`); }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) || typeof answer.present !== 'boolean') throw new Error('hook ios.store.state must answer {"present": true|false, ...}');
  if (answer.state !== undefined && answer.state !== null && (typeof answer.state !== 'string' || answer.state.length > 60)) throw new Error('hook ios.store.state: state must be a short string');
  // Legacy negative answers may omit identity entirely. Once either identity field is
  // supplied, both must name the plan, even when the build was reported absent.
  if ((answer.present || 'version' in answer || 'build' in answer) && (typeof answer.version !== 'string' || !['string', 'number'].includes(typeof answer.build) || answer.version !== String(version) || String(answer.build) !== String(build))) {
    throw new Error(`hook ios.store.state answered for ${answer.version} (${answer.build}), not the planned ${version} (${build})`);
  }
  return { present: answer.present, state: answer.state ?? null };
}

// ios.store.review: one line of JSON on stdout, {"state": "...", "detail"?: "..."}, read after assign. NOT_REQUIRED: only
// internal groups, no review. NOT_SUBMITTED: an external group holds the build and nothing has submitted it yet. Then
// Apple's own: WAITING_FOR_REVIEW, IN_REVIEW, APPROVED, REJECTED. UNKNOWN is the hub's own for a hook that failed.
export const reviewStates = Object.freeze(['NOT_REQUIRED', 'NOT_SUBMITTED', 'WAITING_FOR_REVIEW', 'IN_REVIEW', 'APPROVED', 'REJECTED']);
export function parseStoreReview(text) {
  const line = String(text ?? '').trim().split('\n').filter(Boolean).pop() ?? '';
  let answer;
  try { answer = JSON.parse(line); } catch { throw new Error(`hook ios.store.review must print one line of JSON ({"state": ...}), got ${JSON.stringify(line.slice(0, 80))}`); }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) || !reviewStates.includes(answer.state)) throw new Error(`hook ios.store.review must answer a state of ${reviewStates.join(', ')}`);
  if (answer.detail !== undefined && (typeof answer.detail !== 'string' || answer.detail.length > 200 || /[\r\n]/.test(answer.detail))) throw new Error('hook ios.store.review: detail must be one short line');
  return { state: answer.state, ...(answer.detail ? { detail: answer.detail } : {}) };
}

// The job token only crosses into the TestFlight upload hook. A missing token on
// an Actions run cannot fall back to a saved runner login, even on a first attempt.
export function uploadHookEnvironment(config, env, hooks) {
  if (!config.testflight || config.dryRun) return hooks;
  if (env.GITHUB_RUN_ID && !env.GH_TOKEN) throw new Error('iOS TestFlight requires the ephemeral job token; no saved gh login fallback');
  return env.GH_TOKEN ? { ...hooks, GH_TOKEN: env.GH_TOKEN } : hooks;
}

// The TestFlight step of the ios lane: ios.store.state (when the app declares it), then, on a real run, upload unless
// App Store Connect already has the build, then assign. `store` is the receipt's TestFlight record, updated in place so
// a failure receipt carries how far it got. Returns the receipt's one-line note.
export function testflightStep({ spec, config, store, storeIpa = null, hooks, uploadHooks = hooks, env = process.env, log = console.log, runHook = storeHooks.run, runOutput = storeHooks.output }) {
  const to = groupsLabel(Array.isArray(store.groups) && store.groups.length > 0 ? store.groups : defaultGroups);
  const built = storeIpa ? `the App Store IPA ${storeIpa.version} (${storeIpa.build}) is built and checked; ` : '';
  try {
    let known = null;
    if (!config.dryRun && !spec.store.state && Number(env.GITHUB_RUN_ATTEMPT) > 1) {
      // A warning, not a refusal: most reruns follow a failure before upload (disk, handoff, an unreachable iPad), and
      // refusing them would end autoship's one recovery for every app without the hook. The app's upload hook stays the
      // guard against a second upload; the hook lets a rerun after a good upload skip it and just assign.
      log('::warning::HUB_TESTFLIGHT_NO_STATE_HOOK this rerun cannot tell whether an earlier attempt already uploaded the build; the app should declare ios.store.state (README, "Hooks") so a rerun after a good upload skips straight to assign');
    }
    if (spec.store.state) {
      known = parseStoreState(runOutput('ios.store.state', spec.store.state, { cwd: config.cwd, env: hooks }), { version: store.version, build: store.build });
      store.state = known.state;
      log(`HUB_TESTFLIGHT_STATE ${store.version} (${store.build}) ${known.present ? `is in App Store Connect${known.state ? ` (${known.state})` : ''}` : 'is not in App Store Connect yet'}`);
    }
    if (config.dryRun) return `dry run: ${built}${known ? `App Store Connect ${known.present ? 'has' : 'does not have'} ${store.version} (${store.build}); ` : ''}upload and assign were not called`;
    if (known?.present) {
      store.uploaded = 'earlier';
      log(`HUB_TESTFLIGHT_ALREADY_UPLOADED ${store.version} (${store.build}) is in App Store Connect${known.state ? ` (${known.state})` : ''}; upload skipped, assign runs`);
    } else {
      // Record what the original attempt tried, even when the hook exits red.
      // The hub receipt binds these bytes; recovery will still demand Apple's
      // positive read for this exact build before it may assign.
      if (config.recoveryEvidence) {
        const evidence = JSON.stringify({ version: store.version, build: String(store.build), bundle: config.recoveryEvidence.bundle, artifact_sha256: config.recoveryEvidence.sha256 }) + '\n';
        try { writeFileSync(config.recoveryEvidence.path, evidence, { flag: 'wx', mode: 0o600 }); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const info = lstatSync(config.recoveryEvidence.path);
          if (!info.isFile() || info.isSymbolicLink() || readFileSync(config.recoveryEvidence.path, 'utf8') !== evidence) throw new Error('HUB_TESTFLIGHT_UPLOAD_INTENT_CONFLICT existing output differs; preserve it and reconcile the original attempt before upload');
          store.receipt_sha256 = createHash('sha256').update(evidence).digest('hex');
          throw new Error('HUB_TESTFLIGHT_UPLOAD_RECONCILE identical prior intent; confirm exact Apple state through ios.store.state before retry, or use assignment-only recovery with authenticated successful upload evidence; no upload called');
        }
        store.receipt_sha256 = createHash('sha256').update(evidence).digest('hex');
      }
      runHook('ios.store.upload', spec.store.upload, { cwd: config.cwd, env: uploadHooks });
      store.uploaded = 'run';
    }
    runHook('ios.store.assign', spec.store.assign, { cwd: config.cwd, env: hooks });
    store.status = 'assigned';
    // Where Apple's beta review stands is information, never a gate: a hook that cannot say leaves "unknown" and a warning.
    if (spec.store.review) {
      try {
        store.review = parseStoreReview(runOutput('ios.store.review', spec.store.review, { cwd: config.cwd, env: hooks }));
        log(`HUB_TESTFLIGHT_REVIEW ${store.review.state}${store.review.detail ? `: ${store.review.detail}` : ''}`);
      } catch (error) {
        store.review = { state: 'UNKNOWN', detail: firstLine(error.message).replace(/^::error::/, '').slice(0, 200) };
        log(`::warning::beta review state unknown (${store.review.detail}); the build is assigned`);
      }
    }
    const review = store.review ? `; beta review ${store.review.state}` : '';
    return `${store.uploaded === 'earlier' ? 'already in App Store Connect (ios.store.state); assigned to' : 'uploaded and assigned to'} ${to} by the app hooks${review}`;
  } catch (error) {
    Object.assign(store, { status: 'failed', reason: firstLine(error.message).replace(/^::error::/, '').slice(0, 300) });
    throw error;
  }
}

// The Mac's `mac-ios` lock is taken twice by the ios job (the device build, then a store build), and both takes wait in its Queue
// the same way (AD-22). `entered` tells a wait that ran out from an error raised while the lane holds the Mac: only the wait
// is contention. The lock wrote the one `timeout` event (`reason: ios-lane-contention`); the lane records who blocked it as the
// same `contention` record Android writes, logs it, and rethrows, so the job goes red (iOS has no `pending` on contention: the
// build and the lane hold are one, FR-30 does not reach it in v1). A caller's `onBusy` fixes the receipt's stage and records.
export async function macLane(fn, { track, what, env, log = console.log, lockOptions = {}, onBusy = () => {}, ...options }) {
  let entered = false;
  try {
    return await withLock('mac-ios', async () => { entered = true; return fn(); }, { env, timeoutReason: 'ios-lane-contention', ...options, ...lockOptions });
  } catch (error) {
    if (!entered && error?.code === 'HUB_LOCK_TIMEOUT') {
      track.receipt.contention = { lock: 'mac-ios', reason: 'ios-lane-contention', blocked_by: error.holds ?? holdsOf(error.owner) };
      log(`HUB_IOS_LANE_BUSY ${what} code=${error.code}: ${firstLine(error.message)}`);
      onBusy(error);
    }
    throw error;
  }
}

// The receipt's TestFlight record, as the ios lane starts it. The marketing version is the app's train (HUB_IOS_VERSION), the
// deploy's own version without one.
export function storeRecord({ config, env, policy, storeIpa = null, ...fields }) {
  return { status: 'checked', version: config.iosVersion || config.version, build: storeIpa?.build ?? (config.iosBuild || null), groups: testflightPolicyOf(policy.apps[env.GITHUB_REPOSITORY ?? '']).groups, uploaded: null, state: null, review: null, reason: null, ...fields };
}

// The second `mac-ios` take: a Mac-only app (ios.store.build) builds and signs its App Store IPA here, a dry run included. A wait
// that runs out is reported at stage deliver with a failed `store` record and no holder name in it: the iPad's own delivery (an
// install already read back) stands, and only the store step is red.
export async function storeTake({ track, spec, config, policy, out, team, hooks, env, runner, log = console.log, lockOptions = {}, build = buildStoreIpa }) {
  const storeIpa = await macLane(() => build({ spec, config, out, team, hooks, env, runner, log }), {
    track, what: 'store', env, log, lockOptions, timeoutMs: 40 * 60_000, endsReservation: true,
    onBusy: () => {
      track.stage = 'deliver';
      track.receipt.store = storeRecord({ config, env, policy, status: 'failed', reason: "mac-ios busy: the App Store IPA was not built; the iPad's delivery stands" });
    },
  });
  track.receipt.store_ipa = receiptStoreIpa(storeIpa);
  return storeIpa;
}

export async function ios(config, { env = process.env, home = homedir(), log = console.log, runner = runBounded, sleep, now, linkNow = null, lockOptions = {}, retentionStateOf, inspect = inspectIpa, ipadFactory = ({ env: current, devices: target }) => createIpad({ devicectl: createDevicectl({ env: current }), udid: target.ios.udid, model: target.ios.model }) } = {}) {
  const { policy } = policyBanner(log);
  const manifest = await loadManifest(config.cwd, config.manifest);
  return guarded('ios', join(config.out, 'ios'), config, env, async track => {
    const spec = manifest.ios ?? (() => { throw new Error('the manifest has no ios section'); })();
    const devices = loadDevices(env);
    const hasHandoff = Boolean(spec.export) && (!config.dryRun || config.dryHandoff);
    // The sweep runs inside the existing device take below; it must not enqueue
    // a separate mac-ios claim or emit a second timeout for one lane.
    if (hasHandoff) {
      try { touchRunFolder(join(home, devices.mac.handoff_dir), env); }
      catch (error) { log(`::warning::handoff touch skipped (${firstLine(error.message)})`); }
    }
    requirePlan(config);
    uploadHookEnvironment(config, env, {}); // refuse before build or any device/store side effect
    // Before anything can fail: the next run's checkout on this Mac fetches a delta, not the whole tree (lib/git.mjs).
    rememberCheckout({ cwd: config.cwd, env, log });
    const out = join(config.out, 'ios');
    await mkdir(out, { recursive: true });
    track.receipt = { version: config.version };
    const notes = [];
    const delivery = { platform: 'ios', target: devices.ios.model, device: devices.ios.name, version: config.version, build: null, sha256: null, verified: false, status: 'pending', reason: null };
    track.receipt.delivery = delivery;
    const macBytes = { in: 0, out: 0 };

    track.stage = 'build';
    applyBump(config, env);
    const hooks = hookEnvironment(config, env, { HUB_TEAM: devices.apple.team, ...testflightHookEnv(policy, env) });
    const uploadHooks = uploadHookEnvironment(config, env, hooks);
    // Dry runs skip upload. This uses its token context only to prove history
    // transport; job/step outcomes never establish upload eligibility here.
    if (config.dryRun && config.testflight && Number(env.GITHUB_RUN_ATTEMPT) > 1) {
      try {
        const history = readHistory({ env: uploadHookEnvironment({ ...config, dryRun: false }, env, hooks) });
        log(`HUB_IOS_HISTORY_TRANSPORT_READ ${JSON.stringify(history)}`);
      } catch (error) {
        log('HUB_IOS_HISTORY_TRANSPORT_REFUSED authenticated complete history was not established');
        throw error;
      }
    }
    let consumedGeneration = null;
    const handoff = Boolean(spec.export) && (!config.dryRun || config.dryHandoff);
    const receiveExport = async () => {
    if (handoff) {
      let exportReceipt;
      try { exportReceipt = JSON.parse(readFileSync(join(out, 'hub-receipt-ios-export.json'), 'utf8')); } catch { throw new Error('hub-receipt-ios-export.json is missing (the ios-receipt artifact): the Mac cannot check the handoff'); }
      const expected = Object.fromEntries((exportReceipt.artifacts ?? []).map(item => [item.name, item.sha256]));
      const names = [spec.archive, spec.receipt, ...(config.testflight ? [spec.store.archive, spec.store.receipt] : [])];
      const generation = exportReceipt.recovery?.schema === 2;
      if (generation) recoverySelection({ env, config, files: names, receipt: exportReceipt });
      const folder = handoffFolder(env, { generation, attempt: exportReceipt.run_attempt, id: exportReceipt.handoff?.generation_id });
      const receive = async () => {
        if (generation && Number(env.GITHUB_RUN_ATTEMPT) > Number(exportReceipt.run_attempt) && !existsSync(join(home, devices.mac.handoff_dir, folder))) {
          await recoverExport({ names, receipt: exportReceipt, config, env, devices, out, runner, log });
        } else {
          await receiveHandoff({ names, expected, archives: exportReceipt.handoff?.archives ?? [], base: devices.mac.handoff_dir, into: out, env, home, runner, log, generation, attempt: exportReceipt.run_attempt, id: exportReceipt.handoff?.generation_id });
        }
      };
      await receive();
      if (generation) consumedGeneration = { attempt: exportReceipt.run_attempt, id: exportReceipt.handoff?.generation_id };
      if (exportReceipt.handoff?.mac_bytes) { macBytes.in += exportReceipt.handoff.mac_bytes.in ?? 0; macBytes.out += exportReceipt.handoff.mac_bytes.out ?? 0; }
    }
    };
    const canBuild = !spec.export || handoff;
    let ipa = null;
    let facts = null;

    // A present iPad that refuses the install or the readback is this run's failure, but the IPA is built and checked:
    // it still goes back for over-the-air and deliver publishes it with the iPad failed. Anything earlier stops here.
    let deviceError = null;
    let deviceStage = null;
    // The run's Reservation of the Mac ends with its last `mac-ios` hold (Story 2.6): this one, unless a TestFlight build takes the
    // Mac a second time below. A device that failed keeps it, so a rerun of this job is served at the run's place.
    const needsStoreTake = Boolean(config.testflight && spec.store?.build);
    track.stage = 'preflight';
    await macLane(async () => {
      track.stage = 'preflight';
      try { pruneHandoffFolders({ root: join(home, devices.mac.handoff_dir), apps: Object.keys(policy.apps), env, log, ...(retentionStateOf ? { stateOf: retentionStateOf } : {}) }); }
      catch (error) { log(`::warning::handoff retention skipped (${firstLine(error.message)})`); }
      await receiveExport();
      checkDisk(home, devices, { log });
      if (!canBuild) {
        delivery.reason = 'dry run without dry_handoff: the IPA was not built';
        notes.push('dry run without dry_handoff: the Xcode project stayed on big-chungus, so the iPad build and its IPA checks did not run');
        log('HUB_IPAD_SKIPPED dry run without dry_handoff');
        return;
      }
      track.stage = 'build';
      hook('ios.device', spec.device, { cwd: config.cwd, env: hooks });
      const artifact = join(out, spec.device_artifact);
      let ipaPath;
      try { statSync(artifact); } catch { throw new Error(`the ios.device hook did not leave ${spec.device_artifact} in $HUB_OUT/ios`); }
      ipaPath = spec.device_artifact.endsWith('.xcarchive')
        ? exportIpa({ archive: artifact, out: join(out, 'device-export'), team: devices.apple.team, env, timeoutMs: Number(env.HUB_EXPORT_TIMEOUT_MS) || 900_000 })
        : artifact;
      if (!statSync(ipaPath).isFile()) throw new Error(`${spec.device_artifact} is not an .ipa file`);
      facts = inspect({ ipa: ipaPath, into: join(out, 'ipa-check'), bundle: spec.bundle, version: config.version, team: devices.apple.team, udid: devices.ios.udid, signer: devices.apple.dev_signer_sha1, env });
      const sha256 = await sha256File(ipaPath);
      const bytes = statSync(ipaPath).size;
      ipa = { verified: true, sha256, bytes, build: facts.build, signer: facts.signer, profile: facts.profile, path: ipaPath, sent: false, staged_name: null };
      Object.assign(delivery, { build: facts.build, sha256 });
      track.receipt.ipa = receiptIpa(ipa);
      log(`HUB_IPA_OK ${facts.bundle} ${facts.version} (${facts.build}) signer=${facts.signer.slice(0, 8)} profile=${facts.profile.name} bytes=${bytes}`);
      if (!config.dryRun) ipa.outbox = keepInOutbox({ ipa: ipaPath, home, devices, slug: manifest.project.slug, version: facts.version, build: facts.build, log });

      track.stage = 'preflight';
      const ipad = ipadFactory({ env, devices });
      const reach = await reachIpad(ipad, { waitMs: Number(env.HUB_IPAD_WAIT_MS) || policy.devices.ipad_wait_s * 1000, ...(sleep ? { sleep } : {}), ...(now ? { now } : {}) });
      if (!reach.reachable) {
        delivery.reason = reach.reason;
        notes.push(`the iPad is away (${reach.detail ?? reach.reason}): pending; Install on iPad and the catch-up deliver it later`);
        log(`HUB_IPAD_PENDING ${facts.version} (${facts.build}): ${reach.detail ?? reach.reason}`);
        return;
      }
      let before;
      try { before = ipad.installed(spec.bundle); } catch (error) {
        delivery.reason = 'asleep or away';
        log(`HUB_IPAD_PENDING devicectl could not read the iPad's apps (${firstLine(error.message).slice(0, 120)})`);
        return;
      }
      const was = before ? `${before.version} (${before.build})` : 'nothing';
      if (before && newerOnDevice(before, facts)) {
        log(`HUB_IPAD_NEWER the iPad runs ${was}, newer than ${facts.version} (${facts.build})`);
        throw new Error(`HUB_IPAD_NEWER the iPad runs ${spec.bundle} ${was}, newer than this build ${facts.version} (${facts.build}); the hub never downgrades it`);
      }
      if (config.dryRun) {
        delivery.reason = `dry run: would install over ${was}`;
        notes.push(`dry run: would install ${facts.version} (${facts.build}) over ${was} on the iPad`);
        log(`HUB_IPAD_DRY_RUN would install ${facts.version} (${facts.build}) over ${was}`);
        return;
      }
      try {
        track.stage = 'install';
        ipad.install(facts.app);
        track.stage = 'verify';
        const after = ipad.installed(spec.bundle);
        if (!after || after.version !== facts.version || after.build !== facts.build) throw new Error(`readback: the iPad reports ${after ? `${after.version} (${after.build})` : 'no app'} after the install, expected ${facts.version} (${facts.build})`);
        Object.assign(delivery, { verified: true, status: 'installed', reason: null });
        notes.push(`installed on the iPad over ${was}; readback ${after.version} (${after.build})`);
        log(`HUB_IPAD_INSTALLED ${after.version} (${after.build}) over ${was}`);
      } catch (error) {
        deviceError = error;
        deviceStage = track.stage;
        Object.assign(delivery, { verified: false, status: 'failed', reason: firstLine(error.message).replace(/^::error::/, '').slice(0, 300) });
        log(`HUB_IPAD_FAILED at ${deviceStage}: ${delivery.reason}; the checked IPA is still published for Install on iPad`);
      }
    }, { track, what: 'device', env, log, lockOptions, timeoutMs: 40 * 60_000, endsReservation: () => !deviceError && !needsStoreTake });

    // The IPA goes back to big-chungus when the iPad will need it over the air (a real run that did not install it),
    // or when the link costs nothing, read again here on the Mac: the gate's reading can be an hour old by now. A dry
    // run never sends on a link it cannot confirm.
    if (ipa) {
      const needsOta = !config.dryRun && delivery.status !== 'installed';
      const fresh = linkNow ? linkNow() : macGatewayLink({ lanCidr: policy.mac.lan_cidr, env, runner });
      const free = fresh.link === 'home';
      log(`HUB_MAC_LINK ${fresh.link} (on the Mac, before the IPA send${fresh.gateway ? `: gateway ${fresh.gateway}` : ''}; the gate read ${config.macLink || 'unknown'})`);
      if (needsOta || free) {
        const stage = track.stage;
        track.stage = 'build';
        const name = ipaName(manifest.project.slug, config.version, ipa.build);
        try {
          const sent = sendIpa({ ipa: ipa.path, name, devices, env, runner, log, sleep: sleep ? ms => sleep(ms) : undefined });
          macBytes.out += sent.out;
          macBytes.in += sent.in;
          Object.assign(ipa, { sent: true, staged_name: name });
          track.receipt.ipa = receiptIpa(ipa);
          log(`HUB_OUTBOX_SENT ${name} ${ipa.bytes} bytes to ${devices.linux.host} (${needsOta ? 'the iPad needs it over the air' : 'the link is not metered'}${config.dryRun ? '; dry run' : ''})`);
        } catch (error) {
          if (!deviceError) throw error;
          log(`::warning::the IPA did not reach ${devices.linux.host} (${firstLine(error.message)}); the iPad's failure is the one reported`);
        }
        track.stage = stage;
      } else {
        const why = config.dryRun ? `dry run on a ${fresh.link} link` : 'the iPad has it and the link is metered';
        log(`HUB_OUTBOX_SKIPPED ${why}`);
        notes.push(`IPA not sent to big-chungus: ${why}`);
      }
    }
    log(`HUB_MAC_BYTES in=${macBytes.in} out=${macBytes.out} (this run's measured transfers: handoff and IPA, failed attempts included)`);
    track.receipt.mac_bytes = macBytes;
    if (deviceError) {
      track.stage = deviceStage;
      throw deviceError;
    }

    let testflight = null;
    let storeIpa = null;
    if (config.testflight) {
      // A Mac-only app (ios.store.build) builds and signs its App Store IPA here, a dry run included: the hub checks it
      // (bundle, version, build, distribution signer, App Store profile) before anything can be uploaded.
      if (spec.store.build) {
        track.stage = 'build';
        storeIpa = await storeTake({ track, spec, config, policy, out, team: devices.apple.team, hooks, env, runner, log, lockOptions });
      }
      // Publishing, not the device: a failed upload or assign is reported at stage deliver and the iPad keeps its status.
      track.stage = 'deliver';
      track.receipt.store = storeRecord({ config, env, policy, storeIpa });
      // The exact exported store project is already checked by ios-export.
      // The Mac-only IPA is checked by buildStoreIpa above.
      const storeArchive = !config.dryRun && spec.store.archive && readFileSync(join(out, 'hub-receipt-ios-export.json'), 'utf8');
      const storeArtifact = storeIpa ? { sha256: storeIpa.sha256 } : (storeArchive ? JSON.parse(storeArchive).artifacts?.find(item => item.name === spec.store.archive) : null);
      if (!config.dryRun && storeArtifact) config.recoveryEvidence = { path: join(out, 'testflight-upload.json'), bundle: spec.store.bundle ?? spec.bundle, sha256: storeArtifact.sha256 };
      testflight = testflightStep({ spec, config, store: track.receipt.store, storeIpa, hooks, uploadHooks, env, log });
      notes.push(`TestFlight: ${testflight}`);
      if (storeIpa) log(`HUB_TESTFLIGHT ${config.dryRun ? 'DRY RUN' : 'UPLOADED'} ${storeIpa.bundle} ${storeIpa.version} (${storeIpa.build}) sha256=${short(storeIpa.sha256)}`);
    }
    if (!config.dryRun) {
      try { installCurrent({ hubRef: env.HUB_REF, home, log }); } catch (error) { log(`::warning::could not refresh the catch-up code (${firstLine(error.message)})`); }
    }
    await writeReceipt(out, buildReceipt({ lane: 'ios', config, env, version: config.version, build: delivery.build, notes, delivery, ipa: ipa ? receiptIpa(ipa) : null, testflight, store: track.receipt.store ?? null, store_ipa: storeIpa ? receiptStoreIpa(storeIpa) : null, mac_bytes: macBytes }), env);
    if (consumedGeneration) {
      try {
        await withLock('mac-ios', () => dropHandoffGeneration(join(home, devices.mac.handoff_dir), env, consumedGeneration.attempt, consumedGeneration.id, log), { env, log, ...lockOptions });
      } catch (error) { log(`::warning::handoff cleanup skipped (${firstLine(error.message)})`); }
    }
    return { out, delivery, ipa, notes, macBytes };
  });
}
