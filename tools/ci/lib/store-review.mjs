// App Store review inspection and the default-denied, existing-build submission core.
// No store mutation is exposed by the hub command. Injected dependencies are for hermetic tests.
import { createHash } from 'node:crypto';
import { ascClient } from './asc.mjs';

const origin = 'https://api.appstoreconnect.apple.com';
const idPattern = /^[A-Za-z0-9-]{1,128}$/;
const fail = message => { throw new Error(`HUB_STORE_REVIEW_REFUSED ${message}`); };
const id = (value, name) => { if (typeof value !== 'string' || !idPattern.test(value)) fail(`invalid ${name}`); return value; };
const attrs = value => value?.attributes ?? {};
const relation = (value, name) => value?.relationships?.[name]?.data;

// This transport never follows redirects or accepts provider pagination outside this exact endpoint.
export function reviewReader({ client = null, fetchImpl = fetch } = {}) {
  // ascClient's get follows redirects and accepts arbitrary URLs. Use its JWT signing only via a separately
  // constructed client with a guarded fetch; reject any method except GET before the request leaves the process.
  const guarded = async (url, init) => {
    const u = new URL(url);
    if (u.origin !== origin || init.method !== 'GET' || !/^\/v1\/(apps|appStoreVersions|builds|appStoreVersionLocalizations|appInfos|appInfoLocalizations|appScreenshotSets|appStoreReviewDetails)(?:\/|$)/.test(u.pathname)) fail('unsafe ASC inspection request');
    return fetchImpl(u, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
  };
  // Dependency injection of a client is for the core test seam only; production uses this guarded client.
  const safe = client === null ? ascClient({ fetchImpl: guarded }) : client;
  return { get: path => safe.get(path) };
}

function productionReader() { return reviewReader({ client: null }); }

async function pages(reader, path) {
  const found = []; const seen = new Set();
  const expected = new URL(path, origin).pathname;
  for (let next = path; next;) {
    const u = new URL(next, origin);
    if (u.origin !== origin || u.pathname !== expected || seen.has(u.href) || seen.size >= 100) fail('invalid or incomplete ASC pagination');
    seen.add(u.href);
    const page = await reader.get(u.href);
    if (!Array.isArray(page?.data)) fail('malformed ASC list');
    found.push(...page.data);
    next = page.links?.next ?? null;
  }
  return found;
}

// Read what can be verified; complete metadata readiness and hub provenance remain explicit unknowns.
export async function inspectApple({ bundle, version, build }, { reader = productionReader() } = {}) {
  if (!/^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z][A-Za-z0-9-]*)+$/.test(bundle ?? '')) fail('invalid bundle');
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !/^[A-Za-z0-9.-]{1,40}$/.test(build ?? '')) fail('version and build are required');
  const apps = await pages(reader, `/v1/apps?filter[bundleId]=${encodeURIComponent(bundle)}&limit=200`);
  const matchingApps = apps.filter(app => attrs(app).bundleId === bundle);
  if (matchingApps.length !== 1) fail('app missing or ambiguous');
  const appId = id(matchingApps[0].id, 'app id');
  const versions = await pages(reader, `/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=200`);
  const matches = versions.filter(item => attrs(item).versionString === version && attrs(item).platform === 'IOS');
  if (matches.length !== 1) fail('version missing or ambiguous');
  const v = matches[0]; const versionId = id(v.id, 'version id');
  const versionData = (await reader.get(`/v1/appStoreVersions/${versionId}?include=build`));
  if (versionData?.data?.id !== versionId) fail('version readback mismatch');
  const buildRel = relation(versionData.data, 'build');
  if (buildRel?.type !== 'builds') fail('version build relationship missing');
  const buildId = id(buildRel.id, 'build id');
  const selected = (await reader.get(`/v1/builds/${buildId}?include=app`));
  const b = selected?.data;
  if (b?.id !== buildId || String(attrs(b).version) !== build || relation(b, 'app')?.id !== appId) fail('selected build or app mismatch');
  const localizations = await pages(reader, `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?limit=200`);
  const review = await reader.get(`/v1/appStoreVersions/${versionId}/appStoreReviewDetail`);
  const facts = { appId, bundle, versionId, version, buildId, build, versionState: attrs(versionData.data).appStoreState ?? null, releaseType: attrs(versionData.data).releaseType ?? null, processingState: attrs(b).processingState ?? null, localizationCount: localizations.length, reviewDetailPresent: Boolean(review?.data?.id) };
  return { facts, readiness: 'unknown', missing: ['trusted hub build provenance', 'complete store metadata and release behavior', 'submission authorization', 'crash-safe production journal'], noStoreWrites: true };
}

