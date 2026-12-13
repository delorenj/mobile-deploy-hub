// App Store review inspection and the default-denied, existing-build submission core.
// No store mutation is exposed by the hub command. Injected dependencies are for hermetic tests.
import { createHash, randomUUID } from 'node:crypto';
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
  const matchingApps = apps.filter(app => app.type === 'apps' && attrs(app).bundleId === bundle);
  if (matchingApps.length !== 1) fail('app missing or ambiguous');
  const appId = id(matchingApps[0].id, 'app id');
  const versions = await pages(reader, `/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=200`);
  const matches = versions.filter(item => item.type === 'appStoreVersions' && attrs(item).versionString === version && attrs(item).platform === 'IOS');
  if (matches.length !== 1) fail('version missing or ambiguous');
  const v = matches[0]; const versionId = id(v.id, 'version id');
  const versionData = (await reader.get(`/v1/appStoreVersions/${versionId}?include=build,app`));
  const detail = versionData?.data;
  if (detail?.type !== 'appStoreVersions' || detail.id !== versionId || attrs(detail).platform !== 'IOS' || attrs(detail).versionString !== version || relation(detail, 'app')?.type !== 'apps' || relation(detail, 'app')?.id !== appId) fail('version readback mismatch');
  const buildRel = relation(versionData.data, 'build');
  if (buildRel?.type !== 'builds') fail('version build relationship missing');
  const buildId = id(buildRel.id, 'build id');
  const selected = (await reader.get(`/v1/builds/${buildId}?include=app`));
  const b = selected?.data;
  if (b?.type !== 'builds' || b.id !== buildId || String(attrs(b).version) !== build || relation(b, 'app')?.type !== 'apps' || relation(b, 'app')?.id !== appId) fail('selected build or app mismatch');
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

// Adapter joins the state-machine contract to the narrow transport; observation remains an injected verifier.
// It is not wired to production and does not assert the truth of an observation.
export function reviewProvider({ writer, inspect, readback }) {
  if (!writer || typeof inspect !== 'function' || typeof readback !== 'function') fail('provider adapter incomplete');
  const resultId = (result, type, name) => {
    if (result?.data?.type !== type) fail(`malformed ${name} response`);
    return id(result.data.id, name);
  };
  return {
    inspect, readback,
    async create({ appId }) { return { id: resultId(await writer.create(appId), 'reviewSubmissions', 'submission id') }; },
    async add({ submissionId, versionId }) { return { id: resultId(await writer.add(submissionId, versionId), 'reviewSubmissionItems', 'item id') }; },
    async submit({ submissionId }) {
      const found = resultId(await writer.submit(submissionId), 'reviewSubmissions', 'submission id');
      if (found !== submissionId) fail('submission response mismatch');
      return { id: found };
    },
  };
}

const requestFields = ['repo', 'run', 'attempt', 'hubSha', 'policyDigest', 'callerDigest', 'sourceSha', 'bundle', 'version', 'build', 'buildId', 'artifactSha256', 'releaseType', 'requestId'];
const immutableFields = requestFields.filter(field => !['run', 'attempt', 'requestId'].includes(field));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fingerprint = request => digest(['apple-review', ...immutableFields.map(field => request[field])]);
// A single conservative reservation per store app/platform prevents independent intent streams.
// It is never automatically recycled for another build; an operator-capable reconciliation design is future work.
const targetKey = request => digest(['apple-review-target', 'IOS', request.bundle]);
const verified = async (fn, value, name) => { if (typeof fn !== 'function' || await fn(value) !== 'verified') fail(`${name} unknown or failed`); };

