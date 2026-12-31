// android (Linux): build and check the APK as v3 did, stage it on big-chungus for deliver, then look for the S26 for
// 30 s: present means `adb install -r` and readback (installed), away means pending. Then Quickdrop (real runs, and
// only while the S26 syncs from the LAN; never over a newer APK). play and release publish after the build checks, S26
// or not; since v1.1.3 each writes its own receipt, so a failed upload is reported at stage deliver and never turns
// the S26's delivery into a failure.
//
// MOBI-14: an app may declare more signed editions (android.editions). Each one is built with its own hook (HUB_EDITION
// names it), checked against its own package, signer pin and the planned version, staged in its own folder and given
// its own receipt (lane android-edition-<name>), all before the S26 is looked at, so a broken edition fails a dry run
// and a real run at stage build. Only the device edition (the top-level android block) is ever installed or dropped in
// Quickdrop; the extra editions go to the private Release, and a public one to its edition page in deliver.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { accessFor } from '../lib/access.mjs';
import { findInstalled } from '../lib/android-installed.mjs';
import { androidLockOf, devicesForApp, phoneTargetOf, targetAdb, targetLabel, targetMarker } from '../lib/android-target.mjs';
import { checkBundleIdentity, verifyPlayBundle } from '../lib/aab.mjs';
import { apkIdentity, verifySigner } from '../lib/android.mjs';
import { hookEnvironment } from '../lib/config.mjs';
import { loadDevices } from '../lib/devices.mjs';
import { launchSmoke } from '../lib/launch-smoke.mjs';
import { hook, run } from '../lib/exec.mjs';
import { reconcileRelease } from '../lib/github-release.mjs';
import { priorPlay, recoverPlay, stageRecoveredPlay, retainedReleaseAssets } from '../lib/play-recovery.mjs';
import { recoverRelease } from '../lib/release-recovery.mjs';
import { exportGodot } from '../lib/godot.mjs';
import { apkName, busyReason } from '../lib/latest.mjs';
import { holdsOf, releaseReservation, withLock } from '../lib/lock.mjs';
import { editionApkName, editionLane, isPublicEdition } from '../lib/editions.mjs';
import { editionsOf, loadManifest } from '../lib/manifest.mjs';
import { editionPinOf, loadPolicy, playTracksOf, requiredPlayTracksOf, tagOf } from '../lib/policy.mjs';
import { bundleFileName, confirmUploaded, deployPlayStatuses, digestOf, playHookEnv, reconcileRequired, uploadBundle, withPlayEdit } from '../lib/play.mjs';
import { clearPlayOrder, markPlayUploaded, notePlayOrder, playOrderDeadline, playUploaded, waitForLowerCodes } from '../lib/play-order.mjs';
import { playTargetOf } from '../lib/policy.mjs';
import { dropApk, s26OnLan } from '../lib/quickdrop.mjs';
import { buildReceipt, setOutputs, sha256File, writeReceipt } from '../lib/receipt.mjs';
import { notesKey, notesText, plannedNotes, assertNotesRevision } from '../lib/release-notes.mjs';
import { jobWriter, readObject } from '../lib/s3.mjs';
import { retain as retainRunEvidence } from '../lib/run-evidence.mjs';
import { latestKey, parseLatest } from '../lib/latest.mjs';
import { dedicatedPhones } from '../lib/qa-phones.mjs';
import { assertNoUnknownSmoke } from '../../catchup/catchup.mjs';
import { applyBump, checkAppReceipt, exists, guarded, policyBanner, readPlanReceipt, readReceipts, requirePlan, semver, stagingDir } from './common.mjs';

// Away is the code findPhone attaches, never its wording: the message names the reason (absent, unauthorized, offline).
const notOnAdb = error => error?.code === 'HUB_PHONE_AWAY';

function recoveryStaging(config, manifest, env, home, app) {
  const devices = devicesForApp(loadDevices(env), app);
  const root = join(stagingDir(env, devices, home), 'android');
  return {
    apk: join(root, apkName(manifest.project.slug, config.version, config.androidCode)),
    editions: Object.fromEntries(editionsOf(manifest).map(({ name }) => [name, join(root, 'editions', name, editionApkName(manifest.project.slug, name, config.version, config.androidCode))])),
  };
}

