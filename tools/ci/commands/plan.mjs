// preflight-ios (Mac, no checkout) and plan (Linux, the bump). v1.1: an absent device is pending, not a stop. The Mac
// preflight still fails on signing, profile or disk; an unreachable iPad is ipad_version=unreachable. The plan waits
// for the S26 (android_wait_s), then goes ahead without it; it refuses a planned Android code at or below the phone's
// or the newest published one (latest.json), and an iPad that already runs something newer, before any bump.
// v1.1.3: inside a job it hashes the caller again (it spends the version), refuses a manifest that changed on main
// since the dispatched commit (the bump lands on main's newest tip, which the gate never saw), and probes the Mac once
// more right before the iPad lane: a Mac that went away after the gate turns the lane into skip-lost instead of a job
// that waits 24 hours for its runner.
// v1.3 (TOWE-76): for a store app that declares ios.store.preflight, preflight-ios checks the dispatched commit out and
// runs that hook on the Mac, so a stale store toolchain (an Xcode pin the Mac no longer has) fails before the bump.
// TestFlight is the gate's derived decision; an iOS lane the gate skipped no longer turns into a red plan.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { bbEmit, bloodbankTree, correlationFor, deploymentEvent, scopeOf } from '../lib/announce.mjs';
import { testflightDelivery } from '../lib/completion.mjs';
import { devProfile, identities, installedProfiles, signingProbe } from '../lib/apple.mjs';
import { hookEnvironment, withoutCredentials } from '../lib/config.mjs';
import { createDevicectl, createIpad } from '../lib/devicectl.mjs';
import { loadDevices } from '../lib/devices.mjs';
import { attempt, hook, hookOutput, run, runBounded } from '../lib/exec.mjs';
import { bumpTransaction, createGit } from '../lib/git.mjs';
import { compareBuild, compareSemver, inflightKey, latestKey, parseLatest } from '../lib/latest.mjs';
import { liveLease, releaseReservation, reserve, runKey, withLock } from '../lib/lock.mjs';
import { loadManifest } from '../lib/manifest.mjs';
import { authoredNotes } from '../lib/release-notes.mjs';
import { buildReceipt, setOutputs, writeReceipt } from '../lib/receipt.mjs';
import { jobWriter, readObject } from '../lib/s3.mjs';
import { parseVersionInfo } from '../lib/version.mjs';
import { checkCaller, refusal } from '../lib/caller.mjs';
import { findInstalled } from '../lib/android-installed.mjs';
import { androidLockOf, devicesForApp, targetAdb, targetLabel, targetMarker } from '../lib/android-target.mjs';
import { defaultGroups, groupsLabel, iosVersionOf, playTargetOf, requiredPlayTracksOf, tagOnlyOf, tagPrefixOf, testflightPolicyOf } from '../lib/policy.mjs';
import { probeAccess, withPlayEdit } from '../lib/play.mjs';
import { notePlayOrder } from '../lib/play-order.mjs';
import { checkDisk, checkSecrets, firstLine, guarded, isoNow, peekS26, policyBanner, reachIpad, readMacLink, refuse, releaseFor, releaseMacIos, reserveFor, runOf, short, testflightHookEnv } from './common.mjs';
import { callerReader, checkPins } from './gate.mjs';

// ---------------------------------------------------------------------------------------------------- preflight-ios

