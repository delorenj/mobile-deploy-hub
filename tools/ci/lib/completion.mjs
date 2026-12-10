// The completion verdict (TOWE-76) judges only targets required by the loaded policy. With the deployed policy's
// absent `completion` block, no device or TestFlight target is mandatory; the stricter contract below is deferred.
// An explicit future completion block can require each lane's device and store TestFlight:
//
//   - a device lane (S26 for android, iPad for ios) is installed, or pending where pending is durable: latest.json
//     (read after deliver) names this exact version for that device as pending, and the catch-up on the device's host
//     is live. Anything else (skipped, a pending nobody will install, failed) is owed;
//   - TestFlight, for a store app (its manifest declares ios.store), is uploaded and assigned to the beta groups the policy
//     names for the app (Owner Testing unless its testflight block says otherwise) within the run. Whether a build in an
//     external group may be installed yet is Apple's beta review, recorded beside it (store.review), never judged here. Slice 2 adds a durable store pass; until then an upload that only processes is owed too.
//
// COMPLETE: every required target is satisfied. INCOMPLETE: the run is not red, and something is owed (each owed
// target names the exact command that pays it). RED: the run failed, or a required target failed.
//
// A dry run is judged the same way on what it proved: a required target whose lane built and checked is `checked`, one
// whose lane would not run is `skipped` (INCOMPLETE: a real run would leave it owed, so `ship` stops before spending a
// version). The announce job writes the verdict as the completion-out artifact; `deploy.mjs ship` reads it.
import { defaultGroups, groupsLabel, requiredTargets, strictCompletion } from './policy.mjs';
import { PLAY_REDEPLOY } from './play.mjs';
import { publicReason } from './receipt.mjs';

export const verdicts = Object.freeze(['COMPLETE', 'INCOMPLETE', 'RED']);
export const targetStatuses = Object.freeze(['installed', 'pending', 'assigned', 'uploaded', 'checked', 'skipped', 'missing', 'failed']);

const iosSkips = Object.freeze({
  'skip-offline': 'the Mac was offline, so the iPad build was not made',
  'skip-metered': 'the Mac was on a metered link and the iPad build would have gone over its data budget',
  'skip-lost': 'the Mac went offline after the gate, so the iPad build was not made',
  'skip-platform': 'the run\'s --platform left the iOS lane out',
});

// The catch-up's own commands, as the README gives them (big-chungus for the S26, the Mac for the iPad).
const catchupBin = '~/.local/share/mobile-deploy-hub/current/tools/catchup/catchup.mjs';
export const catchupCommand = (platform, args) => (platform === 'android'
  ? `node ${catchupBin} ${args}`
  : `ssh hub-mac '~/.local/share/mise/installs/node/24/bin/node ${catchupBin} ${args}'`);
const hostOf = platform => (platform === 'android' ? 'big-chungus' : 'the Mac');