async function androidLane(config, manifest, { env, home, track, policy, log, quickdropLink, lockOptions, smoke }) {
  const spec = manifest.android ?? (() => { throw new Error('the manifest has no android section'); })();
  const app = policy.apps[env.GITHUB_REPOSITORY ?? ''] ?? null;
  const devices = devicesForApp(loadDevices(env), app);
  const lock = androidLockOf(app);
  const label = targetLabel(devices);
  const marker = targetMarker(devices);
  const user = devices.android.user ?? null;
  requirePlan(config);
  const out = join(config.out, 'android');
  await mkdir(out, { recursive: true });
  track.receipt = { version: config.version, androidCode: config.androidCode };

  track.stage = 'build';
  applyBump(config, env);
  const hooks = hookEnvironment(config, env, { HUB_TEAM: devices.apple.team });
  const target = config.play ? playTargetOf(policy.apps[env.GITHUB_REPOSITORY ?? ''], spec.package) : null;
  const prior = target ? await priorPlay({ config, env, manifest, target, tracks: requiredPlayTracksOf(app) }) : null;
  const playRecovery = prior?.committed ?? prior?.intent ?? null;
  const releaseRecovery = !playRecovery && !config.dryRun && policy.delivery.release && Number(env.GITHUB_RUN_ATTEMPT || 1) > 1 ? await recoverRelease({ config: { ...config, releaseTag: tagOf(app, config.version) }, env, manifest, policy, staging: recoveryStaging(config, manifest, env, home, app) }) : null;
  const recovered = playRecovery ?? releaseRecovery;
  if (config.play && releaseRecovery) throw new Error('HUB_RELEASE_RECOVERY_REFUSED Play commit evidence is missing');
  const editionsDeclared = editionsOf(manifest);
  let retained = null;
  if (recovered) {
    if (recovered.candidate === 'legacy') throw new Error('HUB_PLAY_RECOVERY_REFUSED retained device build is unavailable');
    const assets = [join(out, basename(spec.artifact)), ...(spec.receipt ? [join(out, basename(spec.receipt))] : []), join(out, 'hub-receipt-android.json')];
    for (const { name } of editionsDeclared) assets.push(join(out, 'editions', name, editionApkName(manifest.project.slug, name, config.version, config.androidCode)), join(out, `hub-receipt-${editionLane(name)}.json`));
    retained = await retainedReleaseAssets(recovered, config, env, assets, spec.receipt ? basename(spec.receipt) : null);
  }
  const apk = join(out, basename(spec.artifact));
  if (retained) {
    await copyFile(retained[0], apk);
    if (spec.receipt) await copyFile(retained[1], join(out, basename(spec.receipt)));
    log('HUB_ANDROID_RECOVERY_STAGED retained device APK; no rebuild');
  } else {
    if (spec.prepare) hook('android.prepare', spec.prepare, { cwd: config.cwd, env: hooks });
    if (spec.export) hook('android.export', spec.export, { cwd: config.cwd, env: hooks });
    else await exportGodot({ project: join(config.cwd, spec.godot.path), preset: spec.godot.preset, output: join(config.cwd, spec.artifact), env: hooks });
    const built = join(config.cwd, spec.artifact);
    if (!exists(built)) throw new Error(`the export hook did not produce ${spec.artifact}`);
    await copyFile(built, apk);
  }
  const sha256 = await sha256File(apk);
  const artifacts = [{ name: basename(spec.artifact), sha256 }];
  track.receipt.artifacts = artifacts;
  const signer = verifySigner({ apk, expected: spec.signer_sha256, env, home }).signer_sha256;
  log(`APK_SIGNER_OK ${signer}`);
  const identity = apkIdentity({ apk, env, home });
  if (identity.package !== spec.package) throw new Error(`the APK is ${identity.package}, the manifest pins ${spec.package}`);
  if (identity.versionName !== config.version || String(identity.versionCode) !== config.androidCode) throw new Error(`the APK carries ${identity.versionName} (${identity.versionCode}) but the plan says ${config.version} (${config.androidCode}); the bump did not reach the export`);
  if (!retained && spec.receipt && exists(join(config.cwd, spec.receipt))) {
    await checkAppReceipt(join(config.cwd, spec.receipt), config, spec.receipt);
    await copyFile(join(config.cwd, spec.receipt), join(out, basename(spec.receipt)));
  }
  if (spec.receipt && exists(join(out, basename(spec.receipt)))) {
    artifacts.push({ name: basename(spec.receipt), sha256: await sha256File(join(out, basename(spec.receipt))) });
  }
  if (config.play) {
    // The Play upload goes to the policy's store package (the device package when the app has no separate Play app).
    // The hook builds and signs with what the hub tells it; the hub then reads the copy it will upload.
    log(`HUB_PLAY_TARGET ${target.package}${target.split ? ` (store package; the device app is ${spec.package})` : ' (the device package)'}`);
    const stagedAab = join(out, basename(spec.bundle_artifact));
    if (recovered) {
      await stageRecoveredPlay(recovered, out, spec.bundle_artifact);
      log(`HUB_PLAY_RECOVERY_STAGED ${recovered.receipt?.play?.bundle?.name ?? recovered.intent?.bundle?.name}: retained bytes, no bundle rebuild`);
    } else {
      hook('android.bundle', spec.bundle, { cwd: config.cwd, env: playHookEnv(hooks, target, spec.bundle_signing) });
      const aab = join(config.cwd, spec.bundle_artifact);
      if (!exists(aab)) throw new Error(`the bundle hook did not produce ${spec.bundle_artifact}`);
      await copyFile(aab, stagedAab);
    }
    const aabSha256 = await sha256File(stagedAab);
    const { size: aabBytes } = statSync(stagedAab);
    if (target.split) {
      const facts = verifyPlayBundle({ aab: stagedAab, expect: { package: target.package, versionCode: config.androidCode, uploadSha256: target.uploadSha256 }, env, home });
      log(`HUB_PLAY_BUNDLE_OK ${facts.package} versionCode=${facts.versionCode} upload_sha256=${facts.upload_sha256}`);
      track.receipt.play = { package: facts.package, versionCode: facts.versionCode, upload_sha256: facts.upload_sha256, sha256: aabSha256, bytes: aabBytes };
    } else {
      // No store split is pinned, so the signer is Play's to judge — but the package and the planned versionCode are
      // read out of the bundle all the same, and the upload is checked byte for byte against Play's own sha256.
      const facts = checkBundleIdentity({ aab: stagedAab, expect: { package: target.package, versionCode: config.androidCode } });
      log(`HUB_PLAY_BUNDLE_READ ${facts.package} versionCode=${facts.versionCode}: no store split is pinned, so the signer is Play's to judge; the upload is checked byte for byte`);
      track.receipt.play = { package: facts.package, versionCode: facts.versionCode, upload_sha256: null, sha256: aabSha256, bytes: aabBytes };
    }
    log(`HUB_PLAY_BUNDLE_STAGED ${basename(spec.bundle_artifact)} sha256=${aabSha256} bytes=${aabBytes}`);
    artifacts.push({ name: basename(spec.bundle_artifact), sha256: aabSha256 });
  }
  const { size: bytes } = statSync(apk);
  log(`HUB_ANDROID_BUILT ${basename(spec.artifact)} ${config.version} (${config.androidCode}) sha256=${sha256} bytes=${bytes}`);

  // Staging: deliver publishes from here (dry runs too, so deliver's checks run; it removes a dry run's folder).
  const name = apkName(manifest.project.slug, config.version, config.androidCode);
  const stageDir = join(stagingDir(env, devices, home), 'android');
  mkdirSync(stageDir, { recursive: true });
  copyFileSync(apk, join(stageDir, name));
  const staged = { name, bytes, sha256 };
  track.receipt.staged = staged;
  log(`HUB_STAGED ${name} ${bytes} bytes for deliver`);

  // The extra editions, built and verified before the S26 step; none of them is ever an install candidate.
  const editions = [];
  for (const edition of editionsDeclared) {
    if (!retained) editions.push(await buildEdition(config, manifest, edition, { env, home, hooks, out, stageDir, log }));
    else {
      const { name: editionName, spec: editionSpec } = edition;
      const fileName = editionApkName(manifest.project.slug, editionName, config.version, config.androidCode);
      const source = join(recovered.directory, 'editions', editionName, fileName);
      const destination = join(out, 'editions', editionName, fileName);
      await mkdir(join(out, 'editions', editionName), { recursive: true });
      await copyFile(source, destination);
      let appReceipt = null;
      if (editionSpec.receipt) {
        const priorReceipt = join(recovered.directory, 'editions', editionName, basename(editionSpec.receipt));
        if (!exists(priorReceipt) && recovered.candidate !== 'release') throw new Error(`HUB_PLAY_RECOVERY_REFUSED missing edition ${editionName} app receipt`);
        if (exists(priorReceipt)) {
          await checkAppReceipt(priorReceipt, config, editionSpec.receipt);
          await copyFile(priorReceipt, join(out, 'editions', editionName, basename(editionSpec.receipt)));
          appReceipt = { name: basename(editionSpec.receipt), sha256: await sha256File(priorReceipt) };
        }
      }
      const signer = verifySigner({ apk: destination, expected: editionSpec.signer_sha256, env, home }).signer_sha256;
      const identity = apkIdentity({ apk: destination, env, home });
      if (identity.package !== editionSpec.package || identity.versionName !== config.version || String(identity.versionCode) !== config.androidCode) throw new Error(`HUB_PLAY_RECOVERY_REFUSED edition ${editionName} identity mismatch`);
      const sha256 = await sha256File(destination), bytes = statSync(destination).size;
      const stage = join(stageDir, 'editions', editionName);
      mkdirSync(stage, { recursive: true }); copyFileSync(destination, join(stage, fileName));
      editions.push({ edition: editionName, package: editionSpec.package, apk: destination, sha256, signer, bytes, staged: { name: fileName, bytes, sha256 }, public: Boolean(editionSpec.public), appReceipt });
    }
  }
  if (editions.length > 0) track.receipt.editions = editions.map(({ edition, package: pkg, staged: copy }) => ({ edition, package: pkg, staged: copy }));

  const planned = Number(config.androidCode);
  const delivery = { platform: 'android', target: devices.android.model ?? devices.android.name, device: devices.android.name, version: config.version, build: String(planned), sha256, verified: false, status: 'pending', reason: null, ...(devices.android.resource ? { resource: devices.android.resource } : {}) };
  track.receipt.delivery = delivery;
  const notes = [];
  track.stage = 'preflight';
  // `entered` tells a timeout of the wait for the S26 from an error raised while the lane holds it: only the wait going pending is
  // a busy device (FR-30); anything the held step throws still fails the lane.
  let entered = false;
  try {
    await withLock(lock, async () => {
      entered = true;
      const deliver = async () => {
      const adb = targetAdb({ env, home, devices });
      let id;
      let before;
      try {
        ({ id, installed: before } = await findInstalled(adb, devices, spec.package, { waitMs: Number(env.HUB_ADB_LANE_WAIT_MS) || 30_000 }));
      } catch (error) {
        if (!notOnAdb(error)) throw error;
        delivery.reason = devices.android.resource ? `not on adb port ${devices.android.adb_port}` : "not on big-chungus's adb";
        notes.push(`${label} is away: pending; the build is published for Install APK, ${phoneTargetOf(app) ? 'Quickdrop and the catch-up' : 'the catch-up and the sim tooling in the app repo'}`);
        log(`${marker}_PENDING ${config.version} (${planned}) is published for a later install`);
        return;
      }
      const checkLaunch = async () => {
        track.stage = 'verify';
        try { await smoke({ adb, id, pkg: spec.package, user }); }
        catch (error) {
          // A locked or sleeping phone (or another Android user in front) defers only the launch proof; the readback and
          // base.apk sha256 already proved the install, so the lane stays green and the catch-up owns the rest.
          if (error?.deferred) {
            notes.push(`${label}: ${String(error.message).replace(/^launch smoke: /, '')}`);
            log(`${marker}_LAUNCH_DEFERRED ${error.message}`);
            return;
          }
          Object.assign(delivery, { verified: false, status: error.crashed ? 'crashed' : 'failed', reason: error.crashed ? error.exception : error.message });
          throw error;
        }
      };
      const was = before ? `${before.versionName} (${before.versionCode})` : 'nothing';
      if (before && before.versionCode > planned) throw new Error(`${label} has versionCode ${before.versionCode}, above the planned ${planned}; Android would refuse the update (the hub never downgrades)`);
      if (before && before.versionCode === planned) {
        // Only "Re-run failed jobs" of this deploy gets here (or a person who installed it from the link): the same
        // bytes are verified, other bytes reinstall in place.
        if (before.versionName !== config.version) throw new Error(`${label} has versionCode ${planned} as ${before.versionName}, not ${config.version}; something else installed that code`);
        const base = adb.baseApk(id, spec.package, user);
        const onDevice = base === null ? null : adb.sha256(id, base);
        if (onDevice === sha256 && !config.dryRun) {
          await checkLaunch();
          Object.assign(delivery, { verified: true, status: 'installed', reason: null });
          notes.push(`${label} already runs ${was} with this APK (base.apk sha256 matches); not installed again`);
          log(`${marker}_CURRENT ${was} sha256 verified`);
          return;
        }
        notes.push(base === null ? `${label} has no package for Android user ${user}; this APK installs it in place` : `${label} runs ${was} with other bytes; this APK replaces it in place`);
      }
      if (config.dryRun) {
        delivery.reason = `dry run: would install over ${was}`;
        notes.push(`dry run: would install ${config.version} (${planned}) over ${was} on ${label}`);
        log(`${marker}_DRY_RUN would install ${config.version} (${planned}) over ${was}`);
        return;
      }
      track.stage = 'install';
      adb.install(id, apk, user);
      track.stage = 'verify';
      const after = adb.installed(id, spec.package);
      if (!after || after.versionCode !== planned || after.versionName !== config.version) throw new Error(`readback: ${label} reports ${after ? `${after.versionName} (${after.versionCode})` : 'no package'} after the install, expected ${config.version} (${planned})`);
      const base = adb.baseApk(id, spec.package, user);
      if (base === null) throw new Error(`readback: ${label} has no package for Android user ${user} after the install`);
      const onDevice = adb.sha256(id, base);
      if (onDevice !== sha256) throw new Error(`readback: base.apk on ${label} has sha256 ${onDevice}, the built APK has ${sha256}`);
      await checkLaunch();
      Object.assign(delivery, { verified: true, status: 'installed', reason: null });
      notes.push(`installed on ${label} over ${was}; readback ${config.version} (${planned}), base.apk sha256 matches`);
      log(`${marker}_INSTALLED ${config.version} (${planned}) over ${was}, sha256 verified`);
      };
      if (config.dryRun) return deliver();
      return withLock(`s3-${manifest.project.slug}`, async () => {
        const declared = loadDevices(env);
        const ctx = { env, devices: declared, settings: { apps: [{ ...app, repo: env.GITHUB_REPOSITORY }] }, qaPhones: () => dedicatedPhones({ devices: declared, env, home }) };
        assertNoUnknownSmoke(ctx, manifest.project.slug);
        return deliver();
      }, { env, timeoutMs: 120_000, pollMs: 250, log });
    }, { env, timeoutMs: 20 * 60_000, endsReservation: true, timeoutReason: 'delivery-pending', ...lockOptions });
  } catch (error) {
    if (entered || error?.code !== 'HUB_LOCK_TIMEOUT') throw error;
    // The wait for the device ran out (FR-30, AD-14): the build is good, so the delivery goes pending for the catch-up and the run
    // stays green. The lock wrote the one `timeout` event (reason delivery-pending). Who blocked it goes to this receipt, the
    // summary and the log, never to the public delivery reason, notes or latest.json.
    delivery.reason = busyReason(devices.android.name);
    track.receipt.contention = { lock, reason: 'delivery-pending', blocked_by: error.holds ?? holdsOf(error.owner) };
    notes.push(`the ${devices.android.name} stayed busy past the wait: pending; the build is published for Install APK${phoneTargetOf(app) ? ', Quickdrop' : ''} and the catch-up`);
    log(`${marker}_BUSY ${config.version} (${planned}) is published and the catch-up installs it: ${String(error.message).replace(/\s*Another deploy is using the device; run again when it finishes\.\s*$/, '')}`);
    const ended = releaseReservation(lock, { env, reason: 'delivery-pending' });
    if (ended.status === 'released') log(`HUB_RESERVATION_RELEASED ${lock} ${ended.key}`);
  }

  // Quickdrop: real runs only (a dry run writes nothing a phone could pick up), after the device's own checks, and only
  // for the S26 (it syncs the folder over LAN). A target lane has no Quickdrop: the APK is on Install APK and the catch-up.
  let quickdrop = { status: 'skipped', reason: 'dry run' };
  if (!config.dryRun && !phoneTargetOf(app)) {
    quickdrop = { status: 'skipped', reason: `${devices.android.name} has no Quickdrop folder` };
  } else if (!config.dryRun) {
    const link = quickdropLink ? await quickdropLink() : await s26OnLan({ deviceId: devices.android.syncthing, lanCidr: policy.mac.lan_cidr, home });
    if (!link.onLan) {
      quickdrop = { status: 'deferred', bytes, name: null, reason: link.reason };
      log(`HUB_QUICKDROP_DEFERRED ${name}: ${link.reason}; Install APK (S3) and the catch-up deliver it`);
    } else {
      const dropped = dropApk({ apk, dir: join(home, policy.delivery.quickdrop.dir), name, slug: manifest.project.slug, maxBytes: policy.delivery.quickdrop.max_mb * 1_000_000, keep: policy.delivery.quickdrop.keep, log });
      quickdrop = { status: dropped.status, bytes: dropped.bytes, name: dropped.status === 'written' ? name : null, reason: dropped.reason ?? null };
    }
  }
  track.receipt.quickdrop = quickdrop;

  for (const built of editions) {
    await writeReceipt(out, buildReceipt({
      lane: editionLane(built.edition), config, env, version: config.version, androidCode: config.androidCode,
      artifacts: [{ name: built.staged.name, sha256: built.sha256 }], signer: built.signer,
      notes: [`edition ${built.edition} (${built.package}): built and verified; never installed on a device${built.public ? '; deliver publishes it if the policy allows' : '; private (Release only)'}`],
      edition: { name: built.edition, package: built.package, device: false, public: built.public }, staged: built.staged,
      app_receipt: built.appReceipt,
    }), env);
  }
  await writeReceipt(out, buildReceipt({ lane: 'android', config, env, version: config.version, androidCode: config.androidCode, artifacts, signer, notes, delivery, staged, quickdrop, ...(releaseRecovery ? { release_recovery: { attempt: String(releaseRecovery.attempt), receipt_sha256: releaseRecovery.receiptDigest } } : {}), ...(track.receipt.contention ? { contention: track.receipt.contention } : {}), ...(track.receipt.play ? { play: track.receipt.play } : {}), ...(editions.length > 0 ? { editions: editions.map(({ edition, package: pkg, staged: copy, public: open }) => ({ edition, package: pkg, staged: copy, public: open })) } : {}) }), env);
  return { out, artifact: apk, sha256, signer, delivery, staged, quickdrop, editions };
}