export async function preflightIos(config, { env = process.env, home = homedir(), log = console.log, sleep, now, reserver = reserve } = {}) {
  const { policy } = policyBanner(log);
  const dir = join(config.out, 'preflight');
  if (!config.bundle) throw new Error('preflight-ios needs the bundle id from the gate (HUB_BUNDLE); it has no checkout');
  const emit = async receipt => setOutputs({ receipt: Buffer.from(JSON.stringify(receipt)).toString('base64') }, env);
  const track = { stage: 'preflight' };
  try {
    const devices = loadDevices(env);
    const notes = [];
    // The iPad lane is in scope (the gate skipped this job otherwise): reserve the run's place on the Mac's `mac-ios` (FR-9, AD-7),
    // on the Mac's own disk, before the checks that can take a while. Never fatal.
    reserveFor('mac-ios', { reserver, env, log });
    const free = checkDisk(home, devices, { log });
    notes.push(`${free.toFixed(1)} GiB free`);
    log(run('xcodebuild', ['-version'], { env }).trim());
    const signer = devices.apple.dev_signer_sha1;
    const valid = identities({ env });
    if (!valid.has(signer)) throw new Error(`the development identity ${signer.slice(0, 8)} is not a valid codesigning identity in this Mac's keychain`);
    signingProbe({ signer, env, timeoutMs: Number(env.HUB_SIGNING_TIMEOUT_MS) || 60_000 });
    notes.push(`signing probe passed with ${signer.slice(0, 8)} (the runner can use the private key)`);
    const profile = devProfile(installedProfiles({ env, home }), { team: devices.apple.team, udid: devices.ios.udid, signer, bundle: config.bundle, minDays: devices.apple.profile_min_days });
    notes.push(`profile "${profile.name}" covers the iPad until ${profile.expires_at.slice(0, 10)}`);
    if (config.testflight) {
      if (!config.iosStore) throw new Error(`--testflight is for an app with ios.store; ${config.slug || config.bundle} has none`);
      if (config.iosStore.signer_sha1 && !valid.has(config.iosStore.signer_sha1)) throw new Error(`the App Store identity ${config.iosStore.signer_sha1.slice(0, 8)} is not in this Mac's keychain`);
      if (config.iosStore.signer_sha1) {
        signingProbe({ signer: config.iosStore.signer_sha1, env, timeoutMs: Number(env.HUB_SIGNING_TIMEOUT_MS) || 60_000 });
        notes.push(`signing probe passed with the App Store identity ${config.iosStore.signer_sha1.slice(0, 8)}`);
      }
      checkSecrets(config.iosStore.secrets ?? [], { config, env, notes });
      if (config.storePreflight) {
        await storePreflight(config, { env, devices, notes, log, extra: testflightHookEnv(policy, env) });
      }
    } else if (config.storePreflight) {
      throw new Error('store_preflight without testflight: the gate sets both, so these inputs did not come from the gate');
    }
    const ipad = createIpad({ devicectl: createDevicectl({ env }), udid: devices.ios.udid, model: devices.ios.model });
    const waitMs = Number(env.HUB_IPAD_WAIT_MS) || policy.devices.ipad_wait_s * 1000;
    const reach = await reachIpad(ipad, { waitMs, ...(sleep ? { sleep } : {}), ...(now ? { now } : {}) });
    let installed = null;
    let state = 'unreachable';
    if (reach.reachable) {
      try {
        installed = ipad.installed(config.bundle);
        state = installed ? 'installed' : 'absent';
      } catch (error) {
        reach.reason = `devicectl could not read its apps (${firstLine(error.message).slice(0, 160)})`;
      }
    }
    if (state === 'unreachable') {
      log(`HUB_IPAD_PENDING ${reach.detail ?? reach.reason}; the run goes on and the iPad delivery will be pending`);
      notes.push(`iPad ${devices.ios.model}: unreachable (${reach.detail ?? reach.reason}); pending`);
    } else {
      notes.push(`iPad ${devices.ios.model} (iOS ${reach.found.os ?? '?'}, ${reach.found.transport ?? '?'}): ${installed ? `${config.bundle} ${installed.version} (${installed.build})` : `${config.bundle} not installed`}`);
    }
    const version = state === 'installed' ? installed.version || 'absent' : state;
    const build = state === 'installed' ? installed.build || 'absent' : state;
    const receipt = buildReceipt({ lane: 'preflight-ios', config, env, notes, ipad: { state, version: installed?.version ?? null, build: installed?.build ?? null, reason: state === 'unreachable' ? reach.reason : null }, profile: { name: profile.name, expires_at: profile.expires_at } });
    await setOutputs({ ipad_version: version, ipad_build: build }, env);
    await emit(receipt);
    await writeReceipt(dir, receipt, env);
    log(`HUB_PREFLIGHT_IOS ok iPad=${state === 'installed' ? `${installed.version}(${installed.build})` : state} profile=${profile.expires_at.slice(0, 10)}`);
    return { state, installed, profile, notes };
  } catch (error) {
    const receipt = buildReceipt({ lane: 'preflight-ios', config, env, outcome: 'failure', stage: track.stage, reason: firstLine(error.message).replace(/^::error::/, '').slice(0, 500) });
    try { await emit(receipt); await writeReceipt(dir, receipt, env); } catch { /* the preflight's own error is the one to report */ }
    throw error;
  }
}