// TestFlight as this run did it, from the ios receipt: null when the run did not owe it (the gate did not derive it).
// `store` is the v1.3 receipt's own record; older receipts only had a note, or a failure at stage deliver.
export function testflightOf({ testflight, iosLane = 'run', needs = {}, receipts = {}, dryRun = false, policy = null }) {
  if (!testflight) return null;
  if (iosLane && iosLane !== 'run') return { status: 'skipped', reason: iosSkips[iosLane] ?? `the iOS lane did not run (${iosLane})` };
  const ios = receipts.ios;
  if (!ios) {
    const result = needs.ios?.result;
    if (result === 'failure' || result === 'cancelled') return { status: 'failed', reason: `the ios job ${result === 'cancelled' ? 'was cancelled' : 'failed'} before TestFlight` };
    return { status: 'skipped', reason: 'the ios job did not run' };
  }
  const store = ios.store;
  if (store && typeof store === 'object') {
    if (store.status === 'assigned') {
      const to = groupsLabel(Array.isArray(store.groups) && store.groups.length > 0 ? store.groups : defaultGroups);
      const review = typeof store.review?.state === 'string' ? ` (beta review: ${store.review.state})` : '';
      return { status: 'assigned', reason: `${store.uploaded === 'earlier' ? 'already in App Store Connect; assigned to' : 'uploaded and assigned to'} ${to}${review}`, build: store.build ?? null };
    }
    if (store.status === 'failed') return { status: 'failed', reason: store.reason ?? publicReason(ios) ?? 'the TestFlight step failed', build: store.build ?? null };
    if (store.status === 'checked' && dryRun) {
      const ipa = ios.store_ipa;
      const strict = policy?.completion?.required?.devices === 'lanes';
      const proof = ipa && /^[0-9a-f]{64}$/.test(ipa.sha256 ?? '') && /^[1-9]\d*$/.test(String(store.build ?? '')) && String(ipa.build) === String(store.build) && typeof store.version === 'string' && store.version.length > 0 && ipa.version === store.version && typeof ipa.signer === 'string' && ipa.signer.length > 0 && Boolean(ipa.profile);
      if (strict && !proof) return { status: 'skipped', reason: 'dry run did not prove a signed exact-build Store IPA' };
      return { status: 'checked', reason: ios.testflight ?? 'dry run: upload and assign were not called', build: store.build ?? null, ...(strict ? { proof: { sha256: ipa.sha256, build: String(ipa.build), version: ipa.version, signer: ipa.signer, profile: ipa.profile } } : {}) };
    }
  }
  if (typeof ios.testflight === 'string') {
    if (/uploaded and assigned|; assigned to /.test(ios.testflight)) return { status: 'assigned', reason: ios.testflight };
    if (/^dry run/.test(ios.testflight) && dryRun && policy?.completion?.required?.devices !== 'lanes') return { status: 'checked', reason: ios.testflight };
  }
  if (ios.outcome === 'failure') return { status: 'failed', reason: ios.stage === 'deliver' ? (publicReason(ios) ?? 'the TestFlight step failed') : `the ios lane stopped at ${ios.stage ?? 'an unknown stage'} before TestFlight (${publicReason(ios) ?? 'no reason'})` };
  return { status: 'missing', reason: 'the ios lane did not record TestFlight' };
}

// The TestFlight delivery the event carries next to the S26 and the iPad (the Bloodbank delivery shape: assigned is
// installed for testers, a dry run's check is pending).
export function testflightDelivery(tf, { version, build, groups = defaultGroups }) {
  const status = { assigned: 'installed', failed: 'failed', skipped: 'skipped' }[tf.status] ?? 'pending';
  const delivery = { platform: 'ios', target: `TestFlight ${groupsLabel(groups)}`.slice(0, 120), device: 'TestFlight', version, build: build === null || build === undefined || build === '' ? null : String(build), sha256: null, verified: tf.status === 'assigned', status };
  if (status === 'installed') delivery.by = 'deploy';
  else if (tf.reason) delivery.reason = String(tf.reason).slice(0, 300);
  if (status === 'failed') delivery.stage = 'deliver';
  return delivery;
}