// One extra edition: its hook (with HUB_EDITION and HUB_EDITION_PACKAGE), then the same checks as the device APK (one
// signer and it is the pin, the package, the planned version and code), its own copy under out/android/editions/<name>/
// and staging/android/editions/<name>/, named <slug>-<edition>-<X.Y.Z>-<code>.apk so no two editions can share a file.
async function buildEdition(config, manifest, { name, spec }, { env, home, hooks, out, stageDir, log }) {
  const where = `android.editions.${name}`;
  const fault = message => new Error(`edition ${name}: ${message}`);
  const editionHooks = { ...hooks, HUB_EDITION: name, HUB_EDITION_PACKAGE: spec.package };
  if (spec.prepare) hook(`${where}.prepare`, spec.prepare, { cwd: config.cwd, env: editionHooks });
  if (spec.export) hook(`${where}.export`, spec.export, { cwd: config.cwd, env: editionHooks });
  else await exportGodot({ project: join(config.cwd, spec.godot.path), preset: spec.godot.preset, output: join(config.cwd, spec.artifact), env: editionHooks });
  const built = join(config.cwd, spec.artifact);
  if (!exists(built)) throw fault(`the export hook did not produce ${spec.artifact}`);
  const apkFile = editionApkName(manifest.project.slug, name, config.version, config.androidCode);
  const dir = join(out, 'editions', name);
  await mkdir(dir, { recursive: true });
  const apk = join(dir, apkFile);
  await copyFile(built, apk);
  const sha256 = await sha256File(apk);
  let signer;
  try { signer = verifySigner({ apk, expected: spec.signer_sha256, env, home }).signer_sha256; } catch (error) { throw fault(error.message); }
  const identity = apkIdentity({ apk, env, home });
  if (identity.package !== spec.package) throw fault(`the APK is ${identity.package}, the manifest pins ${spec.package}`);
  if (identity.versionName !== config.version || String(identity.versionCode) !== config.androidCode) throw fault(`the APK carries ${identity.versionName} (${identity.versionCode}) but the plan says ${config.version} (${config.androidCode}); the bump did not reach the export`);
  let appReceipt = null;
  if (spec.receipt && exists(join(config.cwd, spec.receipt))) {
    await checkAppReceipt(join(config.cwd, spec.receipt), config, `${where}.receipt`);
    const savedReceipt = join(dir, basename(spec.receipt));
    await copyFile(join(config.cwd, spec.receipt), savedReceipt);
    appReceipt = { name: basename(spec.receipt), sha256: await sha256File(savedReceipt) };
  }
  const { size: bytes } = statSync(apk);
  const stage = join(stageDir, 'editions', name);
  mkdirSync(stage, { recursive: true });
  copyFileSync(apk, join(stage, apkFile));
  log(`HUB_EDITION_BUILT ${name} ${spec.package} ${config.version} (${config.androidCode}) sha256=${sha256} bytes=${bytes} signer=${signer}; staged, never installed`);
  return { edition: name, package: spec.package, apk, sha256, signer, bytes, staged: { name: apkFile, bytes, sha256 }, public: Boolean(spec.public), appReceipt };
}