// The app's own store preflight (ios.store.preflight), on the Mac, from the dispatched commit: the store toolchain the
// upload hook will need (its Xcode pin, its signing) is proven before plan spends a version. The job checks the tree out
// only for this; the checkout must be the commit the gate checked.
export async function storePreflight(config, { env, devices, notes, log = console.log, extra = {} }) {
  if (env.GITHUB_ACTIONS === 'true' && /^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? '')) {
    const head = attempt('git', ['rev-parse', 'HEAD'], { cwd: config.cwd, env: withoutCredentials(env), timeout: 15_000 });
    const at = head.ok ? head.stdout.trim() : '';
    if (at !== env.GITHUB_SHA) throw new Error(`the store preflight needs the dispatched commit ${short(env.GITHUB_SHA)} checked out; this Mac's workspace is at ${short(at) || 'no commit'}`);
  }
  const manifest = await loadManifest(config.cwd, config.manifest);
  const command = manifest.ios?.store?.preflight;
  if (!command) throw new Error(`the gate said ${config.manifest} has ios.store.preflight, and the checkout's copy has none`);
  hook('ios.store.preflight', command, { cwd: config.cwd, env: hookEnvironment(config, env, { HUB_TEAM: devices.apple.team, ...extra }) });
  notes.push('ios.store.preflight passed: the store toolchain is ready before any version is spent');
  log('HUB_STORE_PREFLIGHT ok (the app\'s ios.store.preflight hook, before the bump)');
}

// ---------------------------------------------------------------------------------------------------- plan

// A representative completed event for this app, held to the schema before any version is spent: one device
// installed, one pending, with the links the notification renders, and TestFlight assigned for a store app.
export function sampleEvent({ manifest, devices, version, androidCode, commit, env, groups = defaultGroups }) {
  const declared = { android: Boolean(manifest.android), ios: Boolean(manifest.ios) };
  const needs = { gate: { result: 'success' }, plan: { result: 'success' }, android: { result: 'success' }, ios: { result: 'success' }, 'ios-export': { result: 'success' }, deliver: { result: 'success' } };
  const receipts = {
    android: { delivery: { platform: 'android', target: devices.android.model ?? devices.android.name, version, build: String(androidCode ?? 1), sha256: '0'.repeat(64), verified: false, status: 'pending', reason: 'not on the target adb server' } },
    ios: { delivery: { platform: 'ios', target: devices.ios.model, version, build: '1', sha256: '0'.repeat(64), verified: true, status: 'installed' } },
  };
  const base = 'https://s3.delo.sh/builds';
  const slug = manifest.project.slug;
  const published = { apk: `${base}/${slug}/${version}/${slug}-${version}-${androidCode ?? 1}.apk`, ota: `itms-services://?action=download-manifest&url=${base}/${slug}/ios/manifest.plist`, page: `${base}/${slug}/index.html` };
  const extraDeliveries = manifest.ios?.store ? [testflightDelivery({ status: 'assigned', reason: `uploaded and assigned to ${groupsLabel(groups)}` }, { version, build: '1', groups })] : [];
  return deploymentEvent({ project: manifest.project, declared, devices, needs, receipts, version, androidCode, commit, published, env: { ...env, GITHUB_RUN_ID: env.GITHUB_RUN_ID || '1' }, extraDeliveries });
}

// bb-emit validates against the live bloodbank checkout, so the contract it enforces must be committed there, and
// the event this deploy will send must pass it. A run stops here, dry or real, before any version is spent (MOBI-105).
async function eventPreflight({ config, manifest, devices, version, androidCode, commit, env, home, notes, groups }) {
  const tree = bloodbankTree({ env, home });
  const problems = [];
  if (tree.commit && tree.dirty && tree.dirty.length > 0) problems.push(`the Bloodbank contract files bb-emit validates against are uncommitted in ${basename(tree.root)} (${tree.dirty.slice(0, 4).join(', ')}); commit the schema edit so the contract is reproducible`);
  const sample = sampleEvent({ manifest, devices, version, androidCode, commit, env, groups });
  try {
    bbEmit({ type: sample.type, data: sample.data, correlation: correlationFor(env), check: true, env, home });
    notes.push(`event contract: ${sample.type} with statuses and links passes bb-emit --check${tree.commit ? ` (bloodbank ${short(tree.commit)})` : ''}`);
  } catch (error) {
    console.log(error.message);
    problems.push(`the ${sample.type} event this deploy sends fails its contract (${firstLine(error.message)})`);
  }
  // Dry runs too (MOBI-105): a dry run that warns here goes green for a deploy whose real plan refuses before the bump. A
  // refusal (not a plain failure), so the run gives up the Android and Mac places it holds (MOBI-76) instead of keeping them.
  if (problems.length > 0) throw refuse('event-contract', `${problems.join('; ')}. Nothing was bumped.`);
  return tree;
}

