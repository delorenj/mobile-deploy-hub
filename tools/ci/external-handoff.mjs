// External workflow evidence. All ticket bytes are carried in authenticated
// GitHub job-step metadata, never obtained from a storage object or sidecar.
import { handoffIdentity } from './lib/private-handoff.mjs';
import { consumeReceipts } from './workflow-handoff.mjs';
import { callerHash } from './lib/caller.mjs';
import { createHash } from 'node:crypto';
import { parsePolicy, requiredTargets, strictCompletion } from './lib/policy.mjs';
import { parseManifest } from './lib/manifest.mjs';

const fail = why => { throw new Error(`external handoff: ${why}`); };
const repoPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const markerPrefix = 'HUB-EVIDENCE-1:';
const runPattern = /^[1-9][0-9]{0,19}$/;
const sha = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const chunkSize = 120, maxChunks = 12;
const workflowBase = 'delorenj/mobile-deploy-hub/.github/workflows/mobile-deploy.yml';
const workflowRef = ref => typeof ref?.path === 'string' &&
  [`${workflowBase}@v1`, `${workflowBase}@refs/tags/v1`, workflowBase].includes(ref.path) &&
  (ref.ref === undefined || ['v1', 'refs/tags/v1'].includes(ref.ref));
const callerPath = path => typeof path === 'string' &&
  (path === '.github/workflows/deploy.yml' || /^\.github\/workflows\/deploy\.yml@refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(path));

// A bounded series keeps individual names short. Index and count are fixed-width
// and authenticated along with every byte of the ticket.
export function markerChunks(ticket) {
  const id = handoffIdentity(ticket?.identity);
  if (Object.keys(ticket).sort().join(',') !== 'identity,sha256' || !digest.test(ticket.sha256 ?? '')) fail('invalid ticket');
  const encoded = Buffer.from(JSON.stringify({ identity: id, sha256: ticket.sha256 })).toString('base64url');
  const count = Math.ceil(encoded.length / chunkSize);
  if (count < 1 || count > maxChunks) fail('ticket too large');
  return Array.from({ length: count }, (_, i) => `${markerPrefix}${String(i + 1).padStart(2, '0')}:${String(count).padStart(2, '0')}:${encoded.slice(i * chunkSize, (i + 1) * chunkSize)}`);
}

function ticketFromSteps(steps) {
  const entries = steps.filter(step => typeof step?.name === 'string' && step.name.startsWith(markerPrefix));
  if (!entries.length || entries.length > maxChunks) fail('marker missing or duplicated');
  const parts = [];
  let count;
  for (const step of entries) {
    if (step.status !== 'completed' || step.conclusion !== 'success') fail('marker incomplete');
    const match = /^HUB-EVIDENCE-1:(\d{2}):(\d{2}):([A-Za-z0-9_-]{1,120})$/.exec(step.name);
    if (!match) fail('invalid marker');
    const index = Number(match[1]), n = Number(match[2]);
    if (n < 1 || n > maxChunks || index < 1 || index > n || (count !== undefined && count !== n) || parts[index - 1] !== undefined) fail('invalid marker sequence');
    count = n; parts[index - 1] = match[3];
  }
  if (entries.length !== count || Array.from({ length: count }, (_, i) => parts[i]).some(part => !part)) fail('missing marker chunk');
  const encoded = parts.join('');
  let ticket;
  try { const raw = Buffer.from(encoded, 'base64url'); if (raw.toString('base64url') !== encoded) throw Error(); ticket = JSON.parse(raw); } catch { fail('invalid marker ticket'); }
  const canonical = markerChunks(ticket);
  if (canonical.length !== count || canonical.some((name, i) => name !== `${markerPrefix}${String(i + 1).padStart(2, '0')}:${String(count).padStart(2, '0')}:${parts[i]}`)) fail('noncanonical marker ticket');
  return ticket;
}