export async function android(config, { env = process.env, home = homedir(), log = console.log, quickdropLink = null, policyFile, lockOptions = {}, smoke = launchSmoke } = {}) {
  const { policy } = policyBanner(log, policyFile);
  const manifest = await loadManifest(config.cwd, config.manifest);
  rearmPlayOrder({ config, manifest, policy, env, log });
  return guarded('android', join(config.out, 'android'), config, env, track => androidLane(config, manifest, { env, home, track, policy, log, quickdropLink, lockOptions, smoke }));
}

// MOBI-79 review: `gh run rerun --failed` reruns the android job but not the plan, and announce cleared the run's Play-order
// note at the end of the failed attempt. So a real Play lane notes its planned code again as it starts, and later uploads of
// the app wait for this rerun as they waited for the first attempt. Never throws: ordering is an optimization.
export function rearmPlayOrder({ config, manifest, policy, env = process.env, log = console.log }) {
  if (config.dryRun || !config.play || !config.androidCode || !manifest?.android?.bundle_artifact) return null;
  try {
    const target = playTargetOf(policy.apps[env.GITHUB_REPOSITORY ?? ''], manifest.android.package);
    if (playUploaded({ pkg: target.package, code: config.androidCode, env })) {
      log(`HUB_PLAY_ORDER_SKIPPED ${target.package} versionCode=${config.androidCode}: an earlier attempt of this run already uploaded it, so no later upload waits for it`);
      return null;
    }
    return notePlayOrder({ pkg: target.package, code: config.androidCode, env, log });
  } catch (error) {
    log(`::warning::HUB_PLAY_ORDER_NOTE_FAILED ${String(error?.message).split('\n')[0]}; this upload is not ordered`);
    return null;
  }
}