// Journal contract: create(key, value) atomically returns true only for a new record;
// get(key) returns persisted data; compareAndSet(key, expectedRevision, next) durably commits before returning.
// The journal provides shared, serialized CAS across workers and survives crashes. No production implementation is claimed.
export async function submitExistingApple(request, { verifyPolicy, verifyAuthority, verifyBuild, preflight, journal, provider }) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) fail('invalid immutable request');
  if (Object.keys(request).some(field => !requestFields.includes(field))) fail('unknown request field');
  for (const field of requestFields) if (typeof request[field] !== 'string' || !request[field]) fail(`missing request ${field}`);
  if (!/^[0-9a-f]{40}$/.test(request.hubSha) || !/^[0-9a-f]{40}$/.test(request.sourceSha) || !/^[0-9a-f]{64}$/.test(request.policyDigest) || !/^[0-9a-f]{64}$/.test(request.callerDigest) || !/^[0-9a-f]{64}$/.test(request.artifactSha256)) fail('invalid provenance digest');
  const intent = fingerprint(request); const key = targetKey(request);
  let state;
  const gate = async () => {
    await verified(verifyPolicy, request, 'policy');
    await verified(verifyAuthority, { request, key, intent, original: state?.original ?? null }, 'authority and original request linkage');
    await verified(verifyBuild, request, 'build provenance');
  };
  const check = async () => {
    if (typeof preflight !== 'function') fail('metadata preflight unknown');
    const checked = await preflight(request);
    if (checked?.state !== 'verified' || checked.buildId !== request.buildId || checked.bundle !== request.bundle || checked.version !== request.version || checked.build !== request.build || checked.releaseType !== request.releaseType || !idPattern.test(checked.appId ?? '') || !idPattern.test(checked.versionId ?? '')) fail('metadata or exact build preflight unknown');
    return checked;
  };
  await gate();
  if (!journal || typeof journal.proven !== 'function' || await journal.proven() !== 'verified') fail('durable journal unknown');
  // Reserve before inspection, so competing requests do not inspect/send on independent streams.
  const initial = { revision: 0, key, intent, stage: 'reserved', original: { run: request.run, attempt: request.attempt, requestId: request.requestId } };
  await journal.create(key, initial);
  state = await journal.get(key);
  if (!state || state.key !== key || state.intent !== intent || !state.original?.run || !state.original?.attempt || !state.original?.requestId) fail('target reserved by a different intent; reconcile');
  await gate();
  const update = async next => {
    const value = { ...state, ...next, revision: state.revision + 1 };
    if (!await journal.compareAndSet(key, state.revision, value)) fail('concurrent intent changed; reconcile');
    state = value;
  };
  if (state.stage === 'done') return state;
  if (state.stage.endsWith('-sending')) fail('uncertain prior send; reconcile without retry');
  // Ownership is never stolen automatically: a crashed observer freezes the reservation for reconciliation.
  // CAS acquisition happens before any provider inspection, including for the same immutable request.
  if (state.owner) fail('target operation already reserved; reconcile');
  await update({ owner: randomUUID() });
  if (state.stage === 'reserved') {
    const checked = await check();
    await update({ stage: 'initial', appId: checked.appId, versionId: checked.versionId, buildId: checked.buildId });
  }
  const fresh = async () => {
    await gate();
    const checked = await check();
    if (checked.appId !== state.appId || checked.versionId !== state.versionId || checked.buildId !== state.buildId) fail('preflight identity changed');
    const o = await provider.inspect({ request, state, checked });
    const expectedItems = state.itemId ? [state.itemId] : [];
    if (o?.state !== 'verified' || o.metadata !== 'verified' || o.conflicts !== 'none' || o.platform !== 'IOS' || o.appId !== state.appId || o.versionId !== state.versionId || o.bundle !== request.bundle || o.version !== request.version || o.build !== request.build || o.buildId !== state.buildId || o.releaseType !== request.releaseType || o.submissionId !== (state.submissionId ?? null) || !Array.isArray(o.itemIds) || o.itemIds.length !== expectedItems.length || o.itemIds.some((item, n) => item !== expectedItems[n])) fail('provider state or exact metadata/build identity ambiguous or conflicting');
    return checked;
  };
  const steps = [
    ['initial', 'create', async () => provider.create({ appId: state.appId })],
    ['created', 'item', async () => provider.add({ submissionId: state.submissionId, versionId: state.versionId })],
    ['itemed', 'submit', async () => provider.submit({ submissionId: state.submissionId })],
  ];
  for (const [stage, step, send] of steps) {
    if (state.stage !== stage) continue;
    await fresh();
    await update({ stage: `${step}-sending` });
    // Re-read after the durable fence. Refusal leaves it frozen; external changes after this read remain a race.
    await fresh();
    const result = await send();
    if (step === 'create') { id(result?.id, 'submission id'); await update({ stage: 'created', submissionId: result.id }); }
    if (step === 'item') { id(result?.id, 'item id'); await update({ stage: 'itemed', itemId: result.id }); }
    if (step === 'submit') await update({ stage: 'submitted' });
  }
  if (state.stage !== 'submitted') fail('unexpected journal state');
  const observation = await provider.readback({ submissionId: state.submissionId, itemId: state.itemId, versionId: state.versionId, buildId: request.buildId });
  if (observation !== 'submitted') fail('submission readback unknown');
  await update({ stage: 'done' });
  return state;
}