async function jobsForAttempt(base, attempt, getJson) {
  let jobs = [], total;
  for (let page = 1; page <= 100; page++) {
    const result = await getJson(`${base}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
    if (!result || !Number.isSafeInteger(result.total_count) || result.total_count < 0 || !Array.isArray(result.jobs) ||
        result.jobs.length > 100 || (total !== undefined && total !== result.total_count)) fail('invalid jobs page');
    total = result.total_count; jobs.push(...result.jobs);
    if (jobs.length > total || (!result.jobs.length && jobs.length !== total)) fail('incomplete jobs');
    if (jobs.length === total) break;
  }
  if (jobs.length !== total || jobs.some(x => !Number.isSafeInteger(x?.id) || x.id < 1) ||
      new Set(jobs.map(x => x.id)).size !== jobs.length) fail('invalid or duplicate jobs');
  return jobs;
}

// GitHub can project a retained successful job with a new job id and the current
// run_attempt. Prove the ticket against the producer attempt's own API view and
// every intervening projection, including identical execution times and ticket.
async function authenticateProducer({ base, repo, run, attempt, job, producer, ticket, info, getJson }) {
  const origin = handoffIdentity(ticket.identity).attempt;
  if (origin > attempt || attempt - origin > 100) fail('producer attempt mismatch');
  const validJob = (entry, projection) => String(entry?.run_id) === String(run) &&
    Number.isSafeInteger(entry.run_attempt) && entry.run_attempt >= origin && entry.run_attempt <= projection &&
    entry.head_sha === info.head_sha && entry.status === 'completed' && Array.isArray(entry.steps);
  if (!validJob(producer, attempt)) fail('producer identity mismatch');
  if (origin === attempt) {
    if (producer.run_attempt !== attempt) fail('producer attempt mismatch');
    return;
  }
  const started = producer.started_at, completed = producer.completed_at;
  if (typeof started !== 'string' || typeof completed !== 'string' || !Number.isFinite(Date.parse(started)) ||
      !Number.isFinite(Date.parse(completed)) || Date.parse(completed) < Date.parse(started)) fail('producer execution times missing');
  for (let n = origin; n <= attempt; n++) {
    let entry = producer;
    if (n !== attempt) {
      const historic = await getJson(`${base}/attempts/${n}`);
      if (String(historic?.id) !== String(run) || historic.run_attempt !== n || historic.repository?.full_name !== repo ||
          historic.event !== 'workflow_dispatch' || !callerPath(historic.path) || historic.head_sha !== info.head_sha ||
          historic.status !== 'completed' || !Array.isArray(historic.referenced_workflows) ||
          historic.referenced_workflows.length !== 1 || !workflowRef(historic.referenced_workflows[0]) ||
          historic.referenced_workflows[0].sha !== info.referenced_workflows[0].sha) fail('historical run identity mismatch');
      const matches = (await jobsForAttempt(base, n, getJson)).filter(x => x.name === `deploy / ${job}`);
      if (matches.length !== 1) fail('historical producer missing or duplicated');
      entry = matches[0];
    }
    if (!validJob(entry, n) || (n === origin && entry.run_attempt !== origin) ||
        entry.started_at !== started || entry.completed_at !== completed || entry.conclusion !== producer.conclusion ||
        JSON.stringify(ticketFromSteps(entry.steps)) !== JSON.stringify(ticket)) fail('historical producer mismatch');
  }
}

// getJson and getText are authenticated GitHub API reads, with getText returning
// the exact raw file bytes decoded as UTF-8 (not a working-tree checkout).
// The plan's own authenticated job markers provide the independent build
// binding; an announce ticket is never allowed to assert its own expected build.
export async function deriveExternalExpected({ repo, run, attempt, job, getJson, getText, includeCompletion = false }) {
  if (!repoPattern.test(repo ?? '') || !runPattern.test(String(run ?? '')) || !Number.isSafeInteger(attempt) || attempt < 1 ||
      !['announce', 'plan', 'android', 'play-listing', 'play-readback'].includes(job) || typeof getJson !== 'function' || typeof getText !== 'function') fail('invalid request');
  const base = `repos/${repo}/actions/runs/${run}`;
  const info = await getJson(`${base}/attempts/${attempt}`);
  if (String(info?.id) !== String(run) || info.run_attempt !== attempt || info.repository?.full_name !== repo ||
      info.event !== 'workflow_dispatch' || !callerPath(info.path) || !sha.test(info.head_sha ?? '') || info.status !== 'completed') fail('run identity mismatch');
  const refs = info.referenced_workflows;
  if (!Array.isArray(refs) || refs.length !== 1 || !workflowRef(refs[0]) || !sha.test(refs[0].sha ?? '')) fail('reusable workflow identity mismatch');
  const workflowSha = refs[0].sha;
  const workflow = await getText(`repos/delorenj/mobile-deploy-hub/contents/.github/workflows/mobile-deploy.yml?ref=${workflowSha}`);
  if (typeof workflow !== 'string' || Buffer.byteLength(workflow) > 1024 * 1024) fail('invalid workflow source');
  // A full-line YAML comment is not a step: the workflow's own header names the pin pattern in prose (v1.2.108 read
  // every real run as 'ambiguous' because of it).
  const code = workflow.split('\n').filter(line => !/^[ \t]*#/.test(line)).join('\n');
  const pins = [...code.matchAll(/^[ \t]*(?:-[ \t]+)?uses:[ \t]*delorenj\/mobile-deploy-hub\/actions\/hub@(v\d+\.\d+\.\d+)[ \t]*$/gm)].map(m => m[1]);
  if (!pins.length || new Set(pins).size !== 1 ||
      (code.match(/delorenj\/mobile-deploy-hub\/actions\/hub@/g) ?? []).length !== pins.length) fail('ambiguous hub action pin');
  const hubRef = pins[0];
  const commit = await getJson(`repos/delorenj/mobile-deploy-hub/commits/${hubRef}`);
  if (!sha.test(commit?.sha ?? '')) fail('invalid hub action commit');
  const policyText = await getText(`repos/delorenj/mobile-deploy-hub/contents/tools/ci/policy.json?ref=${commit.sha}`);
  if (typeof policyText !== 'string' || Buffer.byteLength(policyText) > 1024 * 1024) fail('invalid policy source');
  let policy;
  try { policy = JSON.parse(policyText); } catch { fail('invalid policy JSON'); }
  const policyDigest = createHash('sha256').update(policyText).digest('hex');
  const caller = await getText(`repos/${repo}/contents/.github/workflows/deploy.yml?ref=${info.head_sha}`);
  if (typeof caller !== 'string' || Buffer.byteLength(caller) > 1024 * 1024 ||
      policy?.callers?.workflow !== '.github/workflows/deploy.yml' || !Array.isArray(policy?.callers?.accept) ||
      !policy.callers.accept.includes(callerHash(caller))) fail('caller not accepted at dispatch');
  let build = info.head_sha, version = 'nonbuild', completionContext;
  if (job === 'announce' || job === 'plan' || job === 'android') {
    const all = await jobsForAttempt(base, attempt, getJson);
    if (includeCompletion) {
      if ((workflow.match(/HUB-CONTEXT-1:/g) ?? []).length !== 1 || !workflow.includes("HUB-CONTEXT-1:${{ inputs.platform }}:${{ inputs.dry_run }}:${{ inputs.testflight }}:${{ inputs.android_channel }}:${{ steps.hub.outputs.ios_lane }}")) fail('workflow lacks trusted gate context');
      const gates = all.filter(x => x.name === 'deploy / gate');
      if (gates.length !== 1) fail('gate job missing or duplicated');
      const gate = gates[0];
      if (String(gate.run_id) !== String(run) || !Number.isSafeInteger(gate.run_attempt) || gate.run_attempt < 1 || gate.run_attempt > attempt || gate.head_sha !== info.head_sha || gate.status !== 'completed' || !['success', 'failure', 'cancelled'].includes(gate.conclusion) || !Array.isArray(gate.steps)) fail('gate identity mismatch');
      const markers = gate.steps.filter(s => typeof s.name === 'string' && s.name.startsWith('HUB-CONTEXT-1:'));
      if (markers.length !== 1 || markers[0].status !== 'completed' || markers[0].conclusion !== 'success') fail('gate context missing or incomplete');
      const match = /^HUB-CONTEXT-1:(both|android|ios):(true|false):(true|false):([A-Za-z0-9_-]{1,32}):(run|skip-offline|skip-metered|skip-lost|skip-platform|)$/.exec(markers[0].name);
      if (!match) fail('invalid gate context');
      const [, platform, dry, requested, channel, iosLane] = match;
      const verifiedPolicy = parsePolicy(policyText), app = verifiedPolicy.apps[repo];
      const manifestText = await getText(`repos/${repo}/contents/${verifiedPolicy.callers.manifest}?ref=${info.head_sha}`);
      if (typeof manifestText !== 'string' || Buffer.byteLength(manifestText) > 1024 * 1024) fail('invalid manifest source');
      const manifest = parseManifest(manifestText);
      if (!app || manifest.project.slug !== app.slug || app.lanes.some(lane => !manifest[lane])) fail('manifest policy mismatch');
      const required = requiredTargets(verifiedPolicy, app, { store: Boolean(manifest.ios?.store) });
      if (verifiedPolicy.completion.required.testflight === 'never' && requested === 'true' && app.lanes.includes('ios') && platform !== 'android' && iosLane === 'run') required.testflight = true;
      completionContext = { platform, dry_run: dry === 'true', channel, ios_lane: iosLane, strict: strictCompletion(verifiedPolicy), expected: Object.entries(required).filter(([, v]) => v).map(([k]) => ({ android: 'S26', ios: 'iPad', testflight: 'TestFlight' }[k])) };
    }
    const plans = all.filter(x => x.name === 'deploy / plan');
    if (plans.length !== 1) fail('plan job missing or duplicated');
    const plan = plans[0];
    if (String(plan.run_id) !== String(run) || !Number.isSafeInteger(plan.run_attempt) || plan.run_attempt < 1 ||
        plan.run_attempt > attempt || plan.head_sha !== info.head_sha || plan.status !== 'completed' ||
        !['success', 'failure', 'skipped', 'cancelled'].includes(plan.conclusion) || !Array.isArray(plan.steps)) fail('plan job identity mismatch');
    if (plan.conclusion === 'success') {
      const planTicket = ticketFromSteps(plan.steps), planId = handoffIdentity(planTicket.identity);
      if (planId.repo !== repo || planId.run !== String(run) ||
          planId.handoff !== 'plan-out' || planId.lane !== 'plan' || planId.dispatch_sha !== info.head_sha ||
          planId.hub_ref !== hubRef || planId.hub_sha !== commit.sha || planId.policy_sha256 !== policyDigest ||
          planId.version === 'preplan-failure' || planId.version === 'preplan') fail('plan marker identity mismatch');
      await authenticateProducer({ base, repo, run, attempt, job: 'plan', producer: plan, ticket: planTicket, info, getJson });
      build = planId.build_sha; version = planId.version;
    } else {
      if (job !== 'announce') fail('successful plan producer required');
      version = 'preplan-failure';
    }
  }
  const result = { repo, run: String(run), currentAttempt: attempt, handoff: job === 'announce' ? 'completion-out' : job === 'plan' ? 'plan-out' : job === 'android' ? 'android-out' : job,
    dispatch_sha: info.head_sha, build_sha: build, hub_ref: hubRef, hub_sha: commit.sha,
    policy_sha256: policyDigest, lane: job, version, workflow_sha: workflowSha };
  if (includeCompletion && job === 'announce') Object.defineProperty(result, 'completionContext', { value: completionContext });
  return result;
}

// getJson must use authenticated GitHub GETs. Caller separately supplies the
// expected dispatch and released workflow SHA from a trusted control plane.
export async function externalTicket({ repo, run, attempt, job, expected, getJson }) {
  if (!repoPattern.test(repo ?? '') || !runPattern.test(String(run ?? '')) || !Number.isSafeInteger(attempt) || attempt < 1 ||
      !['announce', 'plan', 'android', 'play-listing', 'play-readback'].includes(job) || typeof getJson !== 'function') fail('invalid request');
  if (!expected || expected.repo !== repo || expected.run !== String(run) || expected.currentAttempt !== attempt || !sha.test(expected.dispatch_sha ?? '') || !sha.test(expected.hub_sha ?? '') || !sha.test(expected.workflow_sha ?? '')) fail('trusted identity required');
  const base = `repos/${repo}/actions/runs/${run}`;
  const runInfo = await getJson(`${base}/attempts/${attempt}`);
  if (!runInfo || String(runInfo.id) !== String(run) || runInfo.run_attempt !== attempt || runInfo.repository?.full_name !== repo ||
      runInfo.event !== 'workflow_dispatch' || !callerPath(runInfo.path) ||
      runInfo.head_sha !== expected.dispatch_sha || runInfo.status !== 'completed') fail('run identity mismatch');
  const refs = runInfo.referenced_workflows;
  if (!Array.isArray(refs) || refs.length !== 1 || !workflowRef(refs[0]) || refs[0].sha !== expected.workflow_sha) fail('reusable workflow identity mismatch');
  const jobs = await jobsForAttempt(base, attempt, getJson);
  const matching = jobs.filter(entry => entry.name === `deploy / ${job}`);
  if (matching.length !== 1) fail('producer job missing or duplicated');
  const producer = matching[0];
  if (String(producer.run_id) !== String(run) || !Number.isSafeInteger(producer.run_attempt) || producer.run_attempt < 1 || producer.run_attempt > attempt || producer.head_sha !== expected.dispatch_sha || producer.status !== 'completed' || !Array.isArray(producer.steps)) fail('producer identity mismatch');
  const ticket = ticketFromSteps(producer.steps);
  const { currentAttempt, workflow_sha, ...fields } = expected;
  const identity = handoffIdentity(ticket.identity);
  if (Object.keys(fields).length !== 10 || Object.keys(fields).some(key => identity[key] !== fields[key])) fail('ticket identity mismatch');
  await authenticateProducer({ base, repo, run, attempt, job, producer, ticket, info: runInfo, getJson });
  return ticket;
}

export async function readExternalReceipts({ repo, run, attempt, job, expected, getJson, store, directory, required, validate }) {
  const ticket = await externalTicket({ repo, run, attempt, job, expected, getJson });
  const { workflow_sha, ...handoffExpected } = expected;
  return consumeReceipts({ ticket, expected: handoffExpected, store, directory, required, validate });
}

export async function readVerifiedExternalReceipts({ repo, run, attempt, job, getJson, getText, store, directory, required, validate }) {
  const expected = await deriveExternalExpected({ repo, run, attempt, job, getJson, getText });
  return readExternalReceipts({ repo, run, attempt, job, expected, getJson, store, directory, required, validate });
}