// The publication wait ends this long before GitHub kills the job: enough to retain the evidence, publish the Release (its own
// reserve is 4 minutes, lib/github-release.mjs) or, when Google has not published, to write the failure receipt. A wait or a
// Release cut short is finished by `gh run rerun --failed`, which uploads nothing again.
export const PLAY_PUBLICATION_RESERVE_MS = 7 * 60_000;
export const publicationDeadline = (env, start) => playOrderDeadline({ env, reserveMs: PLAY_PUBLICATION_RESERVE_MS, ...(start ? { start } : {}) });

// Where the retained bundle ends up: the app's private Release, or big-chungus when the policy runs no release lane.
function bundleCustody(name) {
  const hasRelease = Boolean(loadPolicy().policy.delivery?.release);
  const store = { artifact: 'play-bundle', store: 'big-chungus', retention_days: 14 };
  const file = { name, sha256_file: `${name}.sha256` };
  return { hasRelease, retained: hasRelease ? { via: 'release', ...file, fallback: store } : { via: 'big-chungus', ...store, reason: 'the policy runs no release lane for this app', ...file } };
}

// MOBI-131: an earlier attempt committed this exact bundle and Play now shows it published on every required track. Its
// receipt says so without claiming an upload or an edit of its own, and carries the intent that proves whose bytes they are.
async function keepReconciled({ config, env, log, target, prior, reconciliation }) {
  const out = join(config.out, 'android'), { name } = prior.intent.bundle;
  await copyFile(prior.file, join(out, name));
  await writeFile(join(out, `${name}.sha256`), `${prior.digest.sha256}  ${name}\n`);
  const intentBytes = await readFile(join(prior.directory, 'play-intent.json'));
  await writeFile(join(out, 'play-intent.json'), intentBytes);
  markPlayUploaded({ pkg: target.package, code: config.androidCode, env });
  clearPlayOrder({ pkg: target.package, env, log });
  await setOutputs({ play_bundle: name }, env);
  const play = { state: 'reconciled', uploaded: false, package: target.package, track: config.track, versionCode: Number(config.androidCode), tracks: reconciliation.tracks, availability: 'confirmed_published', bundle: { ...prior.intent.bundle, play_sha256: reconciliation.play_sha256 }, prior_attempt: prior.attempt, intent_sha256: digestOf(intentBytes).sha256, retained: bundleCustody(name).retained };
  await writeReceipt(out, buildReceipt({
    lane: 'android-play', config, env, version: config.version, androidCode: config.androidCode, play,
    artifacts: [{ name, sha256: prior.digest.sha256 }],
    notes: ['Required tracks reconciled from fresh Play reads; no second upload.'],
  }), env);
  log(`HUB_PLAY_RECONCILED ${target.package} versionCode=${config.androidCode} tracks=${reconciliation.tracks.map(item => item.track).join(',')}: attempt ${prior.attempt} committed it and Play shows it published; no upload`);
  return play;
}

