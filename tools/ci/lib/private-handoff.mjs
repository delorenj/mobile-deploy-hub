// One private, conditionally-created object per workflow handoff attempt. The caller
// must carry the returned digest to readers through an independent trusted channel.
import { createHash } from 'node:crypto';
import { isAnonymous } from './access.mjs';
import { loadPolicy } from './policy.mjs';
import { signedHeaders } from './sigv4.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const bad = message => { throw new Error(`private handoff: ${message}`); };
const fields = ['repo', 'run', 'attempt', 'handoff', 'dispatch_sha', 'build_sha', 'hub_ref', 'hub_sha', 'policy_sha256', 'lane', 'version'];
const atom = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const sha = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const maxBytes = 512 * 1024 * 1024;

export function handoffIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length || fields.some(k => !Object.hasOwn(value, k))) bad('complete exact identity required');
  if (typeof value.repo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value.repo) ||
      typeof value.run !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value.run) ||
      !Number.isSafeInteger(value.attempt) || value.attempt < 1 ||
      ![value.handoff, value.lane, value.version].every(v => typeof v === 'string' && atom.test(v) && v !== '.' && v !== '..') ||
      ![value.dispatch_sha, value.build_sha, value.hub_sha].every(v => typeof v === 'string' && sha.test(v)) ||
      typeof value.policy_sha256 !== 'string' || !digest.test(value.policy_sha256) ||
      typeof value.hub_ref !== 'string' || !/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(value.hub_ref)) bad('invalid identity');
  return Object.fromEntries(fields.map(k => [k, value[k]]));
}

// Key deliberately excludes build metadata: the same handoff name cannot be
// replaced within one attempt even if a writer changes its claimed provenance.
export function handoffKey(identity) {
  const id = handoffIdentity(identity);
  const [owner, repo] = id.repo.split('/');
  return `.private-handoffs/v1/${owner}/${repo}/${id.run}/${id.attempt}/${id.handoff}`;
}

function pack(identity, bytes) {
  const header = Buffer.from(JSON.stringify({ schema: 1, identity, bytes: bytes.length, sha256: hash(bytes) }));
  if (header.length > 16384) bad('header too large');
  const length = Buffer.alloc(4); length.writeUInt32BE(header.length);
  return Buffer.concat([length, header, bytes]);
}
function unpack(object, expected) {
  if (!Buffer.isBuffer(object) || object.length < 5 || object.length > maxBytes + 16388) bad('invalid object size');
  const n = object.readUInt32BE(0);
  if (n < 1 || n > 16384 || n + 4 > object.length) bad('invalid header size');
  let header;
  try { header = JSON.parse(object.subarray(4, 4 + n).toString('utf8')); } catch { bad('invalid header'); }
  if (!header || Object.keys(header).sort().join(',') !== 'bytes,identity,schema,sha256' || header.schema !== 1 ||
      JSON.stringify(handoffIdentity(header.identity)) !== JSON.stringify(expected)) bad('identity mismatch');
  const bytes = object.subarray(4 + n);
  if (!Number.isSafeInteger(header.bytes) || header.bytes !== bytes.length || !digest.test(header.sha256 ?? '') || hash(bytes) !== header.sha256) bad('content integrity mismatch');
  return Buffer.from(bytes);
}

// A trustworthy channel must supply expectedDigest, not the object or a sidecar
// retrieved from the same store. Transport failures never fall back or retry.
export async function writePrivateHandoff({ identity, bytes, store }) {
  const id = handoffIdentity(identity);
  if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes) bad('bytes must be a bounded Buffer');
  if (typeof store?.create !== 'function') bad('store create required');
  const object = pack(id, Buffer.from(bytes));
  const sha256 = hash(object);
  await store.create(handoffKey(id), object);
  return Object.freeze({ sha256 });
}
export async function readPrivateHandoff({ identity, expectedDigest, store }) {
  const id = handoffIdentity(identity);
  if (typeof expectedDigest !== 'string' || !digest.test(expectedDigest)) bad('independently authenticated digest required');
  if (typeof store?.read !== 'function') bad('store read required');
  const object = await store.read(handoffKey(id));
  if (!Buffer.isBuffer(object) || hash(object) !== expectedDigest) bad('missing or mismatched authenticated object');
  return unpack(object, id);
}

// Production transport is deliberately confined to the policy's local MinIO
// endpoint. Remote runners must use the authenticated host transport, not expose
// MinIO or pass the credentials to hooks.
export function createPrivateHandoffStore(options = {}) {
  if (Object.keys(options).some(k => !['credentials', 'fetchImpl', 'now', 'timeoutMs'].includes(k))) bad('unsupported store option');
  const { credentials, fetchImpl = fetch, now = () => new Date(), timeoutMs = 30 * 60_000 } = options;
  const policy = loadPolicy().policy;
  const endpoint = new URL(policy.delivery.s3.write);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash || policy.delivery.s3.bucket !== 'builds') bad('policy loopback store required');
  if (!credentials || typeof credentials.access !== 'string' || !credentials.access || typeof credentials.secret !== 'string' || !credentials.secret) bad('store credentials required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) bad('invalid timeout');
  const target = key => {
    if (typeof key !== 'string' || !/^\.private-handoffs\/v1\/[A-Za-z0-9._\/-]+$/.test(key) || key.split('/').some(part => part === '.' || part === '..') || isAnonymous(policy, key)) bad('private key required');
    return `${endpoint.origin}/${policy.delivery.s3.bucket}/${key}`;
  };
  const request = async (key, method, bytes) => {
    const url = target(key);
    const extra = method === 'PUT' ? { 'if-none-match': '*', 'content-type': 'application/octet-stream', 'cache-control': 'private, no-store' } : { 'cache-control': 'no-store' };
    const headers = signedHeaders({ credentials, url, method, now: now(), extra, ...(bytes ? { payload: hash(bytes) } : {}) });
    let response;
    try { response = await fetchImpl(url, { method, headers, ...(bytes ? { body: bytes } : {}), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
    catch { bad(`${method} transport failure (write outcome may be unknown)`); }
    if (!response || response.status !== 200 || !response.ok) {
      const status = Number.isInteger(response?.status) ? response.status : 'invalid response';
      bad(`${method} refused (${status})${method === 'PUT' ? '; write outcome not confirmed' : ''}`);
    }
    if (method === 'PUT') return;
    const length = response.headers?.get('content-length');
    if (length !== null && length !== undefined && (!/^[0-9]+$/.test(length) || Number(length) > maxBytes + 16388)) bad('object too large');
    try {
      if (!response.body) bad('missing response body');
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxBytes + 16388) { await response.body.cancel().catch(() => {}); bad('object too large'); }
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks, size);
    } catch { bad('GET transport failure or oversized object'); }
  };
  return Object.freeze({ create: (key, bytes) => request(key, 'PUT', bytes), read: key => request(key, 'GET') });
}