function deviceTarget({ platform, delivery, dryRun, latest, latestUnread = false, version, androidCode, iosBuild, catchup, runRed, strictDevices }) {
  const target = platform === 'android' ? 'S26' : 'iPad';
  if (!delivery) return { target, platform, status: 'missing', durable: false, why: `this run has no ${target} delivery` };
  const reason = delivery.reason ?? null;
  if (['failed', 'crashed'].includes(delivery.status)) return { target, platform, status: 'failed', durable: false, why: reason ?? `the ${target} refused the build` };
  if (delivery.status === 'skipped') return { target, platform, status: 'skipped', durable: false, why: reason ?? `the ${target} lane did not run` };
  if (dryRun && strictDevices && !(delivery.verified === true && /^[0-9a-f]{64}$/.test(delivery.sha256 ?? '') && delivery.build != null && String(delivery.build).trim() !== '' && delivery.proof?.sha256 === delivery.sha256 && delivery.proof?.build === String(delivery.build) && typeof delivery.proof?.signer === 'string' && delivery.proof.signer.length > 0 && (platform !== 'ios' || Boolean(delivery.proof.profile)))) return { target, platform, status: 'skipped', durable: false, why: `dry run did not prove a checked ${target} artifact and build` };
  if (dryRun) return { target, platform, status: 'checked', durable: null, why: reason ?? 'built and checked (dry run)', ...(strictDevices ? { proof: delivery.proof } : {}) };
  if (delivery.status === 'installed') return { target, platform, status: 'installed', durable: true, why: 'installed and read back in the run' };
  // pending: durable only when latest.json names this version for this device and the catch-up there is live.
  const block = latest?.[platform] ?? null;
  const build = platform === 'android' ? androidCode : (delivery.build ?? iosBuild);
  const names = Boolean(block) && block.version === version && (platform === 'android' ? String(block.code) === String(build) : String(block.build) === String(build));
  if (names && block.device?.status === 'installed') return { target, platform, status: 'installed', durable: true, why: `installed by ${block.device.by ?? 'the catch-up'} since the run` };
  if (names && ['failed', 'crashed'].includes(block.device?.status)) return { target, platform, status: 'failed', durable: false, why: `the catch-up gave up on ${version}: ${block.device.reason ?? 'no reason'}`, catchupFailed: true };
  const mode = catchup?.[platform] ?? null;
  if (!block && latestUnread) return { target, platform, status: 'pending', durable: false, why: 'pending, but latest.json could not be read after deliver, so it cannot be shown durable', unread: true };
  if (!names) {
    const said = block ? `${block.version} (${platform === 'android' ? block.code : block.build})` : 'nothing';
    return { target, platform, status: 'pending', durable: false, why: `pending, but latest.json names ${said} for the ${target}, not ${version} (${build ?? '-'})${runRed ? ': the run did not publish it' : ''}`, unpublished: true };
  }
  if (mode !== 'live') return { target, platform, status: 'pending', durable: false, why: `pending, but the catch-up on ${hostOf(platform)} is ${mode ?? 'unknown'}, not live`, catchupOff: true };
  return { target, platform, status: 'pending', durable: true, why: `pending: latest.json names ${version}${reason ? ` (${reason})` : ''} and the catch-up on ${hostOf(platform)} is live` };
}

function testflightTarget({ tf, dryRun, platform }) {
  const target = 'TestFlight';
  if (!tf) return { target, platform: 'testflight', status: 'missing', durable: false, why: platform !== 'both' && platform !== 'ios' ? `--platform ${platform} left the iOS lane, and TestFlight with it, out` : 'this run did not do TestFlight (a hub before v1.3, or the caller narrowed it)' };
  if (tf.status === 'checked' && !dryRun) return { target, platform: 'testflight', status: 'missing', durable: false, why: tf.reason };
  const durable = tf.status === 'assigned' ? true : (dryRun && tf.status === 'checked' ? null : false);
  return { target, platform: 'testflight', status: tf.status, durable, why: tf.reason ?? null, ...(tf.build != null ? { build: String(tf.build) } : {}), ...(tf.proof ? { proof: tf.proof } : {}) };
}

const satisfied = (target, dryRun) => (dryRun ? target.status === 'checked' : (target.status === 'installed' || target.status === 'assigned' || (target.status === 'pending' && target.durable === true)));

// The command that pays one owed target.
function owedCommand(target, { repo, slug, run, runRed, bumped, iosLane, dryRun, latestUrl }) {
  const rerun = run?.id ? `gh run rerun ${run.id} --repo ${repo} --failed` : null;
  const ship = iosLane === 'skip-metered' && (target.platform === 'ios' || target.platform === 'testflight') ? 'mise run ship --metered allow' : 'mise run ship';
  if (target.catchupFailed) return catchupCommand(target.platform, `retry ${slug} ${target.platform}`);
  if (target.catchupOff) return catchupCommand(target.platform, 'mode live');
  if (target.unread && latestUrl) return `curl -fsS ${latestUrl}`;
  if (dryRun) return ship;
  if ((target.status === 'failed' || target.unpublished || target.status === 'uploaded') && runRed && bumped && rerun) return rerun;
  return ship;
}