// The Play upload and the Release run as later steps of the android job. Each writes its own receipt (lane android-play,
// android-release), so a failure there is reported at stage deliver while the android lane's receipt keeps the S26's
// real delivery (installed or pending). A failure receipt names the version too: Release-only recovery authenticates every
// receipt of the android job against the run's version, so one without it blocked the recovery it was evidence for.
export async function play(config, { env = process.env, fetchImpl, policyFile, log = console.log, order = {}, publication = {} } = {}) {
  return guarded('android-play', join(config.out, 'android'), config, env, async track => {
    track.stage = 'deliver';
    track.receipt = { version: config.version, androidCode: config.androidCode };
    if (config.dryRun) throw new Error('refusing to contact Play on a dry run');
    if (config.track === 'production') throw new Error('HUB_PLAY_PRODUCTION_UNKNOWN production permission and eligibility are unverified; no Play edit was made');
    const { policy } = policyBanner(log, policyFile);
    const manifest = await loadManifest(config.cwd, config.manifest);
    if (!config.play) throw new Error('the play command needs --play true');
    const app = policy.apps[env.GITHUB_REPOSITORY ?? ''];
    const spec = manifest.android;
    if (!spec?.bundle_artifact) throw new Error('the manifest declares no android.bundle_artifact');
    // Edits, bundle upload and track all name the store package; the policy, never the manifest, says which it is.
    const target = playTargetOf(policy.apps[env.GITHUB_REPOSITORY ?? ''], spec.package);
    const aab = join(config.out, 'android', basename(spec.bundle_artifact));
    const requiredTracks = requiredPlayTracksOf(app);
    if (config.playStatusExplicit && !deployPlayStatuses.includes(config.playStatus)) throw new Error(`HUB_PLAY_STATUS_REFUSED a deploy releases as ${deployPlayStatuses.join(' or ')}, not ${config.playStatus}; no Play edit was made`);
    if (requiredTracks && !playTracksOf(app).includes(config.track)) throw new Error('HUB_PLAY_TRACK_REFUSED track is not permitted by policy');
    // A confirmation sleep owns no edit. Each read obtains the same package lock as uploads/probes,
    // with a deadline-capped acquisition; after acquisition the reader checks the deadline again.
    const publicationOptions = {
      deadline: publicationDeadline(env), ...publication,
      withReadEdit: (fn, end) => withPlayEdit(target.package, fn, { env, log, timeoutMs: Math.max(1, Math.min(60_000, end - (publication.now ?? Date.now)())) }),
    };
    const { committed: recovered, intent: prior } = await priorPlay({ config, env, manifest, target, tracks: requiredTracks });
    if (prior) {
      if (await sha256File(aab) !== prior.digest.sha256) throw new Error('HUB_PLAY_RECOVERY_REFUSED staged bundle differs from retained intent');
      const reconciliation = await reconcileRequired({ pkg: target.package, tracks: requiredTracks, code: Number(config.androidCode), sha256: prior.digest.sha256, token: env.PLAY_TOKEN, fetchImpl, publication: publicationOptions });
      if (reconciliation) return keepReconciled({ config, env, log, target, prior, reconciliation });
      log(`HUB_PLAY_RETRY ${target.package} versionCode=${config.androidCode}: Play never took this run's bundle; uploading the retained bytes`);
    }
    if (recovered) {
      if (await sha256File(aab) !== recovered.digest.sha256) throw new Error('HUB_PLAY_RECOVERY_REFUSED staged bundle differs from retained committed bytes');
      const name = recovered.receipt.play.bundle.name;
      await copyFile(recovered.file, join(config.out, 'android', name));
      await writeFile(join(config.out, 'android', `${name}.sha256`), `${recovered.digest.sha256}  ${name}\n`);
      await writeReceipt(join(config.out, 'android'), recovered.receipt, env);
      await setOutputs({ play_bundle: name, play_recovered: 'true' }, env);
      log(`HUB_PLAY_RECOVERED ${target.package} track=${config.track} versionCode=${config.androidCode}: prior successful commit; no upload`);
      return { state: 'recovered', uploaded: false, ...recovered.receipt.play };
    }
    // The android job verified this file; it is read again here because the artifact travels between jobs and the next
    // call is the one that spends the version on Play. For an app with no store split the package and versionCode are
    // still read out of the bundle.
    if (target.split) {
      const facts = verifyPlayBundle({ aab, expect: { package: target.package, versionCode: config.androidCode, uploadSha256: target.uploadSha256 }, env, home: homedir() });
      log(`HUB_PLAY_BUNDLE_OK ${facts.package} versionCode=${facts.versionCode} upload_sha256=${facts.upload_sha256}`);
    } else {
      const facts = checkBundleIdentity({ aab, expect: { package: target.package, versionCode: config.androidCode } });
      log(`HUB_PLAY_BUNDLE_READ ${facts.package} versionCode=${facts.versionCode}: no store split is pinned, so the signer is Play's to judge; the upload is checked byte for byte`);
    }
    // Chain of custody across the artifact hop: the android lane's receipt records the staged bundle's sha256, and the
    // file this step is about to upload must be exactly those bytes. The receipt sits where the android lane wrote it —
    // this job's hub-out/android, uploaded as the android-out artifact (hub-out/receipts holds only downloaded
    // artifacts, and the plan-out download lands after this step). A real run with no staged sha256 to check against is
    // a refusal, not a silent skip.
    const staged = readReceipts(join(config.out, 'android')).android?.play;
    const stagedSha = staged?.sha256;
    if (!stagedSha) throw new Error(`HUB_PLAY_BUNDLE_REFUSED missing-stage: the android lane's receipt under ${join(config.out, 'android')} names no staged bundle sha256 for ${basename(spec.bundle_artifact)}; refusing to upload bytes nobody staged and checked`);
    const here = await sha256File(aab);
    if (here !== stagedSha) throw new Error(`HUB_PLAY_BUNDLE_REFUSED changed: the android lane staged sha256=${stagedSha} for ${basename(spec.bundle_artifact)} but this step reads sha256=${here}; the bundle changed between jobs`);
    const retainIntent = async () => {
      const name = bundleFileName(manifest.project.slug, config.version, config.androidCode);
      const bytes = await readFile(aab);
      const digest = digestOf(bytes);
      await copyFile(aab, join(config.out, 'android', name));
      await writeFile(join(config.out, 'android', `${name}.sha256`), `${digest.sha256}  ${name}\n`);
      await writeFile(join(config.out, 'android', 'play-intent.json'), JSON.stringify({ schema: 1, state: 'prepared_unknown', repo: env.GITHUB_REPOSITORY, run_id: env.GITHUB_RUN_ID, run_attempt: env.GITHUB_RUN_ATTEMPT, dispatch_sha: env.GITHUB_SHA, build_sha: config.buildSha, version: config.version, versionCode: String(config.androidCode), package: target.package, tracks: requiredTracks, bundle: { name, bytes: digest.bytes, sha256: digest.sha256 } }, null, 2) + '\n');
      retainRunEvidence({ env, kind: 'play-intent', from: join(config.out, 'android') });
      await setOutputs({ play_bundle: name }, env);
    };
    // MOBI-79: a lower code of this app that another run planned earlier goes to Play first (bounded; lib/play-order.mjs). The
    // wait holds no lock, and this run's own note is cleared however the upload ends, so a later run never waits on it.
    let uploaded;
    let ordered;
    try {
      ordered = await waitForLowerCodes({ pkg: target.package, code: config.androidCode, env, log, deadline: playOrderDeadline({ env }), ...order });
      // One open edit per publisher (withPlayEdit): a probe, readback or listing sync of this app waits for the upload.
      uploaded = await withPlayEdit(target.package, () => uploadBundle({
        pkg: target.package,
        track: config.track,
        requiredTracks,
        aab,
        token: env.PLAY_TOKEN,
        expectedCode: config.androidCode ? Number(config.androidCode) : undefined,
        expectedSha256: requiredTracks ? stagedSha : undefined,
        status: config.playStatusExplicit ? config.playStatus : undefined,
        fetchImpl,
        log,
        publication: publicationOptions,
        beforeUpload: retainIntent,
        deferConfirmation: Boolean(requiredTracks),
      }), { env, log });
      if (uploaded.state !== 'superseded') markPlayUploaded({ pkg: target.package, code: uploaded.versionCode, env });
      if (uploaded.state === 'committed_unverified') {
        clearPlayOrder({ pkg: target.package, env, log });
        uploaded = await confirmUploaded({ pkg: target.package, token: env.PLAY_TOKEN, uploaded, fetchImpl, publication: publicationOptions });
      }
    } catch (error) {
      // Committed, only not published yet: a rerun has nothing left to upload, so later uploads must not wait for it.
      if (error.play?.state === 'committed_unverified') markPlayUploaded({ pkg: target.package, code: config.androidCode, env });
      throw error;
    } finally {
      clearPlayOrder({ pkg: target.package, env, log });
    }
    // Whatever fails from here on, the failure receipt still says what Play took. A success receipt replaces this.
    if (uploaded.state !== 'superseded') {
      track.receipt.play = { state: uploaded.tracks ? 'confirmed_published' : 'committed', package: target.package, track: uploaded.track, status: uploaded.status, versionCode: uploaded.versionCode, edit: uploaded.edit, ...(uploaded.tracks ? { tracks: uploaded.tracks } : {}), availability: uploaded.tracks ? 'confirmed_published' : 'unverified', bundle: uploaded.bundle };
    }
    if (uploaded.state === 'superseded') {
      const result = { ...uploaded, order: { waited_ms: ordered.waited_ms, timed_out: ordered.timed_out, ahead: ordered.ahead.map(note => note.code) } };
      await setOutputs({ play_bundle: '' }, env);
      await writeReceipt(join(config.out, 'android'), buildReceipt({
        lane: 'android-play', config, env, version: config.version, androidCode: config.androidCode,
        play: result,
        notes: [`Play ${result.package} ${result.track}: versionCode ${result.planned_code} was not uploaded; active ${result.evidence.release_status} release ${result.superseding_code} supersedes it on this track`],
      }), env);
      return result;
    }
    // Retention of the exact uploaded bytes: the AAB is copied out under its release asset name with a sha256sum file
    // beside it; the release lane attaches both to the app's private Release, and the workflow's fallback keeps them as
    // a run artifact when there is no release lane (or the Release is not private).
    const name = bundleFileName(manifest.project.slug, config.version, uploaded.versionCode);
    const retainedPath = join(config.out, 'android', name);
    await copyFile(aab, retainedPath);
    const digest = digestOf(await readFile(retainedPath));
    if (digest.sha256 !== uploaded.bundle.sha256) throw new Error(`retained copy of ${name} has sha256=${digest.sha256}, the upload had ${uploaded.bundle.sha256}`);
    const digestFile = `${name}.sha256`;
    await writeFile(join(config.out, 'android', digestFile), `${digest.sha256}  ${name}\n`);
    const { retained, hasRelease } = bundleCustody(name);
    log(`HUB_PLAY_BUNDLE_RETAINED ${name} sha256=${digest.sha256} bytes=${digest.bytes}${hasRelease ? ' (for the private Release)' : ' (run artifact: the policy runs no release lane)'}`);
    await setOutputs({ play_bundle: name }, env);
    await writeReceipt(join(config.out, 'android'), buildReceipt({
      lane: 'android-play', config, env, version: config.version, androidCode: config.androidCode,
      play: { package: target.package, track: uploaded.track, status: uploaded.status, ...(uploaded.tracks ? { tracks: uploaded.tracks, availability: 'confirmed_published' } : { availability: 'unverified' }), versionCode: uploaded.versionCode, edit: uploaded.edit, order: { waited_ms: ordered.waited_ms, timed_out: ordered.timed_out, ahead: ordered.ahead.map(note => note.code) }, bundle: { name, bytes: digest.bytes, sha256: digest.sha256, sha1: uploaded.bundle.sha1, play_sha256: uploaded.bundle.play_sha256, play_sha1: uploaded.bundle.play_sha1 }, retained },
      artifacts: [{ name, sha256: digest.sha256 }],
      notes: [`Play ${target.package} ${config.track}: uploaded versionCode ${uploaded.versionCode} as ${uploaded.status}${uploaded.status === 'draft' ? ' (a draft: no tester can install it)' : ''}; the exact AAB (${digest.bytes} bytes) is retained as ${name} (sha256 matched Play's at upload)`],
    }), env);
    return uploaded;
  });
}

