// One Bloodbank event per deploy run attempt: bloodbank.project.deployment.completed or .failed, sent by the final
// announce job with bb-emit (NATS on big-chungus). The outcome comes from the jobs' own results (needs.<job>.result);
// the receipts add detail, so a job that timed out or was cancelled still turns into a failed delivery. A dry run
// builds the would-be event and holds it to the schema with `bb-emit --check`, and never sends it: the schema has no
// dry-run flag, and ntfy would push a deploy that did not happen.
//
// v1.1: every delivery has a status. installed (read back in this run), pending (built, checked and published, the
// device was away: a catch-up installs it later), skipped (not built: the Mac offline or over its data budget, or
// --platform narrowed it) or failed. Only a failed delivery, or a failed plan, build or deliver, makes the event
// .failed. The event carries download links (data.links) for the notification and data.trigger: deploy.
//
// "Re-run failed jobs" re-runs announce too, so one deploy can send .failed (attempt 1) and then .completed
// (attempt 2). Both carry the same correlation (UUIDv5 of repo and run id) and data.run.attempt.
//
// v1.1.3: a lane that reached its device keeps that device's real status (installed, pending) when a later step of
// its job failed (the Release, Play, TestFlight, a receipt upload): the run is .failed at stage deliver, the device is
// not. A lane that succeeded without a receipt announce can read is failed ("receipt missing"), never a quiet
// pending. A Mac job that no runner ever picked up (the Mac went away after the gate) makes the iPad skipped. The
// install buttons carry the download's size.
//
// v1.3 (TOWE-76): a run that owes TestFlight (the gate derives it for a store app) carries it as a third delivery,
// device "TestFlight": installed once uploaded and assigned to Owner Testing, failed, skipped with the iOS lane, or
// pending in a dry run (checked, never uploaded). lib/completion.mjs turns the same facts into the completion verdict.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isCredentialVariable, withoutCredentials } from './config.mjs';
import { attempt } from './exec.mjs';
import { megabytes } from './pages.mjs';
import { publicReason } from './receipt.mjs';

const urlNamespace = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