// Low-level JSON:API review writes; not wired to any production command or authority.
// The caller must supply an in-memory bearer function; no retries or redirect following.
export function reviewWriteTransport({ bearer, fetchImpl = fetch }) {
  if (typeof bearer !== 'function') fail('missing ASC bearer');
  async function send(method, path, body) {
    const valid = (method === 'POST' && ['/v1/reviewSubmissions', '/v1/reviewSubmissionItems'].includes(path)) || (method === 'PATCH' && /^\/v1\/reviewSubmissions\/[A-Za-z0-9-]{1,128}$/.test(path));
    if (!valid) fail('unsafe ASC review write');
    const response = await fetchImpl(`${origin}${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${await bearer()}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`ASC review ${method} returned ${response.status}; result may be uncertain`);
    return response.json();
  }
  return {
    create: appId => send('POST', '/v1/reviewSubmissions', { data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: id(appId, 'app id') } } } } }),
    add: (submissionId, versionId) => send('POST', '/v1/reviewSubmissionItems', { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: id(submissionId, 'submission id') } }, appStoreVersion: { data: { type: 'appStoreVersions', id: id(versionId, 'version id') } } } } }),
    submit: submissionId => send('PATCH', `/v1/reviewSubmissions/${id(submissionId, 'submission id')}`, { data: { type: 'reviewSubmissions', id: submissionId, attributes: { submitted: true } } }),
  };
}

const requestFields = ['repo', 'run', 'attempt', 'hubSha', 'policyDigest', 'callerDigest', 'sourceSha', 'bundle', 'version', 'build', 'buildId', 'artifactSha256', 'releaseType', 'requestId'];
const fingerprint = request => createHash('sha256').update(JSON.stringify(['apple-review', ...requestFields.map(field => request[field])])).digest('hex');
const verified = async (fn, value, name) => { if (await fn(value) !== 'verified') fail(`${name} unknown or failed`); };

// Journal contract: create(key, value) atomically returns true only for a new record;
// get(key) returns persisted data; compareAndSet(key, expectedRevision, next) durably commits before returning.
// The journal provides shared, serialized CAS across workers and survives crashes. No production implementation is claimed.
export async function submitExistingApple(request, { verifyPolicy, verifyAuthority, verifyBuild, preflight, journal, provider }) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) fail('invalid immutable request');
  if (Object.keys(request).some(field => !requestFields.includes(field))) fail('unknown request field');
  for (const field of requestFields) if (typeof request[field] !== 'string' || !request[field]) fail(`missing request ${field}`);
  if (!/^[0-9a-f]{40}$/.test(request.hubSha) || !/^[0-9a-f]{40}$/.test(request.sourceSha) || !/^[0-9a-f]{64}$/.test(request.policyDigest) || !/^[0-9a-f]{64}$/.test(request.callerDigest) || !/^[0-9a-f]{64}$/.test(request.artifactSha256)) fail('invalid provenance digest');
  const key = fingerprint(request);
  const gate = async () => { await verified(verifyPolicy, request, 'policy'); await verified(verifyAuthority, { request, key }, 'authority'); await verified(verifyBuild, request, 'build provenance'); };
  await gate();
  const checked = await preflight(request);
  if (checked?.state !== 'verified' || checked.buildId !== request.buildId || checked.bundle !== request.bundle || checked.version !== request.version || checked.build !== request.build || checked.releaseType !== request.releaseType || !idPattern.test(checked.appId ?? '') || !idPattern.test(checked.versionId ?? '')) fail('metadata or exact build preflight unknown');
  if (!journal || await journal.proven() !== 'verified') fail('durable journal unknown');
  const initial = { revision: 0, key, stage: 'initial', appId: checked.appId, versionId: checked.versionId, buildId: request.buildId };
  await journal.create(key, initial);
  let state = await journal.get(key);
  if (!state || state.key !== key || state.appId !== checked.appId || state.versionId !== checked.versionId || state.buildId !== request.buildId) fail('journal identity mismatch');
  const update = async next => {
    const value = { ...state, ...next, revision: state.revision + 1 };
    if (!await journal.compareAndSet(key, state.revision, value)) fail('concurrent intent changed; reconcile');
    state = value;
  };
  if (state.stage === 'done') return state;
  if (state.stage.endsWith('-sending')) fail('uncertain prior send; reconcile without retry');
  const steps = [
    ['initial', 'create', async () => provider.create({ appId: checked.appId })],
    ['created', 'item', async () => provider.add({ submissionId: state.submissionId, versionId: checked.versionId })],
    ['itemed', 'submit', async () => provider.submit({ submissionId: state.submissionId })],
  ];
  for (const [stage, step, send] of steps) {
    if (state.stage !== stage) continue;
    await gate();
    const observation = await provider.inspect({ request, state, checked });
    if (observation !== 'safe') fail('provider state ambiguous or conflicting');
    await update({ stage: `${step}-sending` });
    // Recheck after the durable fence; refusal leaves it frozen rather than risking a later duplicate.
    await gate();
    // Any thrown or lost reply leaves the durable sending marker, including process death.
    const result = await send();
    if (step === 'create') { id(result?.id, 'submission id'); await update({ stage: 'created', submissionId: result.id }); }
    if (step === 'item') { id(result?.id, 'item id'); await update({ stage: 'itemed', itemId: result.id }); }
    if (step === 'submit') await update({ stage: 'submitted' });
  }
  if (state.stage !== 'submitted') fail('unexpected journal state');
  const observation = await provider.readback({ submissionId: state.submissionId, itemId: state.itemId, versionId: checked.versionId, buildId: request.buildId });
  if (observation !== 'submitted') fail('submission readback unknown');
  await update({ stage: 'done' });
  return state;
}
