// gate (design v1.1, A2 and B2): the first job, on Linux, before the Mac is touched and before any version is spent.
// It holds the run to tools/ci/policy.json (the repo is listed, the manifest is schema 2, declares every lane and
// carries the policy's package, signer and bundle pins, the caller is the hub's template, strict and the runners and
// manifest are the policy's, a real run is released hub code on main, and nothing else in the app's checkout deploys
// around the hub), then reads the state of things (the Mac's link and this app's own Mac runner, the S26, the
// catch-up's mode on both hosts, the build directory) and decides the iPad lane: run it, or skip it because the Mac is
// offline or a metered link would go over the data budget.
//
// The gate owns the TestFlight decision for downstream jobs. With no completion block, the caller opts in as in
// v1.2.25 and unavailable lanes skip. An explicit future completion block can require store TestFlight and refuse
// unavailable lanes before plan spends a version.
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { checkApp } from '../../conformance.mjs';
import { createAdb } from '../lib/adb.mjs';
import { checkCaller, refusal } from '../lib/caller.mjs';
import { loadDevices } from '../lib/devices.mjs';
import { withoutCredentials } from '../lib/config.mjs';
import { attempt, runBounded } from '../lib/exec.mjs';
import { latestKey, parseLatest } from '../lib/latest.mjs';
import { editionsOf, loadManifest } from '../lib/manifest.mjs';
import { liveLease } from '../lib/lock.mjs';
import { macEstimate, tailscaleStatus } from '../lib/metered.mjs';
import { appFor, bundleSplitOf, editionPinOf, groupsLabel, playTracksOf, requiredPlayTracksOf, requiredTargets, testflightPolicyOf } from '../lib/policy.mjs';
import { deployPlayStatuses, playReleaseOf } from '../lib/play.mjs';
import { androidLockOf, devicesForApp, findAndroid, targetAdb, targetMarker } from '../lib/android-target.mjs';
import { buildReceipt, setOutputs, writeReceipt } from '../lib/receipt.mjs';
import { jobWriter, probe, readObject } from '../lib/s3.mjs';
import { guarded, peekS26, policyBanner, readCatchupMode, readMacLink, releaseRef, reserveFor } from './common.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The caller file at the commit the run was started from (GITHUB_WORKFLOW_SHA), read from the job's checkout (the gate's
// and the plan's, which has full history).
export function callerReader(config, env) {
  return path => {
    const sha = env.GITHUB_WORKFLOW_SHA;
    if (sha && /^[0-9a-f]{40}$/.test(sha)) {
      // git needs no credential here; plan and play-listing call this with PLAY_TOKEN and the OIDC pair in env.
      const quiet = withoutCredentials(env);
      const head = attempt('git', ['rev-parse', 'HEAD'], { cwd: config.cwd, env: quiet });
      if (head.ok && head.stdout.trim() !== sha) {
        const shown = attempt('git', ['show', `${sha}:${path}`], { cwd: config.cwd, env: quiet });
        if (!shown.ok) throw Object.assign(new Error(`git show ${sha.slice(0, 8)}:${path} failed`), { code: 'ENOENT' });
        return shown.stdout;
      }
    }
    return readFileSync(join(config.cwd, path), 'utf8');
  };
}

// The policy's rules on this run's inputs and caller. Each refusal names what to fix; nothing has been spent yet.
export function checkRun({ policy, config, env, read }) {
  const repo = env.GITHUB_REPOSITORY ?? '';
  const app = appFor(policy, repo);
  if (!config.strict) throw refusal('inputs', 'strict must stay true: a dry run fails, as a real run does, when a check could not be made');
  if (config.manifest !== policy.callers.manifest) throw refusal('inputs', `the manifest must be ${policy.callers.manifest}, not ${config.manifest}`);
  if (!same(config.linuxRunner, policy.runners.linux)) throw refusal('inputs', `linux_runner must be ${JSON.stringify(policy.runners.linux)}, not ${JSON.stringify(config.linuxRunner)}`);
  if (!same(config.macRunner, policy.runners.mac)) throw refusal('inputs', `mac_runner must be ${JSON.stringify(policy.runners.mac)}, not ${JSON.stringify(config.macRunner)}`);
  if (config.channel !== 'sideload' || config.build !== '') throw refusal('inputs', 'android_channel and build are v2 inputs; leave them at their defaults (v2 removes them)');
  if (!policy.bump.levels.includes(config.bump)) throw refusal('bump', `bump ${config.bump} is not one of ${policy.bump.levels.join(', ')}`);
  if (config.play && !playTracksOf(app).includes(config.track)) throw refusal('play track', `${repo} requested Play track ${config.track}; policy allows ${playTracksOf(app).join(', ')} (apps.<repo>.android.play_tracks). Nothing was spent`);
  // MOBI-12: every path into the hub meets these here, before a version or a Play request is spent.
  if (config.play && config.playStatusExplicit && !deployPlayStatuses.includes(config.playStatus)) throw refusal('play status', `${repo} requested Play status ${config.playStatus}; a deploy may use ${deployPlayStatuses.join(' or ')} (no staged rollout). Nothing was spent`);
  // The same combinations plan refuses, for a caller dispatched on GitHub as for the front door.
  if (config.play && requiredPlayTracksOf(app) && config.playStatusExplicit && config.playStatus !== 'completed') throw refusal('play status', `${repo} requested Play status ${config.playStatus}; its policy requires a completed release on ${requiredPlayTracksOf(app).join(' and ')} (apps.<repo>.android.play_required_tracks). Leave play_status empty or say completed. Nothing was spent`);
  if (config.play && (config.platform === 'ios' || !app.lanes.includes('android'))) throw refusal('play', `a Play deploy needs the Android lane (platform both or android), and ${config.platform === 'ios' ? 'platform ios leaves it out' : `${repo} has none`}. Nothing was spent`);
  const caller = checkCaller({ policy, env, read });
  if (!config.dryRun) {
    if (!releaseRef.test(env.HUB_REF ?? '')) throw refusal('hub_ref main', `a real run uses released hub code (a vX.Y.Z tag), not ${env.HUB_REF || 'an unknown ref'}; callers pin @v1`);
    if (env.GITHUB_REF !== 'refs/heads/main') throw refusal('ref', `a real deploy bumps main, so it is dispatched on main, not ${env.GITHUB_REF ?? 'no ref'}`);
  }
  return { app, caller };
}

export async function checkManifest({ policy, app, config }) {
  let manifest;
  try {
    manifest = await loadManifest(config.cwd, config.manifest);
  } catch (error) {
    if (/schema 1/.test(error.message)) throw refusal('manifest schema 1', 'the v2 contract is gone; move the manifest to schema 2');
    throw refusal('manifest', error.message);
  }
  if (!policy.manifest_schema.includes(manifest.schema)) throw refusal(`manifest schema ${manifest.schema}`, `the policy accepts schema ${policy.manifest_schema.join(', ')}`);
  if (manifest.project.slug !== app.slug) throw refusal('slug', `the manifest's project.slug is ${manifest.project.slug}; the policy lists this repository as ${app.slug}`);
  const missing = app.lanes.filter(lane => !manifest[lane]);
  if (missing.length > 0) throw refusal('lanes', `the policy has this app ship ${app.lanes.join(' and ')}, and the manifest declares no ${missing.join(' or ')} section; an app cannot narrow "both" by dropping a section`);
  checkPins({ app, manifest });
  return manifest;
}

// What a device may receive is the policy's, not the manifest's: the Android package and signer and the iOS bundle.
export function checkPins({ app, manifest }) {
  if (app.android && manifest.android) {
    if (manifest.android.package !== app.android.package) throw refusal('pins', `the manifest's android.package is ${manifest.android.package}; the policy pins ${app.android.package}`);
    if (manifest.android.signer_sha256 !== app.android.signer_sha256) throw refusal('pins', `the manifest's android.signer_sha256 is ${String(manifest.android.signer_sha256).slice(0, 12)}...; the policy pins ${app.android.signer_sha256.slice(0, 12)}... (a new signing key is a hub release)`);
    // MOBI-14: every extra edition is pinned too, and only the policy can let one be published anonymously. An edition
    // the policy pins but the manifest no longer declares is inert.
    for (const { name, spec } of editionsOf(manifest)) {
      const pin = editionPinOf(app, name);
      const where = `android.editions.${name}`;
      if (!pin) throw refusal('pins', `the manifest declares the Android edition ${name} (${spec.package}); the policy pins no such edition (apps.<repo>.android.editions.${name}; a new edition is a hub release)`);
      if (spec.package !== pin.package) throw refusal('pins', `the manifest's ${where}.package is ${spec.package}; the policy pins ${pin.package}`);
      if (spec.signer_sha256 !== pin.signer_sha256) throw refusal('pins', `the manifest's ${where}.signer_sha256 is ${spec.signer_sha256.slice(0, 12)}...; the policy pins ${pin.signer_sha256.slice(0, 12)}... (a new signing key is a hub release)`);
      if (spec.public && pin.public !== true) throw refusal('pins', `the manifest asks to publish the ${name} edition (${spec.package}) publicly; the policy does not allow it (apps.<repo>.android.editions.${name}.public; public publication is a hub release)`);
    }
  }
  if (app.ios && manifest.ios && manifest.ios.bundle !== app.ios.bundle) throw refusal('pins', `the manifest's ios.bundle is ${manifest.ios.bundle}; the policy pins ${app.ios.bundle}`);
  // The App Store bundle is pinned too: the policy's store_bundle, else the device bundle (Tower's is one id).
  if (app.ios && manifest.ios?.store) {
    const store = manifest.ios.store.bundle ?? manifest.ios.bundle;
    const pinned = app.ios.store_bundle ?? app.ios.bundle;
    if (store !== pinned) throw refusal('pins', `the manifest's App Store bundle is ${store}; the policy pins ${pinned} (a new store bundle id is a hub release)`);
  }
}

// MOBI-15: an app with an iPad development build and a store/TestFlight build gives them different bundle ids, or the
// TestFlight app can replace the hub's build on the iPad. A shared id refuses, unless the repository is on the policy's
// dated shared_bundle_allowlist (not migrated yet): that logs one warning and the deploy goes on. An allowlisted app
// that is already split only warns that its entry can go (a refusal there could break a deploy for no gain).
export function checkBundleSplit({ policy, repo, app, manifest, log = () => {} }) {
  const verdict = bundleSplitOf(policy, repo, app, manifest);
  if (verdict.status === 'refused') throw refusal('bundle split', `${repo} ships to the iPad and to TestFlight on one bundle id (${verdict.device}), so TestFlight can replace the hub's build on the iPad; pin ios.store_bundle to the App Store Connect id and give the device bundle a suffix (tools/ci/policy.json; README "Deploy policy")`);
  if (verdict.status === 'allowlisted') log(`::warning::HUB_POLICY shared_bundle ${repo} uses ${verdict.device} for both the iPad and TestFlight builds (allowlisted ${verdict.allowed.since}: ${verdict.allowed.reason}); TestFlight can replace the hub's build on the iPad until its device bundle gets a suffix`);
  if (verdict.status === 'stale-allowlist') log(`::warning::HUB_POLICY shared_bundle ${repo} already has a separate store bundle (${verdict.store}); its shared_bundle_allowlist entry (${verdict.allowed.since}) can be removed`);
  return verdict;
}

// The app's own conformance on the gate's checkout (design A3, run on every deploy since v1.1.3, dry runs included):
// no other workflow references the hub or uploads builds, and no mise task bumps, tags or announces.
export function checkConformance({ policy, app, config, env }) {
  const repo = env.GITHUB_REPOSITORY ?? '';
  const read = path => readFileSync(join(config.cwd, path), 'utf8');
  const list = dir => { try { return readdirSync(join(config.cwd, dir)).map(name => `${dir}/${name}`); } catch { return []; } };
  const problems = checkApp({ repo, app, policy, read, list });
  if (problems.length > 0) throw refusal('conformance', `${problems.length} way${problems.length === 1 ? '' : 's'} around the hub in this checkout: ${problems.slice(0, 3).join('; ')}${problems.length > 3 ? '; ...' : ''}`);
  return problems;
}

// Why the gate did or did not put TestFlight in this run, for the log.
function testflightWhy({ policy, manifest, required, scope, iosLane, storePreflight, platform }) {
  if (!manifest.ios?.store) return 'the manifest declares no ios.store';
  if (!scope.ios) return `--platform ${platform} leaves the iOS lane out`;
  if (iosLane !== 'run') return `the iOS lane is ${iosLane}; TestFlight is skipped with it`;
  if (!required.testflight) return `policy completion.required.testflight is ${policy.completion.required.testflight}; the caller did not request TestFlight`;
  return `a store app (ios.store)${storePreflight ? ', with the ios.store.preflight hook on the Mac' : ''}; ${policy.completion.required.testflight === 'store' ? 'the caller\'s testflight input is not read' : 'the caller requested TestFlight'}`;
}

// The gate's Android probe. Under a live Lease on the target's lock it only Peeks (Story 3.1, AD-13): findPhone starts the server
// and connects, which could disturb the leaseholder's session. A Peek that read is `present`, any other outcome `unknown`; never a throw.
async function quickS26({ env, home, devices, adbFactory, manifest, adbRunner, log, app }) {
  const lease = liveLease(androidLockOf(app), { env });
  if (lease) return peekS26({ lease, manifest, devices, env, home, log, adbRunner, marker: `${targetMarker(devices)}_PEEK` }).state === 'read' ? 'present' : 'unknown';
  try {
    await findAndroid(targetAdb({ env, home, devices, factory: adbFactory }), devices, { waitMs: Number(env.HUB_GATE_ADB_WAIT_MS) || 6000, pollMs: 2000, nudgeEvery: 2, log: () => {} });
    return 'present';
  } catch (error) {
    // Away is the code findPhone attaches, never its wording: the message names the reason (absent, unauthorized, offline).
    if (error?.code === 'HUB_PHONE_AWAY') return 'away';
    throw error;
  }
}

export async function gate(config, {
  env = process.env, home = homedir(), fetchImpl = fetch, log = console.log, s3Factory = null,
  tailscale = () => tailscaleStatus({ env }), macProbe = null, runnerStatus = null, adbFactory = createAdb, adbRunner = runBounded,
  policyFile = undefined, reserver = undefined,
} = {}) {
  const loaded = policyBanner(log, policyFile);
  const { policy } = loaded;
  const makeS3 = s3Factory ?? (() => jobWriter(policy, env));
  const out = join(config.out, 'gate');
  return guarded('gate', out, config, env, async track => {
    track.stage = 'preflight';
    const { app, caller } = checkRun({ policy, config, env, read: callerReader(config, env) });
    if (config.play) {
      const release = playReleaseOf({ track: config.track, requiredTracks: requiredPlayTracksOf(app), playStatus: config.playStatus, playStatusExplicit: config.playStatusExplicit });
      log(`HUB_PLAY_RELEASE tracks=${release.tracks.join(',')} status=${release.status} (decided by ${release.by})${release.status === 'draft' ? ': a draft reaches no tester' : release.by === 'the track default' ? '; a draft instead if Google says the app was never published' : ''}`);
    }
    const devices = devicesForApp(loadDevices(env), app);
    const manifest = await checkManifest({ policy, app, config });
    checkBundleSplit({ policy, repo: env.GITHUB_REPOSITORY ?? '', app, manifest, log });
    checkConformance({ policy, app, config, env });
    // A lane the policy does not give the app is never in scope: an Android-only app must not queue a job on
    // the Mac, whose runner is not registered to its repository and would hold the run for 24 hours.
    const scope = { android: config.platform !== 'ios' && app.lanes.includes('android'), ios: config.platform !== 'android' && app.lanes.includes('ios') };
    const required = requiredTargets(policy, app, { store: Boolean(manifest.ios?.store) });
    // Dry runs too (MOBI-105): a dry run is the promise of the real run with the same arguments, so it refuses what that run refuses.
    if (policy.completion.required.devices === 'lanes' && ((required.android && !scope.android) || ((required.ios || required.testflight) && !scope.ios))) {
      throw refusal('platform', `--platform ${config.platform} excludes a policy-required target; use --platform both. Nothing was spent`);
    }

    // The newest published state, for the metered estimate (and, in plan, the downgrade check).
    let latest = null;
    try {
      const text = await readObject(policy, latestKey(app.slug), { fetchImpl, env });
      latest = text === null ? null : parseLatest(text, { slug: app.slug });
    } catch (error) {
      throw refusal('s3', `the build directory's ${latestKey(app.slug)} cannot be read or is invalid (${error.message}); deliver and the catch-up depend on it`);
    }

    const s26 = scope.android ? await quickS26({ env, home, devices, adbFactory, manifest, adbRunner, log, app }) : 'n/a';
    let link = { link: 'n/a', addr: null, reason: 'the iPad is out of scope', catchup: null };
    let iosLane = 'skip-platform';
    if (scope.ios) {
      link = readMacLink({ policy, devices, env, tailscale, probe: macProbe, github: runnerStatus });
      log(`HUB_MAC_LINK ${link.link} peer=${devices.mac.peer} runner=${devices.mac.runners?.[env.GITHUB_REPOSITORY ?? '']?.name ?? '-'} addr=${link.addr ?? '-'} (${link.reason})`);
      iosLane = 'run';
      if (link.link === 'offline') {
        iosLane = 'skip-offline';
        log(`HUB_IOS_SKIPPED offline: ${link.reason}; the iPad delivery is skipped, the S26 lane goes on`);
      } else if (link.link === 'metered') {
        const budget = policy.mac.metered_budget_mib * 1024 * 1024;
        const estimate = macEstimate({ latest, budgetMib: policy.mac.metered_budget_mib });
        if (estimate.bytes > budget && config.metered === 'auto') {
          iosLane = 'skip-metered';
          log(`HUB_IOS_DEFERRED estimate ${estimate.bytes} bytes (${estimate.source}) is over the ${policy.mac.metered_budget_mib} MiB budget on a metered link; pass --metered allow to build it anyway`);
        } else {
          log(`HUB_MAC_BUDGET estimate ${estimate.bytes} bytes (${estimate.source}) within ${policy.mac.metered_budget_mib} MiB${config.metered === 'allow' ? ' (metered: allow)' : ''}`);
        }
      }
    }

    // The catch-up installs a pending device when it is back, but only on a host in live mode. A host in watch mode
    // only logs what it would do, so a pending device there needs a person: say so now, and in the event and the page.
    const catchup = { android: readCatchupMode({ env, home }), ios: link.catchup ?? (scope.ios ? 'unknown' : null) };
    log(`HUB_CATCHUP_MODE big-chungus=${catchup.android} mac=${catchup.ios ?? 'n/a'}`);
    for (const [platform, host] of [['android', devices.linux.host], ['ios', 'the Mac']]) {
      if (catchup[platform] === 'watch' && !config.dryRun) log(`::warning::the catch-up on ${host} is in watch mode: a pending ${platform === 'android' ? 'S26' : 'iPad'} is not installed when it comes back until \`catchup.mjs mode live\` runs there`);
    }

    // An explicit strict completion block can require store TestFlight; otherwise the caller opts in as in v1.2.25.
    // Downstream jobs always read this gate output, not the original input.
    if (config.testflight && !manifest.ios?.store && policy.completion.required.testflight === 'never') throw refusal('testflight', `--testflight is for an app with ios.store; ${app.slug} has no App Store Connect app in its manifest`);
    if (policy.completion.required.testflight === 'never' && config.testflight && !scope.ios) throw refusal('testflight', `--testflight needs the iOS lane (platform both or ios)`);
    const testflight = scope.ios && (policy.completion.required.testflight === 'store' ? required.testflight : iosLane === 'run' && Boolean(config.testflight));
    if (testflight) required.testflight = true;
    const storePreflight = testflight && Boolean(manifest.ios?.store?.preflight);
    // Where a store build goes and how its iOS version moves are the policy's (the app's testflight block), not the manifest's.
    const tfPolicy = testflightPolicyOf(app);
    log(`HUB_TESTFLIGHT ${testflight ? 'owed' : 'not owed'}: ${testflightWhy({ policy, manifest, required, scope, iosLane, storePreflight, platform: config.platform })}${testflight ? `; beta groups ${groupsLabel(tfPolicy.groups)}, iOS version train ${tfPolicy.train}` : ''}`);
    const completion = { required, testflight, store_preflight: storePreflight, lane_unavailable: policy.completion.lane_unavailable, ...(testflight ? { groups: tfPolicy.groups, train: tfPolicy.train } : {}) };
    track.receipt = { gate: { ios_lane: iosLane, mac_link: scope.ios ? link.link : 'unknown', s26, catchup, completion } };

    // TestFlight owed means the iOS lane is not optional: a run that leaves it out (--platform android) is refused before a
    // version is spent, never shipped green with TestFlight silently missing. Dry runs too (MOBI-105): the platform is the
    // caller's argument, not the weather, so a green dry run of these arguments promised a real run the gate always refuses
    // (GIB 49172462997 green, 49177937611 refused).
    if (required.testflight && !scope.ios) throw refusal('testflight', `${app.slug} owes TestFlight on every deploy (policy completion.required.testflight: store), and --platform ${config.platform} leaves the iOS lane out; use --platform both. Nothing was spent`);

    // A required lane that would not run is a refusal on a real run, before any version is spent (policy completion).
    // The refusal covers only a lane the policy owes: the iPad when devices are required, TestFlight for a store app.
    if (scope.ios && iosLane !== 'run' && policy.completion.lane_unavailable === 'refuse' && (required.ios || required.testflight)) {
      const owed = [required.ios && 'the iPad', required.testflight && 'TestFlight'].filter(Boolean).join(' and ');
      const why = iosLane === 'skip-metered'
        ? `the Mac is on a metered link and the iPad build would go over its ${policy.mac.metered_budget_mib} MiB budget, so ${owed} would not be delivered; pass --metered allow to build it anyway`
        : `the Mac is offline (${link.reason}), so ${owed} would not be delivered; bring the Mac back before deploying`;
      // Dry runs too (MOBI-105): a green dry run must mean the real run with the same arguments, now, would pass the gate.
      throw refusal('lane_unavailable', `${why}. Nothing was spent (policy completion.lane_unavailable: refuse)`);
    }

    // The write path, before any version is spent: put and delete builds/.probe/<run> as the writer.
    let s3 = 'ok';
    try {
      probe(await makeS3(), env.GITHUB_RUN_ID ?? 'local');
    } catch (error) {
      s3 = 'failed';
      throw refusal('s3', `the build directory write probe failed (${error.message.split('\n')[0]}); deliver would fail after the bump`);
    }

    // The run's place on the Android target (FR-9, AD-7), taken now that nothing can refuse it any more: its build can take as
    // long as it likes without losing its turn to whoever asks while it compiles. An iOS-only run reserves nothing. A
    // Reservation is an optimization: a failure to make one never fails the gate.
    if (scope.android) reserveFor(androidLockOf(app), { reserver, env, log, policy });

    const store = manifest.ios?.store ? { signer_sha1: manifest.ios.store.signer_sha1 ?? null, secrets: manifest.ios.store.secrets ?? [] } : null;
    const outputs = {
      ios_lane: iosLane,
      metered: link.link === 'metered',
      mac_link: scope.ios ? link.link : 'unknown',
      bundle: manifest.ios?.bundle ?? '',
      slug: app.slug,
      ios_store: store ? JSON.stringify(store) : '',
      testflight,
      store_preflight: storePreflight,
      policy: loaded.short,
    };
    await setOutputs(outputs, env);
    await writeReceipt(out, buildReceipt({
      lane: 'gate', config, env, notes: [`caller ${caller.hash.slice(0, 12)} accepted`, `mac ${link.link}: ${link.reason}`, `s26 ${s26}`, `s3 ${s3}`, `catch-up big-chungus=${catchup.android} mac=${catchup.ios ?? 'n/a'}`],
      gate: { ios_lane: iosLane, mac_link: outputs.mac_link, mac_addr: link.addr, s26, s3, caller: caller.hash, catchup, completion, latest: latest ? { version: latest.version, mac_bytes: latest.mac_bytes ?? null } : null },
    }), env);
    log(`HUB_GATE ok policy=${loaded.short} mac=${scope.ios ? link.link : 'n/a'} s26=${s26} s3=${s3} ios_lane=${iosLane} testflight=${testflight}`);
    return outputs;
  });
}