export function completionOf({
  policy, repo, slug, store = false, dryRun = false, platform = 'both', iosLane = 'run', catchup = {}, deliveries = [], testflight = null,
  latest = null, latestUnread = false, version = null, androidCode = null, iosBuild = null, failure = null, bumped = false, run = {}, required: givenRequired = null, commit = null,
  play = null,
}) {
  const app = policy.apps[repo] ?? null;
  const baseline = requiredTargets(policy, app ?? { lanes: [] }, { store });
  // Gate receipts can add a caller's optional TestFlight target, never erase policy requirements.
  const required = Object.fromEntries(Object.entries(baseline).map(([name, owes]) => [name, owes || givenRequired?.[name] === true]));
  const runRed = Boolean(failure);
  const device = platformName => {
    const excluded = platform !== 'both' && platform !== platformName;
    if (excluded || (platformName === 'ios' && iosLane !== 'run')) {
      const reason = excluded ? `--platform ${platform} left the ${platformName} lane out` : iosSkips[iosLane] ?? `the iOS lane did not run (${iosLane})`;
      return { status: 'skipped', reason };
    }
    return deliveries.find(item => item.platform === platformName && item.device !== 'TestFlight') ?? null;
  };
  const targets = [];
  const strictDevices = policy.completion.required.devices === 'lanes';
  if (required.android) targets.push(deviceTarget({ platform: 'android', delivery: device('android'), dryRun, latest, latestUnread, version, androidCode, iosBuild, catchup, runRed, strictDevices }));
  if (required.ios) targets.push(deviceTarget({ platform: 'ios', delivery: device('ios'), dryRun, latest, latestUnread, version, androidCode, iosBuild, catchup, runRed, strictDevices }));
  if (required.testflight) {
    const excluded = platform !== 'both' && platform !== 'ios';
    const reason = excluded ? `--platform ${platform} left the iOS lane, and TestFlight with it, out` : iosSkips[iosLane] ?? `the iOS lane did not run (${iosLane})`;
    const tf = excluded || iosLane !== 'run' ? { status: 'skipped', reason } : (dryRun && strictDevices && testflight?.status === 'checked' && !(testflight.proof && /^[0-9a-f]{64}$/.test(testflight.proof.sha256 ?? '') && /^[1-9]\d*$/.test(String(testflight.proof.build ?? '')) && testflight.proof.build === String(testflight.build) && typeof testflight.proof.signer === 'string' && testflight.proof.signer.length > 0 && Boolean(testflight.proof.profile)) ? { status: 'skipped', reason: 'dry run did not prove a signed exact-build Store IPA' } : testflight);
    targets.push(testflightTarget({ tf, dryRun, platform }));
  }

  const emptyStrict = strictCompletion(policy) && targets.length === 0;
  const blocked = runRed && failure.job === 'gate' && /HUB_GATE_REFUSED lane_unavailable/.test(failure.reason ?? '');
  const red = runRed || targets.some(target => target.status === 'failed');
  const verdict = red ? 'RED' : !emptyStrict && targets.every(target => satisfied(target, dryRun)) ? 'COMPLETE' : 'INCOMPLETE';
  const context = { repo, slug: slug ?? app?.slug ?? null, run, runRed, bumped, iosLane, dryRun };
  context.latestUrl = context.slug ? `${policy.delivery.s3.public}/${context.slug}/latest.json` : null;
  const owed = targets.filter(target => !satisfied(target, dryRun)).map(target => ({ target: target.target, status: target.status, why: target.why, command: owedCommand(target, context) }));
  if (emptyStrict) owed.push({ target: 'policy', status: 'missing', why: 'strict completion selected no targets for this app; check the policy and store manifest', command: 'mise run conformance' });
  // A red run that spent its version owes its rerun even when every target is otherwise fine (a deliver step failed).
  // MOBI-79: Play already holds this code or a higher one. A rerun of this run meets the same maximum, so the Play debt is
  // its own entry, owed alongside any other target and whichever failure the run reports first (an ios-export failure
  // can outrank it): a new version deployed with --play (ship never uploads to Play), or, when Play already holds this
  // run's exact bytes, a look at the track in Play Console. The android-play receipt's typed `play` says so; the failure
  // reason's prefix is the fallback when that receipt did not arrive.
  const failureBlocked = runRed && /^HUB_PLAY_CODE_BLOCKED /.test(failure.reason ?? '');
  const playBlocked = play?.state === 'blocked_by_existing_code' ? play : (failureBlocked ? {} : null);
  const runOwed = owed.length === 0;
  if (playBlocked && bumped && !dryRun) {
    const why = failureBlocked ? failure.reason : `HUB_PLAY_CODE_BLOCKED ${playBlocked.package ?? ''} versionCode ${playBlocked.planned_code ?? '?'} is not above the Console maximum ${playBlocked.console_max ?? '?'} (${playBlocked.relation ?? '?'})`;
    owed.push({ target: 'Play', status: 'blocked', why, command: playBlocked.same_bundle ? `confirm the ${playBlocked.track ?? 'requested'} track releases versionCode ${playBlocked.planned_code} in Play Console` : PLAY_REDEPLOY });
  }
  if (runRed && bumped && runOwed && run?.id && !failureBlocked) owed.push({ target: 'run', status: 'failed', why: `${failure.job} failed at ${failure.stage}: ${failure.reason}`, command: `gh run rerun ${run.id} --repo ${repo} --failed` });
  if (runRed && !bumped && owed.length === 0) owed.push({ target: 'run', status: 'failed', why: `${failure.job} failed at ${failure.stage} before the bump (nothing was spent): ${failure.reason}`, command: blocked ? (iosLane === 'skip-metered' ? 'mise run ship --metered allow' : 'mise run ship') : 'mise run ship' });
  const clean = targets.map(({ catchupFailed: _a, catchupOff: _b, unpublished: _c, unread: _d, ...rest }) => rest);
  const result = {
    schema: 1, verdict, dry_run: dryRun, repo, slug: context.slug, version, android_code: androidCode === null || androidCode === undefined || androidCode === '' ? null : String(androidCode), ios_build: iosBuild || null,
    commit: commit || null, run: { id: run?.id ?? null, attempt: run?.attempt ?? null, url: run?.url ?? null }, platform, ios_lane: iosLane, bumped: Boolean(bumped), blocked,
    failure: failure ? { job: failure.job, stage: failure.stage, reason: failure.reason } : null,
    required: Object.entries(required).filter(([, owes]) => owes).map(([name]) => ({ android: 'S26', ios: 'iPad', testflight: 'TestFlight' }[name])),
    reruns: policy.completion.reruns,
    targets: clean, owed,
    ...(play?.state === 'superseded' ? { play: { state: play.state, uploaded: false, package: play.package, track: play.track, planned_code: play.planned_code, superseding_code: play.superseding_code, evidence: play.evidence } } : {}),
  };
  result.summary = completionSummary(result);
  return result;
}

// One line: the version, then each required target's state, then what is owed.
export function completionSummary(completion) {
  const label = `${completion.slug ?? completion.repo} ${completion.version ?? '?'}${completion.android_code ? ` (${completion.android_code})` : ''}`;
  const parts = completion.targets.map(target => `${target.target} ${target.status}${target.status === 'pending' ? (target.durable ? ' (durable)' : ' (not durable)') : ''}`);
  if (completion.play?.state === 'superseded') parts.push(`Play ${completion.play.planned_code} not uploaded (superseded by ${completion.play.superseding_code} on ${completion.play.track})`);
  const owed = completion.owed.map(item => `${item.target}: ${item.command}`);
  return `${label}: ${parts.join(', ') || 'no required targets'}${owed.length > 0 ? `; owed ${owed.join('; ')}` : ''}`;
}