export function uuidv5(name, namespace = urlNamespace) {
  const space = Buffer.from(namespace.replaceAll('-', ''), 'hex');
  const hash = createHash('sha1').update(Buffer.concat([space, Buffer.from(name, 'utf8')])).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const correlationFor = env => uuidv5(`mobile-deploy:${env.GITHUB_REPOSITORY ?? 'local'}:${env.GITHUB_RUN_ID ?? '0'}`);

// Bloodbank refuses workstation paths anywhere in a project payload; a reason keeps its words, not its paths.
export function sanitizeReason(text, fallback = 'the job stopped') {
  const line = String(text ?? '').split('\n').map(part => part.replace(/^::error::/, '').trim()).find(Boolean) ?? fallback;
  return line.replace(/(?<![\w.])\/(?:home|Users|root|tmp|var|etc|opt|srv|mnt|private)\/[^\s)\]'",;]*/g, '<path>').slice(0, 300);
}

export const stages = Object.freeze(['preflight', 'version', 'build', 'install', 'verify', 'deliver']);
export const deliveryStatuses = Object.freeze(['installed', 'pending', 'skipped', 'failed']);

// The lanes an app declares, and the ones this run's platform covers.
export function scopeOf({ platform, manifest }) {
  return { android: platform !== 'ios' && Boolean(manifest.android), ios: platform !== 'android' && Boolean(manifest.ios) };
}

export function targetOf(scope, devices) {
  if (scope.android && scope.ios) return { kind: 'device-set', name: `${devices.android.model ?? devices.android.name} + ${devices.ios.model}`, id: null };
  if (scope.android) return { kind: 'android-device', name: devices.android.model ?? devices.android.name, id: devices.android.serial };
  return { kind: 'ios-device', name: devices.ios.model, id: devices.ios.udid };
}

const ok = result => result === 'success';
const broke = result => result === 'failure' || result === 'cancelled';

function failureOf(job, result, receipt, fallbackStage) {
  return { job, stage: stages.includes(receipt?.stage) ? receipt.stage : fallbackStage, reason: sanitizeReason(publicReason(receipt), `the ${job} job ${result === 'cancelled' ? 'was cancelled or timed out' : 'failed'}`) };
}

export const iosSkipReasons = Object.freeze({
  'skip-offline': 'the Mac was offline, so the iPad build was not made',
  'skip-metered': 'the Mac was on a metered link and the iPad build would have gone over its data budget',
  'skip-lost': 'the Mac went offline after the gate, so the iPad build was not made',
});

// A failure after a lane reached its device: a later step of the job (the Release, Play, TestFlight, an upload).
function laterStepFailure(job, result, receipts) {
  for (const side of [`${job}-release`, `${job}-play`]) {
    const receipt = receipts[side];
    if (receipt?.outcome === 'failure') return { job, stage: 'deliver', reason: sanitizeReason(publicReason(receipt), `the ${side.replace(`${job}-`, '')} step failed`) };
  }
  const own = receipts[job];
  if (own?.outcome === 'failure' && own.stage === 'deliver') return { job, stage: 'deliver', reason: sanitizeReason(publicReason(own), 'a publishing step failed') };
  return { job, stage: 'deliver', reason: `a step after the ${job} lane ${result === 'cancelled' ? 'was cancelled' : 'failed'} (the Release, Play or the receipt upload); the device's delivery stands` };
}

// The deliveries and the outcome, from the job results first and the receipts second. `declared` is every lane the
// app declares; a lane the run's platform leaves out is listed as skipped. `lostMac` names a Mac job that no runner
// ever picked up ({job, reason}), from GitHub's record of the run.
export function deliveriesFrom({ declared, platform = 'both', devices, needs, receipts, version, iosLane = 'run', lostMac = null }) {
  const result = job => needs?.[job]?.result;
  const gateFailure = broke(result('gate')) && failureOf('gate', result('gate'), receipts.gate, 'preflight');
  const preflightLost = lostMac?.job === 'preflight-ios' && broke(result('preflight-ios'));
  const preflightFailure = broke(result('preflight-ios')) && (preflightLost ? { job: 'preflight-ios', stage: 'preflight', reason: sanitizeReason(lostMac.reason) } : failureOf('preflight-ios', result('preflight-ios'), receipts['preflight-ios'], 'preflight'));
  const planFailure = broke(result('plan')) && failureOf('plan', result('plan'), receipts.plan, 'preflight');
  const exportFailure = broke(result('ios-export')) && failureOf('ios-export', result('ios-export'), receipts['ios-export'], 'build');
  // A refused gate, a failed Mac preflight or a failed plan stops every lane.
  const upstream = gateFailure || preflightFailure || planFailure;
  const lane = (name, job, device) => {
    const receipt = receipts[job];
    const from = receipt?.delivery ?? {};
    const base = {
      platform: name, target: device.model ?? device.name, device: device.name ?? (name === 'android' ? 'S26' : 'iPad'),
      version: from.version ?? version, build: from.build === undefined || from.build === null ? null : String(from.build), sha256: from.sha256 ?? null, verified: false,
    };
    if (platform !== 'both' && platform !== name) return { delivery: { ...base, status: 'skipped', reason: `--platform ${platform}` } };
    if (name === 'ios' && iosSkipReasons[iosLane] && !gateFailure) return { delivery: { ...base, status: 'skipped', reason: iosSkipReasons[iosLane] } };
    if (name === 'ios' && lostMac?.job === 'ios' && !receipt && broke(result(job))) return { delivery: { ...base, status: 'skipped', reason: sanitizeReason(lostMac.reason) } };
    const outcome = result(job);
    if (name === 'android' && from.status === 'crashed') {
      const failure = { job, stage: 'verify', reason: sanitizeReason(from.reason, 'Android launch crashed') };
      return { delivery: { ...base, status: 'failed', stage: failure.stage, reason: failure.reason }, failure };
    }
    // The lane reached its device: its receipt is a success, or it failed only at a publishing step (stage deliver).
    const reached = receipt?.outcome === 'success' || (receipt?.outcome === 'failure' && receipt.stage === 'deliver');
    if (ok(outcome) && !receipt) {
      const failure = { job, stage: 'deliver', reason: `the ${job} job succeeded but its receipt is missing (the artifact did not download); the device's state is unknown` };
      return { delivery: { ...base, status: 'failed', stage: failure.stage, reason: failure.reason }, failure };
    }
    if (ok(outcome) || (broke(outcome) && reached)) {
      const status = deliveryStatuses.includes(from.status) ? from.status : (from.verified === true ? 'installed' : 'pending');
      const delivery = { ...base, status, verified: status === 'installed' };
      if (from.reason && status !== 'installed') delivery.reason = sanitizeReason(from.reason);
      if (status === 'failed' && from.stage) delivery.stage = from.stage;
      if (status === 'installed') delivery.by = 'deploy';
      const failure = broke(outcome) ? laterStepFailure(job, outcome, receipts) : (status === 'failed' ? { job, stage: stages.includes(receipt?.stage) ? receipt.stage : 'install', reason: sanitizeReason(from.reason ?? publicReason(receipt), `the ${name === 'android' ? 'S26' : 'iPad'} refused the build`) } : null);
      return failure ? { delivery, failure } : { delivery };
    }
    let failure;
    if (broke(outcome)) failure = failureOf(job, outcome, receipt, 'install');
    else failure = (name === 'ios' && exportFailure) || upstream || { job, stage: 'preflight', reason: `the ${job} job did not run` };
    return { delivery: { ...base, status: 'failed', stage: failure.stage, reason: failure.reason }, failure };
  };
  const lanes = [
    ...(declared.android ? [lane('android', 'android', devices.android)] : []),
    ...(declared.ios ? [lane('ios', 'ios', devices.ios)] : []),
  ];
  const deliverFailure = ['deliver', 'deliver-android', 'deliver-ios'].map(job => broke(result(job)) && failureOf(job, result(job), receipts[job], 'deliver')).find(Boolean) || null;
  const failure = upstream || exportFailure || lanes.find(entry => entry.failure)?.failure || deliverFailure || null;
  return { deliveries: lanes.map(entry => entry.delivery), failure };
}

// "Install APK (74.7 MB)": the size rides in the label (at most 32 characters), so a phone on cellular sees it before
// the tap, whatever the notifier does.
const sized = (label, bytes) => (Number.isSafeInteger(bytes) && bytes > 0 ? `${label} (${megabytes(bytes)})` : label);

// G1: what the notification can offer, from what deliver published.
export function linksFor({ type, published, runUrl, deliveries, trigger = 'deploy' }) {
  const links = [];
  const ipad = deliveries.find(item => item.platform === 'ios');
  if (type.endsWith('.completed')) {
    if (trigger === 'deploy') {
      if (published?.apk) links.push({ rel: 'apk', label: sized('Install APK', published.apk_bytes), url: published.apk });
      if (published?.ota && ipad?.status !== 'installed') links.push({ rel: 'ota', label: sized('Install on iPad', published.ipa_bytes), url: published.ota });
    }
    if (published?.page) links.push({ rel: 'page', label: 'Builds', url: published.page });
    if (runUrl && trigger === 'deploy') links.push({ rel: 'run', label: 'Run', url: runUrl });
  } else {
    if (runUrl) links.push({ rel: 'run', label: trigger === 'deploy' ? 'Open run' : 'Run', url: runUrl });
    if (published?.page && (published.apk || published.ota || published.any)) links.push({ rel: 'page', label: 'Builds', url: published.page });
  }
  return links.filter(link => /^(https|itms-services):\/\/[^\s"<>]+$/.test(link.url) && link.url.length <= 600).slice(0, 6);
}

const statusPhrase = delivery => (delivery.device === 'TestFlight' && delivery.status === 'installed' ? 'assigned' : delivery.status);

// G2: one line that works on its own, at most 200 characters.
export function summaryOf({ name, version, androidCode, commit, deliveries, verified, failure }) {
  const label = `${name} ${version}${androidCode ? ` (${androidCode})` : ''}`;
  const devices = deliveries.map(item => `${item.device} ${statusPhrase(item)}`).join(', ');
  const line = failure
    ? `${label} deploy failed at ${failure.stage}: ${failure.reason}${devices ? `; ${devices}` : ''}`
    : `${label} ${String(commit).slice(0, 7)}: ${devices}, verified=${verified}`;
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

export function deploymentEvent({ project, declared, platform = 'both', devices, needs, receipts, version, androidCode, commit, iosLane = 'run', published = null, env = process.env, now = new Date(), extras = [], lostMac = null, extraDeliveries = [] }) {
  const lanes = deliveriesFrom({ declared, platform, devices, needs, receipts, version, iosLane, lostMac });
  const { failure } = lanes;
  const deliveries = [...lanes.deliveries, ...extraDeliveries].slice(0, 8);
  const scope = { android: deliveries.some(item => item.platform === 'android'), ios: deliveries.some(item => item.platform === 'ios') };
  const built = { android: declared.android && (platform === 'both' || platform === 'android'), ios: declared.ios && (platform === 'both' || platform === 'ios') };
  const target = targetOf(scope.android || scope.ios ? scope : { android: true, ios: false }, devices);
  const kind = built.android && built.ios ? 'mobile-app' : built.android ? 'android-apk' : 'ios-app';
  const single = built.android !== built.ios ? deliveries.find(item => item.platform === (built.android ? 'android' : 'ios')) : null;
  const inScope = deliveries.filter(item => !(item.status === 'skipped' && /^--platform /.test(item.reason ?? '')));
  const verified = inScope.length > 0 && inScope.every(item => item.status === 'installed');
  const runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null;
  const data = {
    schema_version: 1,
    summary: '',
    project: { slug: project.slug, name: project.name },
    artifact: { kind, name: project.name, version, version_code: androidCode ? Number(androidCode) : null, commit, dirty: false, variant: 'debug', sha256: single?.sha256 ?? null },
    target,
    deliveries,
    run: { id: String(env.GITHUB_RUN_ID ?? '0'), attempt: Number(env.GITHUB_RUN_ATTEMPT ?? 1), url: runUrl, hub_ref: env.HUB_REF || null },
    trigger: 'deploy',
  };
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const type = failure ? 'bloodbank.project.deployment.failed' : 'bloodbank.project.deployment.completed';
  const links = linksFor({ type, published, runUrl, deliveries });
  if (links.length > 0) data.links = links;
  data.summary = summaryOf({ name: project.name, version, androidCode, commit, deliveries, verified, failure });
  if (extras.length > 0 && !failure) data.summary = `${data.summary} + ${extras.join(' + ')}`.slice(0, 200);
  if (failure) {
    Object.assign(data, { stage: failure.stage, reason: failure.reason, failed_at: stamp });
    return { type, data, failure };
  }
  Object.assign(data, { verified, deployed_at: stamp });
  return { type, data, failure: null };
}

export const bbEmitPath = (env = process.env, home = homedir()) => env.HUB_BB_EMIT || join(home, '.local/bin/bb-emit');

// bb-emit is a python script; run it with the system interpreter so a mise shim in the app checkout cannot break it.
function command(bin) {
  let first = '';
  try { first = readFileSync(bin, 'utf8').split('\n', 1)[0]; } catch { /* reported by the caller */ }
  return /python/.test(first) && existsSync('/usr/bin/python3') ? ['/usr/bin/python3', [bin]] : [bin, []];
}

// `kind` (reply), `causation` and `printIds` are the MOBI-60 enroll consumer's: a reply names the command that caused it, and --print-ids
// prints the published envelope's ids as one JSON line (`emittedIds` reads it back). Absent, the argv is exactly the deploy's.
// `id` fixes an event's envelope id (bb-emit --id) and `ack` publishes through JetStream and waits for its PubAck (bb-emit --ack, with the id
// as Nats-Msg-Id); both are MOBI-60's, and absent they leave the argv as it was.
export function emitArgs({ type, correlation, check, producer = 'mobile-deploy-hub', kind, causation, printIds = false, id, ack = false }) {
  return ['--type', type, ...(kind ? ['--kind', kind] : []), '--source', 'urn:33god:service:mobile-deploy-hub', '--producer', producer, '--service', 'mobile-deploy-hub', '--correlation', correlation,
    ...(causation ? ['--causation', causation] : []), ...(id ? ['--id', id] : []), ...(printIds ? ['--print-ids'] : []), ...(ack && !check ? ['--ack'] : []), check ? '--check' : '--strict'];
}

// The ids line bb-emit --print-ids printed ({id, type, subject, correlationid, ...}), or null when there is none.
export function emittedIds(detail) {
  for (const line of String(detail ?? '').split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try { const ids = JSON.parse(line); if (typeof ids?.id === 'string') return ids; } catch { /* not the ids line */ }
  }
  return null;
}

// `knownNotSent` marks a failure that certainly put nothing on the bus: there was no bb-emit to run, or the bus refused the connection.
// A sender that keeps a durable record of the send (the catch-up) may then send again. A timeout or a dropped connection stays unknown.
const notSent = error => Object.assign(error, { knownNotSent: true });

// --check holds the envelope to its JSON Schema and publishes nothing; --strict publishes and fails on a dead bus.
// producer: mobile-deploy-hub for a deploy, mobile-deploy-hub-catchup for a catch-up install (G3).
export function bbEmit({ type, data, correlation, check, env = process.env, home = homedir(), runner = attempt, producer, kind, causation, printIds, id, ack }) {
  const bin = bbEmitPath(env, home);
  if (!existsSync(bin)) throw notSent(new Error(`bb-emit is not installed at ${bin}`));
  const [program, prefix] = command(bin);
  const clean = {};
  for (const [name, value] of Object.entries(env)) if (!isCredentialVariable(name)) clean[name] = value;
  const result = runner(program, [...prefix, ...emitArgs({ type, correlation, check, producer, kind, causation, printIds, id, ack })], { env: clean, input: JSON.stringify(data), timeout: 30_000 });
  const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  if (result.timedOut) throw new Error(`bb-emit ${check ? '--check' : '--strict'} timed out`);
  if (!result.ok) {
    const error = new Error(`bb-emit ${check ? '--check' : '--strict'} refused the ${type} event:\n${detail.split('\n').slice(-6).join('\n')}`);
    throw /^bb-emit: publish FAILED \(\[Errno 111\] /m.test(detail) ? notSent(error) : error;
  }
  return detail;
}

// Where bb-emit really lives (it is a symlink into the bloodbank checkout), and whether the files that decide what
// it accepts are committed there. bb-emit validates against that working tree, so an uncommitted schema edit
// would let a deploy pass a contract nobody can reproduce.
export const contractPaths = Object.freeze(['bin/bb-emit', 'schemas/_common', 'schemas/bloodbank/project', 'services/agent-hooks/core']);

export function bloodbankTree({ env = process.env, home = homedir(), runner = attempt } = {}) {
  const bin = bbEmitPath(env, home);
  let real;
  try { real = realpathSync(bin); } catch { return { root: null, commit: null, dirty: null }; }
  const root = basename(dirname(real)) === 'bin' ? dirname(dirname(real)) : dirname(real);
  // git runs in a checkout this run does not own: it gets no job credential (PLAY_TOKEN, the OIDC request pair, tokens).
  const gitEnv = withoutCredentials(env);
  const head = runner('git', ['-C', root, 'rev-parse', 'HEAD'], { env: gitEnv, timeout: 15_000 });
  if (!head.ok) return { root, commit: null, dirty: null };
  const status = runner('git', ['-C', root, 'status', '--porcelain', '--', ...contractPaths], { env: gitEnv, timeout: 15_000 });
  return { root, commit: head.stdout.trim(), dirty: status.ok ? status.stdout.split('\n').map(line => line.slice(3).trim()).filter(Boolean) : null };
}