// Away is the code findPhone attaches, never its wording: the message names the reason (absent, unauthorized, offline).
const notOnAdb = error => error?.code === 'HUB_PHONE_AWAY';

export async function plan(config, { env = process.env, home = homedir(), fetchImpl = fetch, playFetch = fetch, s3Factory = null, log = console.log, macLinkNow = null, releaser = releaseReservation, adbRunner = runBounded, macRunner = runBounded, policyFile } = {}) {
  const { policy } = policyBanner(log, policyFile);
  const manifest = await loadManifest(config.cwd, config.manifest);
  // The manifest as dispatched (github.sha): the bump must land on a main whose manifest the gate checked.
  const dispatchedManifest = readFileSync(join(config.cwd, config.manifest), 'utf8');
  // MOBI-76: a plan that refuses before the bump spent nothing and gets the same answer on a rerun, so it gives up the run's
  // place on the Android target (the gate reserved it) instead of holding it through its grace while other runs wait. A
  // failure that is not a refusal keeps the place for `gh run rerun --failed`; a rerun after a release waits as a newcomer.
  let held = null;
  let macHost = null;
  let spent = false;
  try {
    return await planGuarded();
  } catch (error) {
    if (error?.refused && !spent && held) {
      log(`HUB_PLAN_REFUSED_RELEASE ${held}: refused (${error.refused}) before anything was spent; the run gives up its place`);
      releaseFor(held, { releaser, env, log, reason: 'refused' });
      // A run that can have an iPad lane may hold mac-ios (from this attempt's preflight-ios or an earlier one): release it from here
      // too, over ssh, so a refused run holds no place even when its receipt never reaches announce or only announce is rerun.
      const key = runKey(env);
      if (macHost && key) releaseMacIos({ host: macHost, key, env, runner: macRunner, log });
    }
    throw error;
  }

  function planGuarded() { return guarded('plan', join(config.out, 'plan'), config, env, async track => {
    const app = policy.apps[env.GITHUB_REPOSITORY ?? ''] ?? null;
    const lock = androidLockOf(app);
    held = lock;
    const declaredDevices = loadDevices(env);
    // Any attempt may have reserved mac-ios, even when this attempt skips the lane. Resolve its host before target routing can refuse.
    macHost = manifest.ios && config.platform !== 'android' ? declaredDevices.mac?.host ?? null : null;
    const devices = devicesForApp(declaredDevices, app);
    const label = targetLabel(devices);
    const marker = targetMarker(devices);
    if (env.GITHUB_ACTIONS === 'true') {
      // The plan spends the version, so it holds the run to the template caller again (a deploy.yml that skipped the
      // gate, or one that is not the template, stops here).
      checkCaller({ policy, env, read: callerReader(config, env) });
      if (!app) throw refusal('repo', `${env.GITHUB_REPOSITORY || 'this repository'} is not listed in the hub policy`);
    }
    if (app) {
      if (manifest.project.slug !== app.slug) throw refusal('slug', `the manifest's project.slug is ${manifest.project.slug}; the policy lists this repository as ${app.slug}`);
      checkPins({ app, manifest });
    }
    if (!policy.bump.levels.includes(config.bump)) throw refusal('bump', `${config.bump} is not one of ${policy.bump.levels.join(', ')}`);
    const declared = scopeOf({ platform: config.platform, manifest });
    // The iPad lane runs only when the gate said so (the Mac online and within its data budget).
    const iosLane = config.iosLane || 'run';
    const scope = { android: declared.android, ios: declared.ios && iosLane === 'run' };
    // A run that skips the Android lane has no later job that takes the target: whatever place it holds on its lock ends here
    // (Story 2.6, AD-7). A no-op when the gate reserved nothing.
    if (!scope.android) releaseFor(lock, { releaser, env, log, reason: 'skipped' });
    if (config.platform === 'android' && !manifest.android) throw refuse('platform', 'platform android but the manifest has no android section');
    if (config.platform === 'ios' && !manifest.ios) throw refuse('platform', 'platform ios but the manifest has no ios section');
    if (config.testflight && !manifest.ios?.store) throw refuse('testflight', `TestFlight is for an app with ios.store; ${manifest.project.slug} has no App Store Connect app in its manifest`);
    // The gate decides TestFlight from the caller opt-in (or an explicit completion policy). When iOS skips,
    // its gate output is false under the current policy, so no TestFlight work is attempted in plan.
    if (config.testflight && !scope.ios) log(`HUB_TESTFLIGHT_SKIPPED the iOS lane does not run (ios_lane=${iosLane}); TestFlight cannot run on this lane`);
    if (config.play) {
      // No account-level and production-track-specific evidence source has been established.
      if (config.track === 'production') throw refuse('play-eligibility', 'HUB_PLAY_PRODUCTION_UNKNOWN production permission and eligibility are unverified; no Play edit or version was spent');
      if (requiredPlayTracksOf(app) && config.playStatusExplicit && config.playStatus !== 'completed') throw refuse('play-status', 'required Play tracks require completed status; nothing was spent');
      if (!scope.android) throw refuse('play', '--play needs the Android lane (platform both or android)');
      if (!manifest.android.bundle) throw refuse('play', `--play needs an android.bundle hook and ${manifest.android.package} declares none; Play stays blocked on the Play launch spec`);
      // A dry run needs them too: it mints the Play token for the access probe below (read-only; it never writes to Play).
      if (!env.HUB_WIF_PROVIDER || !env.HUB_PLAY_SA) throw refuse('play', 'a Play run, dry or real, needs wif_provider and play_sa (the caller passes vars.GCP_WIF_PROVIDER and vars.PLAY_SA_EMAIL)');
    }
    // MOBI-70(b): a --play run proves Play access before anything else waits or is spent: the publisher opens an edit on
    // the Play app, reads its highest versionCode and deletes the edit (never committed). A 403 (publisher not invited in
    // Play Console) or a 404 (no such app) refuses here, dry run or real, with the exact fix. Inside Actions the token
    // comes from the plan job's keyless auth step and is required; a local plan without one says it skipped the probe.
    let playAccess = null;
    if (config.play) {
      const target = playTargetOf(app, manifest.android.package);
      if (env.GITHUB_ACTIONS === 'true' || env.PLAY_TOKEN) {
        playAccess = { package: target.package, ...await withPlayEdit(target.package, () => probeAccess({ pkg: target.package, requiredTracks: requiredPlayTracksOf(app), token: env.PLAY_TOKEN ?? '', account: env.HUB_PLAY_SA ?? '', fetchImpl: playFetch, log }), { env, log, timeoutMs: 10 * 60_000 }) };
      } else if (!config.dryRun) {
        // MOBI-70(b) review: a real plan spends a version, so it never goes ahead without the proof, wherever it runs.
        throw refuse('play-access', `HUB_PLAY_ACCESS_REFUSED ${target.package}: a real --play plan needs PLAY_TOKEN for the access probe, and this local plan has none. Deploy through the hub workflow (mise run deploy). Nothing was bumped`);
      } else {
        // Not a dry/real mismatch (MOBI-105 audit): every hub dry run is a workflow run, where the probe is required in both
        // modes. Only a local fixture plan lands here, and no real deploy is ever dispatched on its strength.
        log(`HUB_PLAY_ACCESS_SKIPPED ${target.package}: a local dry plan has no PLAY_TOKEN; the probe runs in the plan job of every --play deploy, and a real plan without it refuses`);
      }
    }
    const onMain = env.GITHUB_REF === 'refs/heads/main';
    if (!config.dryRun && !onMain) throw refuse('ref', `a real deploy bumps main, so it must be dispatched on main (this run is on ${env.GITHUB_REF ?? 'no ref'})`);
    if (scope.ios && !config.ipadVersion) throw refuse('ipad', 'the iPad state is unknown: preflight-ios must run before plan when the iOS lane runs');
    await setOutputs({
      schema: 2,
      project_slug: manifest.project.slug,
      run_android: scope.android,
      run_ios: scope.ios,
      run_ios_export: scope.ios && Boolean(manifest.ios.export),
      play_lane: scope.android && config.play,
      release_lane: scope.android && policy.delivery.release,
    }, env);

    const notes = [];
    const hooks = hookEnvironment(config, env, { HUB_TEAM: devices.apple.team, ...testflightHookEnv(policy, env) });
    const readVersion = () => parseVersionInfo(hookOutput('version.read', manifest.version.read, { cwd: config.cwd, env: hooks }), { needAndroid: scope.android });

    // The newest published builds: the planned Android code must be above them too.
    track.stage = 'preflight';
    const latestText = await readObject(policy, latestKey(manifest.project.slug), { fetchImpl, env });
    const latest = latestText === null ? null : parseLatest(latestText, { slug: manifest.project.slug });

    // The Android target, waited for; away is pending, not a stop. A wrong device still stops the run. Under a live Lease on the
    // target's lock the plan never waits and never touches the server: it Peeks (Story 3.1, AD-13). A Job Hold of another deploy
    // is still waited for in the Queue, and a Lease that takes the lock meanwhile ends that wait (yieldToLease).
    let phone = null;
    let s26 = 'n/a';
    if (scope.android) {
      const name = devices.android.resource ? devices.android.name : `S26 ${devices.android.model}`;
      const peek = lease => {
        const result = peekS26({ lease, manifest, devices, env, home, log, adbRunner, marker: `${marker}_PEEK` });
        s26 = result.state === 'read' ? 'present' : 'unknown';
        phone = result.state === 'read' ? result.installed : null;
        notes.push(result.state === 'read'
          ? `${name}: peeked under lease ${lease.lease_id ?? '-'} of ${lease.holder ?? 'someone'} (adb port ${result.adb_port}); ${phone ? `${manifest.android.package} ${phone.versionName ?? '-'} (${phone.versionCode}) installed` : `${manifest.android.package} not installed`}`
          : `${name}: held by lease ${lease.lease_id ?? '-'} of ${lease.holder ?? 'someone'}; its version is unknown (${result.reason}), so the downgrade guard falls to install time`);
      };
      const leased = liveLease(lock, { env });
      if (leased) {
        peek(leased);
      } else {
        try {
          phone = await withLock(lock, async () => {
            const adb = targetAdb({ env, home, devices });
            return (await findInstalled(adb, devices, manifest.android.package, { waitMs: Number(env.HUB_ADB_WAIT_MS) || policy.devices.android_wait_s * 1000 })).installed;
          }, { env, timeoutMs: 20 * 60_000, yieldToLease: true });
          s26 = 'present';
          notes.push(`${name}: ${phone ? `${manifest.android.package} ${phone.versionName} (${phone.versionCode}) installed` : `${manifest.android.package} not installed`}`);
        } catch (error) {
          if (error?.code === 'HUB_LOCK_YIELDED') {
            peek(error.owner);
          } else {
            if (!notOnAdb(error)) throw error;
            s26 = 'away';
            log(`${marker}_PENDING ${label} ${error.reason === 'dropped' ? 'keeps dropping off its adb server' : `is not on its adb server after ${policy.devices.android_wait_s}s`}; the bump goes ahead and the delivery will be pending`);
            notes.push(`${label}: away (pending); the build is published for a later install`);
          }
        }
      }
    }
    const ipadKnown = scope.ios && !['', 'unreachable', 'absent'].includes(config.ipadVersion);
    if (scope.ios) notes.push(`iPad ${devices.ios.model}: ${config.ipadVersion === 'unreachable' ? 'unreachable (pending)' : config.ipadVersion === 'absent' ? `${manifest.ios.bundle} not installed` : `${manifest.ios.bundle} ${config.ipadVersion} (${config.ipadBuild || '-'}) installed`}`);

    const current = readVersion();
    track.receipt = { version: current.version, androidCode: current.android_code };
    const tree = await eventPreflight({ config, manifest, devices, version: current.version, androidCode: current.android_code, commit: env.GITHUB_SHA || '0000000', env, home, notes, groups: testflightPolicyOf(app).groups });

    track.stage = 'version';
    const git = createGit({ cwd: config.cwd, env, token: env.GH_TOKEN });
    const runUrl = runOf(env).url ?? 'a local run';
    const result = await bumpTransaction({
      git,
      level: config.bump,
      dryRun: config.dryRun,
      onMain,
      readVersion,
      tagPrefix: tagPrefixOf(app),
      tagOnly: tagOnlyOf(app),
      runBump: level => parseVersionInfo(hookOutput('version.bump', manifest.version.bump, { cwd: config.cwd, env: hooks, args: [level] }), { hook: 'version.bump', needAndroid: scope.android, needFiles: true, tagOnly: tagOnlyOf(app) }),
      beforeCommit: ({ bumped }) => {
        track.stage = 'preflight';
        // The bump lands on main's newest tip. Its manifest must be the one the gate checked at the dispatched commit:
        // lanes and deliver read the manifest at the bump commit, and a renamed slug or a new lane would publish under
        // rules nobody checked.
        let base = null;
        try { base = readFileSync(join(config.cwd, config.manifest), 'utf8'); } catch { /* reported below */ }
        if (base !== dispatchedManifest) throw refusal('manifest', `${config.manifest} changed on main since the dispatched commit ${short(env.GITHUB_SHA ?? '')}; dispatch the deploy again so the gate checks it. Nothing was bumped`);
        // Validate optional author input before the version commit/tag is pushed; an invalid file must never
        // consume a version. The final snapshot uses the actual bump SHA after the transaction succeeds.
        authoredNotes(config.cwd, { current: bumped.version, previous: latest?.version ?? null, previousCommit: latest?.commit ?? null, commit: env.GITHUB_SHA || '0000000' });
        if (phone && bumped.android_code !== undefined && bumped.android_code <= phone.versionCode) {
          throw refuse('downgrade', `${label} already has ${manifest.android.package} versionCode ${phone.versionCode}, at or above the planned ${bumped.android_code}; Android would refuse the update. Bump past it (--bump minor) or find out what installed that build`);
        }
        if (scope.android && latest?.android && bumped.android_code !== undefined && bumped.android_code <= latest.android.code) {
          log(`HUB_PLAN_REFUSED planned code ${bumped.android_code} is not above the published ${latest.android.code}`);
          throw refuse('downgrade', `HUB_PLAN_REFUSED the build directory already published ${manifest.android.package} ${latest.android.version} (${latest.android.code}), at or above the planned ${bumped.android_code}; phones would refuse it as a downgrade. Bump past it`);
        }
        if (playAccess && bumped.android_code !== undefined && bumped.android_code <= playAccess.max) {
          log(`HUB_PLAN_REFUSED planned code ${bumped.android_code} is not above Play's ${playAccess.max}`);
          throw refuse('downgrade', `HUB_PLAN_REFUSED Play already holds ${playAccess.package} versionCode ${playAccess.max}, at or above the planned ${bumped.android_code}; the upload would be refused after the version was spent. Bump past it`);
        }
        if (ipadKnown) {
          const byVersion = compareSemver(config.ipadVersion, bumped.version);
          const newer = byVersion > 0 || (byVersion === 0 && bumped.ios_build !== undefined && config.ipadBuild && compareBuild(config.ipadBuild, bumped.ios_build) > 0);
          if (newer) {
            log(`HUB_IPAD_NEWER the iPad runs ${config.ipadVersion} (${config.ipadBuild}), newer than the planned ${bumped.version} (${bumped.ios_build ?? '-'})`);
            throw refuse('downgrade', `HUB_IPAD_NEWER the iPad already runs ${manifest.ios.bundle} ${config.ipadVersion} (${config.ipadBuild}), newer than the planned ${bumped.version}; the hub never downgrades it. Bump past it`);
          }
        }
        track.stage = 'version';
      },
      message: ({ current: from, bumped, level }) => `chore(release): v${bumped.version}\n\nVersion ${from.version} -> ${bumped.version} (${level}) by mobile-deploy-hub, ${runUrl}.`,
    });
    spent = true;
    const next = result.next;
    // MOBI-79: a real --play run notes its planned code, so a later run of this app waits for this upload before its own.
    if (result.committed && playAccess && scope.android && next.android_code) notePlayOrder({ pkg: playAccess.package, code: next.android_code, env, log });
    // The iOS marketing version and the beta groups of this deploy (policy testflight block): the lanes read them as
    // HUB_IOS_VERSION and HUB_TESTFLIGHT_GROUPS. Without a block: the deploy's version, Owner Testing.
    const iosVersion = iosVersionOf(app, next.version, config.iosVersion);
    const store = testflightPolicyOf(app);
    log(`HUB_TESTFLIGHT_PLAN ios_version=${iosVersion} (train ${config.iosVersion ? 'explicit' : store.train}, deploy ${next.version}) build=${next.ios_build ?? '-'} groups=${groupsLabel(store.groups)}`);
    // Capture the exact published-version range from the checkout at the build revision. The receipt survives
    // same-version reruns, even after the app's main branch has moved on.
    const releaseNotes = authoredNotes(config.cwd, { current: next.version, previous: latest?.version ?? null, previousCommit: latest?.commit ?? null, commit: result.sha });

    // The Mac once more, right before the iPad lane: the S26 wait and the bump can take minutes, and a Mac that left in
    // between (a closed lid, a dropped hotspot) would hold the iPad job, and announce, in GitHub's queue for 24 hours.
    let laneNow = iosLane;
    if (scope.ios && (macLinkNow || env.GITHUB_ACTIONS === 'true')) {
      const link = macLinkNow ? macLinkNow() : readMacLink({ policy, devices, env });
      if (link.link === 'offline') {
        laneNow = 'skip-lost';
        scope.ios = false;
        log(`HUB_IOS_SKIPPED lost: the Mac went offline after the gate (${link.reason}); the iPad delivery is skipped, the S26 lane goes on`);
        notes.push(`iPad lane skipped: the Mac went offline after the gate (${link.reason})`);
      } else {
        log(`HUB_MAC_LINK ${link.link} (again, before the iPad lane: ${link.reason})`);
      }
    }

    // A real run is now between plan and deliver: the catch-up leaves this version alone on the platforms this run
    // builds, until each deliver clears its own.
    if (result.committed) {
      try {
        const s3 = s3Factory ? await s3Factory() : await jobWriter(policy, env);
        const platforms = ['android', 'ios'].filter(platform => scope[platform]);
        s3.putText(`${JSON.stringify({ version: next.version, run: runOf(env), started_at: isoNow(), platforms })}\n`, inflightKey(manifest.project.slug));
        notes.push(`inflight.json names ${next.version} (${platforms.join(', ')})`);
      } catch (error) {
        log(`::warning::could not write ${inflightKey(manifest.project.slug)} (${firstLine(error.message)}); deliver still publishes`);
      }
    }

    const outputs = {
      version: next.version,
      android_code: next.android_code ?? '',
      ios_build: next.ios_build ?? '',
      previous_version: result.current.version,
      ios_version: iosVersion,
      tag: result.tag,
      build_sha: result.sha,
      base_sha: result.base,
      bump_patch: config.dryRun && result.patch ? Buffer.from(result.patch).toString('base64') : '',
      bumped: result.committed,
      s26,
      // The last word on the iPad lane (the later value of a key wins in GITHUB_OUTPUT).
      ios_lane: laneNow,
      run_ios: scope.ios,
      run_ios_export: scope.ios && Boolean(manifest.ios?.export),
    };
    await setOutputs(outputs, env);
    track.receipt = { version: next.version, androidCode: next.android_code };
    const bump = { level: config.bump, from: result.current.version, to: next.version, tag: result.tag, files: result.files, committed: result.committed, rehearsed: result.rehearsed === true, attempts: result.attempts, base: result.base };
    notes.push(result.committed ? `bumped ${result.current.version} -> ${next.version}, pushed ${result.tag} at ${short(result.sha)}` : `dry run: would bump ${result.current.version} -> ${next.version} (${result.files.length > 0 ? result.files.join(', ') : `tag ${result.tag} only`}); ${result.files.length > 0 ? 'commit, ' : ''}tag and git push --dry-run rehearsed, then rewound: nothing reached the remote`);
    await writeReceipt(join(config.out, 'plan'), buildReceipt({
      lane: 'plan', config: { ...config, buildSha: result.sha }, env, version: next.version, androidCode: next.android_code, build: next.ios_build, notes,
      bump, ios_version: iosVersion, testflight: { train: config.iosVersion ? 'explicit' : store.train, groups: store.groups },
      devices: { s26: phone, s26_state: s26, android_target: devices.android.resource ?? null, ipad: declared.ios && iosLane === 'run' ? { version: config.ipadVersion, build: config.ipadBuild || null } : null, ios_lane: laneNow },
      published: latest ? { android: latest.android ? { version: latest.android.version, code: latest.android.code } : null, ios: latest.ios ? { version: latest.ios.version, build: latest.ios.build } : null } : null,
      bloodbank: { commit: tree.commit, clean: tree.dirty ? tree.dirty.length === 0 : null },
      play_access: playAccess ? { package: playAccess.package, console_max_version_code: playAccess.max, edit_deleted: playAccess.edit_deleted } : null,
      release_notes: releaseNotes,
    }), env);
    log(`HUB_PLAN version=${result.current.version} next=${next.version} android_code=${next.android_code ?? '-'} platform=${config.platform} bump=${config.bump} dry_run=${config.dryRun} s26=${s26} target=${devices.android.resource ?? '-'} ios_lane=${laneNow} ios_version=${iosVersion} groups=${store.groups.join(',')} build_sha=${short(result.sha)}`);
    return { ...outputs, schema: 2, run_android: scope.android, run_ios: scope.ios };
  }); }
}