// Whether GitHub says the repository is private; anything else (public, internal, an error) is not.
export function repoIsPrivate(repo, env) {
  const answer = spawnSync('gh', ['api', `repos/${repo}`, '--jq', '.private'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return answer.status === 0 && String(answer.stdout).trim() === 'true';
}

// MOBI-17: the device APK rides the Release when the Release is private, or when the policy publishes it anyway.
export const deviceRidesRelease = ({ privateRepo, access }) => privateRepo === true || access?.devicePublic === true;

export function releaseArguments({ tag, repo, sha, title, notes, assets, verifyTag = false }) {
  return ['release', 'create', tag, ...assets, '--repo', repo, '--target', sha, '--title', title, '--notes', notes, ...(verifyTag ? ['--verify-tag'] : [])];
}

// fetchImpl reaches the build directory (the saved release notes), like plan, deliver and announce: the one read here
// that a test must be able to answer, since an un-injected read gets whatever the live bucket says (403 for a private
// object since MOBI-17, ECONNREFUSED on a host with no MinIO).
export function release(config, { env = process.env, home = homedir(), fetchImpl = fetch, s3Factory = null } = {}) {
  return guarded('android-release', join(config.out, 'android'), config, env, async track => {
    track.stage = 'deliver';
    track.receipt = { version: config.version, androidCode: config.androidCode };
    const done = await releaseLane(config, { env, home, fetchImpl, s3Factory });
    const playBundle = done.play_bundle ? { ...done.play_bundle, tag: done.tag } : undefined;
    await writeReceipt(join(config.out, 'android'), buildReceipt({ lane: 'android-release', config, env, version: config.version, androidCode: config.androidCode, notes: [`${done.updated ? 'updated' : 'published'} the private Release ${done.tag}${playBundle ? `; the exact uploaded Play bundle ${playBundle.name} rides it` : ''}`], ...(playBundle ? { play_bundle: playBundle } : {}) }), env);
    return done;
  });
}

async function releaseLane(config, { env, home, fetchImpl, s3Factory }) {
  if (config.dryRun) throw new Error('refusing to publish a release on a dry run');
  const manifest = await loadManifest(config.cwd, config.manifest);
  if (!semver.test(config.version)) throw new Error('release needs the plan version');
  if (!env.GH_TOKEN) throw new Error('GH_TOKEN is empty; the caller must grant contents: write');
  const spec = manifest.android ?? (() => { throw new Error('the manifest has no android section'); })();
  const out = join(config.out, 'android');
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error('GITHUB_REPOSITORY is not set');
  // A Release is as public as its repository: the repository must say it is private (an unreadable answer counts as
  // public). MOBI-17: the device APK and its receipts ride a public repository's Release only when the policy publishes
  // the device edition (lib/access.mjs), so a public repo never hands out what the bucket keeps private.
  const privateRepo = repoIsPrivate(repo, env);
  const deviceOpen = deviceRidesRelease({ privateRepo, access: accessFor(loadPolicy().policy, manifest.project.slug) });
  let assets = deviceOpen ? [basename(spec.artifact), ...(spec.receipt ? [basename(spec.receipt)] : []), 'hub-receipt-android.json'].map(name => join(out, name)) : [];
  if (!deviceOpen) console.log(`HUB_RELEASE_DEVICE_HELD ${repo} is not a private repository and the policy keeps the device edition private, so its APK and receipts stay off the Release`);
  // GRUV-184 (level up: every hub app): the exact AAB the play step uploaded rides the Release only when the Release
  // is private — a public repository must not publish a store-signed bundle. The play receipt carries the name and the
  // sha256; both are re-read from disk so a stale or tampered copy fails here, not silently.
  const playReceiptFile = join(out, 'hub-receipt-android-play.json');
  const playReceipt = JSON.parse(await readFile(playReceiptFile, 'utf8').catch(() => 'null'));
  const releasePolicy = loadPolicy().policy;
  const priorRelease = !playReceipt && env.GH_TOKEN ? await recoverRelease({ config: { ...config, releaseTag: tagOf(releasePolicy.apps[repo], config.version) }, env, manifest, policy: releasePolicy, staging: recoveryStaging(config, manifest, env, home, releasePolicy.apps[repo]) }) : null;
  if (priorRelease && !deviceOpen) throw new Error('HUB_RELEASE_RECOVERY_REFUSED device artifact is not permitted on Release');
  let playBundle = null;
  let playBundleHeld = false;
  let playBundleNote = '';
  if (playReceipt?.outcome === 'success' && playReceipt?.play?.bundle?.name && playReceipt?.play?.retained?.via === 'release') {
    const { name, sha256: expectedSha, bytes } = playReceipt.play.bundle;
    const digestFile = `${name}.sha256`;
    const file = join(out, name);
    const fileDigestFile = join(out, digestFile);
    if (!exists(file) || !exists(fileDigestFile)) throw new Error(`the play receipt names the retained bundle ${name}, but ${file} or its .sha256 is missing from ${out}`);
    const digest = digestOf(await readFile(file));
    const recorded = (await readFile(fileDigestFile, 'utf8')).trim();
    if (digest.sha256 !== expectedSha) throw new Error(`the retained Play bundle ${name} has sha256=${digest.sha256}, the play receipt says ${expectedSha}`);
    if (recorded !== `${expectedSha}  ${name}`) throw new Error(`${digestFile} reads "${recorded}", expected "${expectedSha}  ${name}"`);
    if (privateRepo) {
      assets.push(file, fileDigestFile);
      playBundle = { name, sha256: digest.sha256, bytes, retained: 'release' };
      playBundleNote = `\nPlay bundle: ${name} sha256 ${digest.sha256} (${bytes} bytes; Play's sha256 matched ${playReceipt.play.state === 'reconciled' ? 'on readback' : 'at upload'}).`;
      console.log(`HUB_RELEASE_PLAY_BUNDLE ${name} sha256=${digest.sha256} bytes=${bytes}: the exact uploaded AAB rides the private Release ${repo}`);
    } else {
      playBundleHeld = true;
      playBundleNote = `\nPlay bundle ${name} (sha256 ${digest.sha256}, ${bytes} bytes; Play's sha256 matched at upload) stays off this public Release; it is kept on big-chungus as play-bundle (14 days).`;
      console.log(`HUB_RELEASE_PLAY_BUNDLE_HELD ${repo} is not a private repository, so the retained Play bundle ${name} stays off the Release; big-chungus keeps it as play-bundle (14 days)`);
      // The play receipt said retained.via 'release' from the policy alone (the policy runs a release lane for every
      // app); this repository is public and the Release holds the bundle off, so rewrite the receipt to record the
      // artifact fallback truthfully before the android-out upload carries it.
      playReceipt.play.retained = { via: 'big-chungus', artifact: 'play-bundle', store: 'big-chungus', retention_days: 14, reason: `${repo} is not a private repository, so the Release holds the bundle off`, name, sha256_file: digestFile };
      await writeFile(playReceiptFile, JSON.stringify(playReceipt, null, 2) + '\n');
    }
  }
  // Every extra edition rides the Release too (its APK and its hub receipt), under names no other asset has, but a
  // private edition only when the Release is private. On a public repository only the editions the manifest and the
  // policy both made public ride along.
  const declared = editionsOf(manifest);
  for (const { name, spec: edition } of declared) {
    if (!privateRepo && !isPublicEdition(edition, editionPinOf(loadPolicy().policy.apps[repo], name))) {
      console.log(`HUB_RELEASE_EDITION_HELD ${name}: ${repo} is not a private repository, so the private ${name} edition stays off its Release`);
      continue;
    }
    assets.push(join(out, 'editions', name, editionApkName(manifest.project.slug, name, config.version, config.androidCode)), join(out, `hub-receipt-${editionLane(name)}.json`));
  }
  if (playReceipt?.outcome === 'success' && String(playReceipt.run_attempt ?? '') !== String(env.GITHUB_RUN_ATTEMPT ?? '') && playReceipt.play?.bundle) {
    const target = playTargetOf(loadPolicy().policy.apps[repo], spec.package);
    const track = playReceipt.play.track;
    const recovery = await recoverPlay({ config: { ...config, play: true, track }, env, manifest, target });
    if (!recovery || recovery.digest.sha256 !== playReceipt.play.bundle.sha256) throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing or unrelated retained Play evidence');
    const bundleNames = new Set([playReceipt.play.bundle.name, `${playReceipt.play.bundle.name}.sha256`]);
    const deviceAssets = assets.filter(asset => !bundleNames.has(basename(asset)));
    const retained = await retainedReleaseAssets(recovery, config, env, deviceAssets, spec.receipt ? basename(spec.receipt) : null);
    assets = [...retained, ...assets.filter(asset => bundleNames.has(basename(asset)))];
  }
  if (priorRelease) {
    let current;
    try { current = JSON.parse(await readFile(join(out, 'hub-receipt-android.json'), 'utf8')); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing current Android outcome'); }
    if (current.outcome !== 'success' || String(current.run_id) !== String(env.GITHUB_RUN_ID) || String(current.run_attempt) !== String(env.GITHUB_RUN_ATTEMPT) || current.repo !== repo || current.sha !== config.buildSha || current.version !== config.version || String(current.android_code) !== String(config.androidCode)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED current Android outcome is not successful for this attempt');
    const currentApk = join(out, basename(spec.artifact));
    const priorApk = join(priorRelease.directory, basename(spec.artifact));
    if (await sha256File(currentApk) !== await sha256File(priorApk)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED staged APK differs from the published original');
    assets = await retainedReleaseAssets(priorRelease, config, env, assets, spec.receipt ? basename(spec.receipt) : null);
  }
  const names = assets.map(asset => basename(asset));
  const clash = names.find((name, index) => names.indexOf(name) !== index);
  if (clash) throw new Error(`two Release assets are both named ${clash}; rename the app's artifact or receipt`);
  for (const asset of assets) if (!exists(asset)) throw new Error(`release asset missing: ${asset}`);
  const tag = tagOf(loadPolicy().policy.apps[repo], config.version);
  // The commit the APK was built from: the bump commit, never the commit before it.
  const sha = config.buildSha || env.GITHUB_SHA || 'HEAD';
  const releaseApk = assets.find(asset => basename(asset) === basename(spec.artifact));
  const digest = await sha256File(releaseApk ?? join(out, basename(spec.artifact)));
  const buildLine = deviceOpen ? `\n\nBuild: ${basename(spec.artifact)} sha256 ${digest}.` : '\n\nThe Android artifact is not attached to this public Release.';
  const planReceipt = readPlanReceipt(config, env);
  const policy = loadPolicy().policy;
  let canonical;
  // The Release can precede device delivery. Freeze the very same versioned snapshot
  // under the shared app lock before gh publishes its body, so a rerun cannot change
  // words or the previous range while delivery is pending.
  await withLock(`s3-${manifest.project.slug}`, async () => {
    const latestText = await readObject(policy, latestKey(manifest.project.slug), { env, fetchImpl });
    if (latestText) assertNotesRevision(parseLatest(latestText, { slug: manifest.project.slug }), config.version, sha);
    const key = notesKey(manifest.project.slug, config.version);
    const saved = await readObject(policy, key, { env, fetchImpl });
    canonical = plannedNotes(planReceipt, saved, { current: config.version, commit: sha });
    if (!saved) {
      const s3 = s3Factory ? await s3Factory() : await jobWriter(policy, env);
      s3.putText(`${JSON.stringify(canonical, null, 2)}\n`, key);
    }
  }, { env, timeoutMs: 30 * 60_000 });
  // MOBI-17: the Release text is read by anyone who can see the repo's Releases; a private page's URL would only answer 403.
  const pageLine = accessFor(policy, manifest.project.slug).pageOpen ? `\nBuild page: https://s3.delo.sh/builds/${manifest.project.slug}/index.html` : '';
  const notes = `${canonical ? `${notesText(canonical)}${buildLine}` : `No author-written release notes were supplied for this build.\nCommit ${sha}; run ${env.GITHUB_RUN_ID ?? 'local'}.`}${playBundleNote}${pageLine}`;
  if (priorRelease && priorRelease.state.body !== notes) throw new Error('HUB_RELEASE_RECOVERY_REFUSED original Release notes differ from planned notes');
  const { updated } = await reconcileRelease({ tag, repo, sha, title: `Android ${config.version}`, notes, assets, env, cwd: config.cwd });
  console.log(`${updated ? 'HUB_RELEASE_UPDATED' : 'HUB_RELEASED'} ${tag} ${repo}: remote assets verified`);
  await setOutputs({ play_bundle_release: playBundle ? 'true' : '' }, env);
  return { tag, repo, assets, updated, play_bundle: playBundle, play_bundle_held: playBundleHeld };
}
