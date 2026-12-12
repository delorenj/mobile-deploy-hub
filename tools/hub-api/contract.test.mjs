// Story 6.4: docs/hub-api-contract.md and tools/hub-api/routes.mjs say the same thing. The document's route table must equal ROUTES
// (method and path, both ways), each route's response keys (flattened to dotted paths, arrays not expanded) must equal its shape's
// field list exactly, an error must match `Problem`, and every key is snake_case. Later route stories add a row and a `### <Shape>`
// section and this test covers them with no change.
//
// Field notation in the document: `a.b` is a key of an object; `a[].b` a key of the objects in the array `a` (the union over its items;
// an empty array or an array of scalars is the leaf `a`); `a.*` an open object whose keys the document does not list (the leaf `a.*`
// whatever the value, even null); `{name}` in a route path is a parameter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadDevices } from '../ci/lib/devices.mjs';
import { ACTOR_VIA, acquireLease, buildTicket, listWaiters, noteReachability, reserve } from '../ci/lib/lock.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { EXIT_CODES, createLeaseWaits, withoutDeployIdentity } from '../device/claims.mjs';
import { fakeWire } from '../device/wire-fixtures.mjs';
import { AGENT_ROUTES } from '../host-agent/routes.mjs';
import { createPeers } from './peers.mjs';
import { CONTRACT_VERSION, PROBLEM_EXTENSIONS, ROUTES, handle } from './routes.mjs';
import { createStream } from './stream.mjs';

hermetic();

const DOC = fileURLToPath(new URL('../../docs/hub-api-contract.md', import.meta.url));
const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

// The rows of the first `| Method | Path | Shape | Added | Calls |` table of `text` (`Calls` is optional): {routes: ['GET /health', ...], shapeOf: {'GET /health': 'Health'},
// callsOf: {'GET /health': 'store.registryState'}} (a row with no Calls cell has no entry in `callsOf`).
function routeTable(text) {
  const routes = [];
  const shapeOf = {};
  const callsOf = {};
  const table = /^\|\s*Method\s*\|\s*Path\s*\|\s*Shape\s*\|\s*Added\s*\|(?:\s*Calls\s*\|)?\s*$/m.exec(text);
  if (table) {
    for (const line of text.slice(table.index + table[0].length).split('\n').slice(2)) {
      if (!line.startsWith('|')) break;
      const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
      const key = `${cells[0]} ${cells[1].replace(/`/g, '')}`;
      routes.push(key);
      shapeOf[key] = cells[2];
      if (cells[4] !== undefined) callsOf[key] = cells[4].replace(/`/g, '');
    }
  }
  return { routes, shapeOf, callsOf };
}

// What the document says: {version, routes: ['GET /health', ...], shapes: {Health: ['ok', 'ports.hub_api', ...]}, shapeOf: {'GET /health': 'Health'}, callsOf, agentRoutes, agentShapeOf, agentCallsOf, codes, extensions}.
// The Hub API's table is the first in the document; the Host Agent's is the first one under its own `## Host Agent` heading.
export function parseContract(text) {
  const version = Number(/^Status:\s*contract\s+(\d+)\b/m.exec(text)?.[1]);
  const { routes, shapeOf, callsOf } = routeTable(text);
  const agentAt = /^## Host Agent\s*$/m.exec(text);
  const agentSection = agentAt ? text.slice(agentAt.index + agentAt[0].length).split(/^## /m)[0] : '';
  const { routes: agentRoutes, shapeOf: agentShapeOf, callsOf: agentCallsOf } = routeTable(agentSection);
  const shapes = {};
  let current = null;
  for (const line of text.split('\n')) {
    const heading = /^###\s+(\S+)\s*$/.exec(line);
    if (heading) { current = heading[1]; shapes[current] = []; continue; }
    if (/^#{1,2}\s/.test(line)) { current = null; continue; }
    const field = current && /^-\s+`([^`]+)`/.exec(line);
    if (field) shapes[current].push(field[1]);
  }
  const codes = {};
  const errors = /^## Error codes\s*$/m.exec(text);
  if (errors) {
    for (const line of text.slice(errors.index).split('\n').slice(1)) {
      if (/^## /.test(line)) break;
      const row = /^\|\s*`([A-Z_]+)`\s*\|[^|]*\|\s*(\d+)\s*\|/.exec(line);
      if (row) codes[row[1]] = Number(row[2]);
    }
  }
  const extensions = {};
  const table2 = /^## Problem extensions\s*$/m.exec(text);
  if (table2) {
    for (const line of text.slice(table2.index).split('\n').slice(1)) {
      if (/^## /.test(line)) break;
      const row = /^\|\s*`([A-Z_]+)`\s*\|([^|]+)\|/.exec(line);
      if (row) extensions[row[1]] = [...row[2].matchAll(/`([^`]+)`/g)].map(match => match[1]);
    }
  }
  return { version, routes, shapes, shapeOf, callsOf, agentRoutes, agentShapeOf, agentCallsOf, codes, extensions };
}

// The key paths of an object's keys, sorted: objects recursed (`a.b`); an array of objects is the union of its items' paths under
// `a[]` (`a[].b`); an empty array or an array with a scalar is a leaf; a path in `open` (a doc entry `x.*`, given as `x`) is the leaf
// `x.*` whatever its value.
export function flatten(value, prefix = '', open = new Set(), maps = new Map()) {
  const out = [];
  // An object whose path is a map prefix is keyed by values (host keys): each child is flattened at `<prefix>.{name}`, whatever its key.
  const named = maps.get(prefix);
  for (const [key, child] of Object.entries(value)) {
    const path = named === undefined ? (prefix ? `${prefix}.${key}` : key) : `${prefix ? `${prefix}.` : ''}{${named}}`;
    if (open.has(path)) out.push(`${path}.*`);
    else if (child !== null && typeof child === 'object' && !Array.isArray(child)) out.push(...flatten(child, path, open, maps));
    else if (Array.isArray(child) && child.length > 0 && child.every(item => item !== null && typeof item === 'object' && !Array.isArray(item))) {
      out.push(...new Set(child.flatMap(item => flatten(item, `${path}[]`, open, maps))));
    } else out.push(path);
  }
  return [...new Set(out)].sort();
}

// The map prefixes of a document field list (prefix -> name): every `a.{name}.…` entry says the object at `a` is keyed by values, each
// of which has the fields listed under `a.{name}.`. `hosts.{host}.phones[].device` gives `hosts` -> `host`.
export function mapPrefixes(fields) {
  const maps = new Map();
  for (const field of fields) {
    const segments = field.split('.');
    segments.forEach((segment, index) => {
      const name = /^\{([a-z_]+)\}$/.exec(segment)?.[1];
      if (name !== undefined) maps.set(segments.slice(0, index).join('.'), name);
    });
  }
  return maps;
}

// The open prefixes of a document field list: every `x.*` entry names `x`.
export const openPrefixes = fields => new Set(fields.filter(field => field.endsWith('.*')).map(field => field.slice(0, -2)));

// The response's fields as the document would list them, the open prefixes of that shape's own entries honoured.
const shapeFieldsOf = (fields, body) => flatten(body, '', openPrefixes(fields), mapPrefixes(fields));
const shapeFields = (shape, body) => flatten(body, '', openPrefixes(contract.shapes[shape]), mapPrefixes(contract.shapes[shape]));

// The differences between the document's route set and the code's, as readable strings (empty when equal).
export function routeDiff(docRoutes, codeRoutes) {
  const doc = new Set(docRoutes);
  const code = new Set(codeRoutes);
  return [...[...code].filter(route => !doc.has(route)).map(route => `${route} is in routes.mjs but not in the document`), ...[...doc].filter(route => !code.has(route)).map(route => `${route} is in the document but not in routes.mjs`)];
}

export function fieldDiff(docFields, codeFields) {
  const doc = new Set(docFields);
  const code = new Set(codeFields);
  return [...[...code].filter(key => !doc.has(key)).map(key => `${key} is in the response but not in the document`), ...[...doc].filter(key => !code.has(key)).map(key => `${key} is in the document but not in the response`)];
}

const contract = parseContract(readFileSync(DOC, 'utf8'));
const routeKey = route => `${route.method} ${route.path}`;

// What each route parameter is replaced with when the test calls a GET route (a parameter not listed here fails the test).
const PARAM_SAMPLES = Object.freeze({ id: 's26', slug: 'tower-of-lost-things' });

// How each POST route is called (a POST route with no sample fails the test): `body`, `status` (the success status it must answer),
// `params` (its own route parameters, over PARAM_SAMPLES) and `setup` (the paths of other POST samples called first, in order, on the
// same fresh scratch). A route that needs live state no other route makes has `prepare(ctx)` (run first, returns what `after` is given)
// and `after(state, answer)` (always run last: it ends what `prepare` started and checks what it saw). Each call gets a fresh scratch.
const tick = ms => new Promise(done => setTimeout(done, ms));
const until = async (check, what) => {
  for (let tries = 0; tries < 500; tries += 1) { if (check()) return; await tick(10); }
  throw new Error(`never happened: ${what}`);
};

// The live state `POST /requests/{id}/cancel` needs: s24 held, and two waiters on it, `contract-wait` (the one cancelled) and `contract-keep`
// (still there afterwards, so the answer's queue has a waiter to describe). Their waits are real, so they notice a cancel on their own.
async function prepareCancel(ctx) {
  const abort = new AbortController();
  const wait = (id, extra) => acquireLease('s24', { holder: `waiter-${id}`, why: 'contract', forMs: 600_000, id, env: ctx.env, log: () => {}, pollMs: 5, sleep: () => tick(5), ...extra });
  await wait('contract-held', { waitMs: 0 });
  const waiting = wait('contract-wait', { waitMs: 60_000 });
  const kept = wait('contract-keep', { waitMs: 60_000, signal: abort.signal });
  waiting.catch(() => {});
  kept.catch(() => {});
  await until(() => listWaiters('s24', { env: ctx.env }).length === 2, 'both waiters queued');
  return { abort, waiting, kept };
}

async function afterCancel(state, answer) {
  state.abort.abort();
  const [waiting] = await Promise.allSettled([state.waiting, state.kept]);
  if (answer?.status === 200) {
    assert.equal(waiting.status, 'rejected');
    assert.equal(waiting.reason.code, 'HUB_LEASE_CANCELLED');
    assert.match(waiting.reason.message, /cancelled by contract-test/);
  }
}

// The live state `POST /reservations/{run_key}/force-release` needs: run acme/app#77 holding a Reservation of adb.
function prepareReservation(ctx) {
  reserve('adb', { env: { ...ctx.env, GITHUB_REPOSITORY: 'acme/app', GITHUB_RUN_ID: '77' }, log: () => {} });
}

// The live state `GET /status` needs, on `adb` (the S26) only, so s24 stays free for the `/leases/{id}` sample: a Lease, a Lease waiter, a
// Pool request's ticket (an agent's, so `signals.starving` has an entry), a Reservation and an emulator record. The tickets are files of
// this very process (it is alive, so they are live). Story 11.7's `signals` needs all four lists non-empty: a runtime phone is registered
// (through the route, so the record is the real thing), the context gains a fake readings cache that serves it `absent` (away and retire)
// and a fake pending fold with one entry (`holds` included). `afterStatus` deletes the fake cache and fold, so later routes of a
// shared scratch are unaffected; the registered Resource stays in the Registry (rev bumped, one more served row), which is harmless:
// its field list is the same as every other Resource's, so no later sample's shape changes.
async function prepareStatus(ctx) {
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const locks = ctx.env.HUB_LOCK_DIR;
  await acquireLease('adb', { holder: 'contract-held', why: 'contract', forMs: 600_000, id: 'status-held', env: ctx.env, log: () => {} });
  reserve('adb', { env: { ...ctx.env, GITHUB_REPOSITORY: 'acme/app', GITHUB_RUN_ID: '78' }, log: () => {} });
  mkdirSync(join(locks, 'adb.queue'), { recursive: true });
  const ticket = (index, fields) => writeFileSync(join(locks, 'adb.queue', `${String(now).padStart(15, '0')}-00000${index}-0000000${index}.json`), JSON.stringify(buildTicket('lease', { env: ctx.env, requested: now, holder: 'contract-wait', why: 'contract', ...fields })));
  ticket(1, { lease_id: 'status-wait', expires_at: iso(now + 600_000) });
  ticket(2, { lease_id: 'status-pool', request: 'status-request', pool: 'phone', expires_at: iso(now + 600_000), claimant_kind: 'agent' });
  mkdirSync(join(locks, 'emulators'), { recursive: true });
  writeFileSync(join(locks, 'emulators', 'e-aaaaaaaaaaaa.json'), JSON.stringify({ lease_id: 'e-aaaaaaaaaaaa', slot: 'emulator-1', profile: 'default', serial: 'emulator-5554', console_port: 5554, adb_server_port: 15170, avd: { name: 'hub-a' }, created_at: iso(now), pids: [] }));
  const registered = await handle({ method: 'POST', url: '/registry/resources', body: { kind: 'phone', name: 'status-away', host: 'linux', identity: { serial: 'STATUSAWAY1', model: 'Pixel 8' }, holder: 'contract-test' } }, ctx);
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const away = registered.body.resource.id;
  ctx.readings = {
    read: records => new Map(records.filter(record => record.id === away)
      .map(record => [record.id, { state: 'absent', source: 'probe', checked_at: '2026-11-25T09:00:00.000Z', since: '2026-11-14T10:00:00.000Z', age_ms_at_receipt: 0, received_at: Date.parse('2026-11-25T09:00:00.000Z') }])),
  };
  ctx.pending = {
    list: () => [{ host: 'linux', event_id: 'contract-host/2026-11/0', at: '2026-11-25T09:30:00.000Z', lock: 'adb', resource: 's26', repo: 'acme/app', run: '78', job: 'android', holds: [{ role: 'holder', kind: 'lease', holder: 'contract-held', lease_id: 'status-held', why: 'contract', since: '2026-11-25T09:00:00.000Z', until: '2026-11-25T09:10:00.000Z' }], holds_more: 0, blocked_by: 'contract-held' }],
  };
  return { ctx };
}

function afterStatus({ ctx }) {
  delete ctx.readings;
  delete ctx.pending;
}

// The live state `GET /history` needs so every field appears: a past `host-reachability` event that opened a range for the Mac, and a transport
// whose Mac never answers (HUB_DEVICE_AWAY), so the answer is `partial` with an open range. `after` puts back everything it touched.
const eventFiles = ctx => (existsSync(ctx.env.HUB_EVENT_DIR) ? readdirSync(ctx.env.HUB_EVENT_DIR).filter(name => /^\d{4}-\d{2}\.jsonl$/.test(name)) : []);

function prepareHistory(ctx) {
  const before = new Map(eventFiles(ctx).map(name => [name, readFileSync(join(ctx.env.HUB_EVENT_DIR, name))]));
  noteReachability({ host: 'mac', from: null, to: 'unreachable', reason: 'timeout', checked_at: Date.now() - 3_600_000 }, { env: ctx.env, now: () => Date.now() - 3_600_000, hostId: 'contract-host', log: () => {} });
  ctx.peers = createPeers({ env: ctx.env, policy: ctx.policy, hostId: 'contract-host', log: () => {} });
  ctx.request = async () => { throw Object.assign(new Error('the mac host did not answer: contract'), { code: 'HUB_DEVICE_AWAY', api: false, reason: 'host-unreachable', status: 503, exit: 75, detail: 'timeout' }); };
  return { ctx, before };
}

function afterHistory({ ctx, before }) {
  delete ctx.request;
  delete ctx.peers;
  for (const name of eventFiles(ctx)) {
    if (before.has(name)) writeFileSync(join(ctx.env.HUB_EVENT_DIR, name), before.get(name));
    else rmSync(join(ctx.env.HUB_EVENT_DIR, name), { force: true });
  }
}

// The live state `GET /capacity?pool=phone` needs so every field appears (Story 12.5): the Event Log of the default window (the last 14 days) holds 24 served
// flexible `phone` requests (so `sample.holds` is over the one low-data threshold and the pinned share is 0: `model` is an object, and the replay's
// ranges are objects), one of them an `agent`'s that waited 20 minutes (a `starved` entry), and one `delivery-pending` timeout on `adb` with its `holds`
// (a `pending` entry). It starts from `prepareHistory`, so the Mac never answers (`partial`), and `afterHistory` puts the event files back.
function prepareCapacity(ctx) {
  const state = prepareHistory(ctx);
  const hour = 3_600_000;
  const minute = 60_000;
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const base = { format: 1, host_id: 'contract-host', resource: null, hold_kind: 'lease', for_ms: null, expires_at: null, deadline_at: null, waited_ms: null, held_ms: null, reason: null, last_alive_at: null };
  const claimant = (kind, extra) => ({ kind, holder: 'contract-bot', repo: null, run: null, attempt: null, job: null, ...extra });
  const lines = new Map();
  const put = (ms, event, extra) => {
    const month = iso(ms).slice(0, 7);
    lines.set(month, `${lines.get(month) ?? ''}${JSON.stringify({ ...base, ts: iso(ms), event, ...extra })}\n`);
  };
  for (let n = 0; n < 24; n += 1) {
    const at = now - (4 + n * 12) * hour;
    const wait = (n === 0 ? 20 : 2) * minute;
    const id = `capacity-${n}`;
    const who = claimant(n === 0 ? 'agent' : 'person');
    const common = { claimant: who, lease_id: id, request: id, pool: 'phone' };
    const lock = n % 2 === 0 ? 'adb' : 's24';
    put(at, 'request', { ...common, deadline_at: iso(at + 60 * minute) });
    put(at + wait, 'acquire', { ...common, lock, waited_ms: wait, expires_at: iso(at + wait + (10 + (n % 5)) * minute) });
    put(at + wait + (10 + (n % 5)) * minute, 'release', { ...common, lock, held_ms: (10 + (n % 5)) * minute });
  }
  put(now - 2 * hour, 'timeout', {
    lock: 'adb', reason: 'delivery-pending', claimant: claimant('deploy', { repo: 'acme/app', run: '4242', attempt: '1', job: 'android' }), blocked_by: 'contract-held',
    holds: [{ role: 'holder', kind: 'lease', holder: 'contract-held', lease_id: 'capacity-held', why: 'contract', since: iso(now - 3 * hour), until: iso(now - hour) }],
  });
  for (const [month, text] of lines) appendFileSync(join(ctx.env.HUB_EVENT_DIR, `${month}.jsonl`), text);
  return state;
}

const POST_SAMPLES = Object.freeze({
  '/identity/verify': { status: 200, body: { platform: 'ios' } },
  // A push from the Mac to a Hub API on linux (Story 9.5).
  '/agent/push': { status: 200, body: { format: 1, host: 'mac', host_id: null, boot: '0123456789ab', seq: 1, sent_at: '2026-11-26T10:00:00.000Z', status: null, readings: null, events: null } },
  '/registry/resources': { status: 201, body: { kind: 'phone', name: 'pixel', host: 'linux', identity: { serial: 'PX9', model: 'Pixel 9' }, capabilities: { api_level: 35 }, holder: 'contract-test' } },
  // After the seed (rev 1) and the setup register (rev 2), the edit is based on rev 2.
  '/registry/resources/{id}': { status: 200, params: { id: 'res-pixel' }, setup: ['/registry/resources'], body: { if_rev: 2, name: 'pixel-9', capabilities: { api_level: 36 }, holder: 'contract-test' } },
  '/registry/resources/{id}/retire': { status: 200, params: { id: 'res-pixel' }, setup: ['/registry/resources'], body: { holder: 'contract-test' } },
  '/leases': { status: 200, body: { resource: 's24', for_ms: 1_800_000, holder: 'contract-test', why: 'contract', id: 'contract-1' } },
  '/leases/{id}/extend': { status: 200, params: { id: 'contract-1' }, setup: ['/leases'], body: { for_ms: 600_000, holder: 'contract-test' } },
  '/leases/{id}/release': { status: 200, params: { id: 'contract-1' }, setup: ['/leases'], body: { holder: 'contract-test' } },
  '/leases/{id}/force-release': { status: 200, params: { id: 'contract-1' }, setup: ['/leases'], body: { why: 'contract', holder: 'contract-test' } },
  '/reservations/{run_key}/force-release': { status: 200, params: { run_key: 'acme--app--77' }, prepare: prepareReservation, body: { why: 'contract', holder: 'contract-test' } },
  '/requests/{id}/cancel': { status: 200, params: { id: 'contract-wait' }, prepare: prepareCancel, after: afterCancel, body: { resource: 's24', host: 'linux', why: 'contract', holder: 'contract-test' } },
});

// How each GET route with a parameter the default sample cannot stand for is called: `params` (over PARAM_SAMPLES) and `setup` (the
// paths of POST samples called first, in order, on the same scratch). `/leases/{id}` needs a Lease the setup took.
const GET_SAMPLES = Object.freeze({
  '/leases/{id}': { params: { id: 'contract-1' }, setup: ['/leases'] },
  '/status': { prepare: prepareStatus, after: afterStatus },
  '/history': { prepare: prepareHistory, after: afterHistory },
  // `from` long ago, so the window is never in the future whatever the clock says.
  '/utilisation': { query: 'from=2020-01-01', prepare: prepareHistory, after: afterHistory },
  // `pool=phone` over the default window, with a log that makes every field appear (see prepareCapacity).
  '/capacity': { query: 'pool=phone', prepare: prepareCapacity, after: afterHistory },
});
const sampleOf = (route, samples = POST_SAMPLES) => {
  if (!Object.hasOwn(samples, route.path)) throw new Error(`no request body sample for ${route.method} ${route.path}: add it to POST_SAMPLES`);
  return samples[route.path];
};
export function sampleBody(route, samples = POST_SAMPLES) {
  return structuredClone(sampleOf(route, samples).body);
}
const postRoutes = () => ROUTES.filter(candidate => candidate.method === 'POST');
export function samplePath(path, samples = PARAM_SAMPLES) {
  return path.replace(/\{([a-z_]+)\}/g, (_, name) => {
    if (!Object.hasOwn(samples, name)) throw new Error(`no sample for the route parameter {${name}} in ${path}: add it to PARAM_SAMPLES`);
    return samples[name];
  });
}

// Calls a POST route as its sample says: the setup routes first (their answers must be successes), then the route itself. Returns the answer.
// `inspect(answer, state)` runs before `after`, while what `prepare` started is still there (a readback of the state the call left).
async function callPost(route, ctx, inspect) {
  const sample = sampleOf(route);
  for (const path of sample.setup ?? []) {
    const earlier = ROUTES.find(candidate => candidate.method === 'POST' && candidate.path === path);
    const answer = await handle({ method: 'POST', url: samplePath(path, { ...PARAM_SAMPLES, ...sampleOf(earlier).params }), body: sampleBody(earlier) }, ctx);
    assert.equal(answer.status, sampleOf(earlier).status, `setup ${path}`);
  }
  const state = await sample.prepare?.(ctx);
  let answer = null;
  try {
    answer = await handle({ method: 'POST', url: samplePath(route.path, { ...PARAM_SAMPLES, ...sample.params }), body: sampleBody(route) }, ctx);
    await inspect?.(answer, state);
    return answer;
  } finally { await sample.after?.(state, answer); }
}

// Calls a GET route as its sample says (setup POSTs first, their answers successes, then `prepare` and `after` as for a POST). Returns the answer.
async function callGet(route, ctx) {
  const sample = GET_SAMPLES[route.path] ?? {};
  for (const path of sample.setup ?? []) {
    const earlier = ROUTES.find(candidate => candidate.method === 'POST' && candidate.path === path);
    const answer = await handle({ method: 'POST', url: samplePath(path, { ...PARAM_SAMPLES, ...sampleOf(earlier).params }), body: sampleBody(earlier) }, ctx);
    assert.equal(answer.status, sampleOf(earlier).status, `setup ${path}`);
  }
  const state = await sample.prepare?.(ctx);
  let answer = null;
  try {
    answer = await handle({ method: 'GET', url: `${samplePath(route.path, { ...PARAM_SAMPLES, ...sample.params })}${sample.query === undefined ? '' : `?${sample.query}`}` }, ctx);
    return answer;
  } finally { await sample.after?.(state, answer); }
}

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'hub-api-contract-'));
  const env = { PATH: process.env.PATH, HOME: root, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), GITHUB_ACTIONS: 'true', HUB_S3_LOCAL: 'true' };
  const devices = structuredClone(loadDevices({}));
  // One unregistered phone on a fake adb server, so `GET /discovery` has a device to describe; nothing here touches a real adb.
  const serverUp = () => ({ adb_servers: [{ port: 5037, pid: 4242, cwd: null }], emulators: [], xvfb: [] });
  const adbWire = fakeWire({ listed: [{ id: 'ZY22PIX', state: 'device', model: 'Pixel_9' }] });
  return { root, ctx: { env, policy: loadPolicy().policy, devices, qaDevices: () => [], hostKey: () => 'linux', inventory: serverUp, adbWire, log: { out: () => {}, err: () => {} }, stream: createStream() }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('the Status line carries the contract version of the code', () => {
  assert.equal(contract.version, CONTRACT_VERSION);
});

test('the route table of the document equals ROUTES, both ways', () => {
  assert.deepEqual(routeDiff(contract.routes, ROUTES.map(routeKey)), []);
  assert.ok(contract.routes.length > 0, 'the table parsed');
});

// Story 7.9: AD-42's Hold routes, frozen. Each route is in the document's table and in ROUTES with this shape, every field below is in the
// shape's list and in what the route answers (the contract is additive, so a later field is not a failure; a removed or renamed one is),
// and the live answer equals the document's whole list.
const HOLD_ROUTES = Object.freeze([
  ['POST', '/leases', 'Lease', ['lease_id', 'resource', 'lock', 'device', 'holder', 'why', 'claimant_kind', 'started_at', 'expires_at', 'env.*', 'emulator.*']],
  ['GET', '/leases/{id}', 'Lease', ['lease_id', 'resource', 'lock', 'device', 'holder', 'why', 'claimant_kind', 'started_at', 'expires_at', 'env.*', 'emulator.*']],
  ['POST', '/leases/{id}/extend', 'Lease', ['lease_id', 'resource', 'lock', 'device', 'holder', 'why', 'claimant_kind', 'started_at', 'expires_at', 'env.*', 'emulator.*']],
  ['POST', '/leases/{id}/release', 'Release', ['lease_id', 'outcome', 'resource', 'lock', 'device']],
  ['POST', '/leases/{id}/force-release', 'ForceRelease', ['lease_id', 'outcome', 'resource', 'lock', 'device', 'holder', 'why']],
  ['POST', '/requests/{id}/cancel', 'Cancel', ['request_id', 'outcome', 'resource', 'pool', 'queues[].lock', 'queues[].resource', 'queues[].waiters[].place', 'queues[].waiters[].lease_id', 'queues[].waiters[].holder', 'queues[].waiters[].why', 'queues[].waiters[].kind', 'queues[].waiters[].enqueued_at', 'queues[].waiters[].deadline_at', 'queues[].waiters[].pool']],
  ['POST', '/reservations/{run_key}/force-release', 'ReservationForceRelease', ['run_key', 'outcome', 'repo', 'run', 'released[].lock', 'released[].resource', 'released[].reserved_at', 'released[].expires_at', 'why']],
]);

test('the AD-42 Hold routes are in the document table and in ROUTES, each with its shape and its exact field list', async () => {
  assert.equal(HOLD_ROUTES.length, 7);
  for (const [method, path, shape, fields] of HOLD_ROUTES) {
    const key = `${method} ${path}`;
    assert.ok(contract.routes.includes(key), `${key} is in the document's route table`);
    const route = ROUTES.find(candidate => routeKey(candidate) === key);
    assert.ok(route, `${key} is in ROUTES`);
    assert.equal(contract.shapeOf[key], shape, `${key} shape in the document`);
    assert.equal(route.shape, shape, `${key} shape in ROUTES`);
    for (const field of fields) assert.ok(contract.shapes[shape].includes(field), `${key}: the document lists ${field}`);
    const s = scratch();
    try {
      const answer = method === 'GET' ? await callGet(route, s.ctx) : await callPost(route, s.ctx);
      assert.equal(answer.status, 200, key);
      const live = shapeFields(shape, answer.body);
      for (const field of fields) assert.ok(live.includes(field), `${key}: the answer has ${field}`);
      assert.deepEqual(fieldDiff(contract.shapes[shape], live), [], key);
    } finally { s.cleanup(); }
  }
});

test('the route comparison fails on a synthetic extra route on either side', () => {
  const real = ROUTES.map(routeKey);
  assert.deepEqual(routeDiff(real, real), []);
  assert.deepEqual(routeDiff(contract.routes, [...real, 'GET /ghost']), ['GET /ghost is in routes.mjs but not in the document']);
  assert.deepEqual(routeDiff([...contract.routes, 'POST /ghost'], real), ['POST /ghost is in the document but not in routes.mjs']);
  assert.deepEqual(fieldDiff(['a', 'b'], ['a', 'b']), []);
  assert.equal(fieldDiff(['a', 'b'], ['a']).length, 1);
  assert.equal(fieldDiff(['a'], ['a', 'b']).length, 1);
});

test('every route names a shape the document describes, and no shape is orphaned', () => {
  for (const route of ROUTES) {
    assert.equal(contract.shapeOf[routeKey(route)], route.shape, routeKey(route));
    // InstallApkRedirect is a 302 redirect with no response body, so its shape has no fields
    if (route.path !== '/install/{slug}/android') {
      assert.ok(contract.shapes[route.shape]?.length > 0, `${route.shape} has a field list`);
    }
  }
  const used = new Set([...ROUTES.map(route => route.shape), ...AGENT_ROUTES.map(route => route.shape), 'Problem']);
  for (const name of Object.keys(contract.shapes)) assert.ok(used.has(name), `${name} is described but no route returns it`);
});

test('each GET route answers with exactly the field list of its shape', async () => {
  const s = scratch();
  try {
    // A stream route answers an event stream, not JSON: the StreamFrame test below holds it to its list.
    // InstallApkRedirect is a 302 redirect with no response body.
    for (const route of ROUTES.filter(candidate => candidate.method === 'GET' && !candidate.stream && candidate.path !== '/install/{slug}/android')) {
      const answer = await callGet(route, s.ctx);
      assert.equal(answer.status, 200, routeKey(route));
      assert.deepEqual(fieldDiff(contract.shapes[route.shape], shapeFields(route.shape, answer.body)), [], routeKey(route));
    }
  } finally { s.cleanup(); }
});

test('each POST route answers its success status with exactly the field list of its shape', async () => {
  assert.ok(postRoutes().length > 0);
  for (const route of postRoutes()) {
    const s = scratch();
    try {
      const answer = await callPost(route, s.ctx);
      assert.equal(answer.status, sampleOf(route).status, routeKey(route));
      assert.deepEqual(fieldDiff(contract.shapes[route.shape], shapeFields(route.shape, answer.body)), [], routeKey(route));
    } finally { s.cleanup(); }
  }
  assert.throws(() => sampleBody({ method: 'POST', path: '/ghost' }), /no request body sample for POST \/ghost/);
});

test('the Problem extensions of the document equal PROBLEM_EXTENSIONS both ways, and the live answers carry them', async () => {
  assert.ok(Object.keys(contract.extensions).length > 0, 'the table parsed');
  assert.deepEqual(contract.extensions, Object.fromEntries(Object.entries(PROBLEM_EXTENSIONS).map(([code, fields]) => [code, [...fields]])));
  for (const code of Object.keys(PROBLEM_EXTENSIONS)) assert.ok(code in contract.codes, `${code} is described as an error code`);
  const s = scratch();
  try {
    const route = ROUTES.find(candidate => candidate.method === 'POST' && candidate.path === '/registry/resources');
    const post = body => handle({ method: 'POST', url: route.path, body }, s.ctx);
    const base = sampleBody(route);
    assert.equal((await post(base)).status, 201);
    // A service that is stopping answers every lease request 503 HUB_API_RESTARTING.
    const waits = createLeaseWaits();
    await waits.shutdown();
    const lease = ROUTES.find(candidate => candidate.method === 'POST' && candidate.path === '/leases');
    const answers = {
      HUB_REGISTRY_CONFLICT: await post({ ...base, name: 'other', identity: { model: 'x' }, if_rev: 0 }),
      HUB_REGISTRY_DUPLICATE: await post({ ...base, name: 'other' }),
      HUB_API_RESTARTING: await handle({ method: 'POST', url: lease.path, body: sampleBody(lease) }, { ...s.ctx, waits }),
      // A deploy job's place in line is refused from the id alone, naming the run to cancel.
      HUB_FORCE_RELEASE_JOB: await handle({ method: 'POST', url: '/leases/job:o%2Fr%2341.1%2Fandroid/force-release', body: { why: 'contract', holder: 'contract-test' } }, s.ctx),
      // A push whose events do not continue the replica at its settled size is a gap, with the size to push from.
      HUB_REPLICA_GAP: await handle({ method: 'POST', url: '/agent/push', body: { format: 1, host: 'mac', host_id: null, boot: '0123456789ab', seq: 1, sent_at: '2026-11-26T10:00:00.000Z', status: null, readings: null, events: { month: '2026-11', from_offset: 5, lines: ['{"format":1}\n'] } } }, s.ctx),
    };
    assert.deepEqual(Object.keys(answers).sort(), Object.keys(PROBLEM_EXTENSIONS).sort(), 'every extension code has a live answer here');
    for (const [code, answer] of Object.entries(answers)) {
      assert.equal(answer.body.code, code);
      assert.deepEqual(fieldDiff([...contract.shapes.Problem, ...contract.extensions[code]], flatten(answer.body)), [], code);
    }
    // The base answer of any other error is exactly Problem.
    assert.deepEqual(fieldDiff(contract.shapes.Problem, flatten((await post({ ...base, name: 'Bad Name' })).body)), []);
  } finally { s.cleanup(); }
});

test('flatten: arrays of objects are unions of item paths, scalar and empty arrays are leaves, open prefixes are one leaf', () => {
  assert.deepEqual(flatten({ a: 1, b: { c: 2 } }), ['a', 'b.c']);
  assert.deepEqual(flatten({ rows: [{ id: 1, tags: ['x'] }, { id: 2, extra: { deep: 1 } }] }), ['rows[].extra.deep', 'rows[].id', 'rows[].tags']);
  assert.deepEqual(flatten({ list: [], names: ['a', 'b'], mixed: [{ a: 1 }, 2] }), ['list', 'mixed', 'names']);
  const open = new Set(['rows[].caps', 'rows[].ident']);
  const doc = { rows: [{ id: 1, caps: { api_level: 34 }, ident: null }, { id: 2, caps: {}, ident: { serial: 'x' } }] };
  assert.deepEqual(flatten(doc, '', open), ['rows[].caps.*', 'rows[].id', 'rows[].ident.*']);
  assert.deepEqual(flatten({ caps: { a: 1 } }, '', new Set(['caps'])), ['caps.*']);
  assert.deepEqual([...openPrefixes(['rows[].id', 'rows[].caps.*', 'x.*'])].sort(), ['rows[].caps', 'x']);
  assert.deepEqual(fieldDiff(['rows[].id', 'rows[].caps.*'], flatten({ rows: [{ id: 1, caps: {} }] }, '', new Set(['rows[].caps']))), []);
  assert.equal(fieldDiff(['rows[].id'], flatten({ rows: [{ id: 1, extra: 2 }] })).length, 1);
});

test('flatten: a map prefix names its keys, so any keyed object is pinned exactly', () => {
  const doc = ['hosts.{host}.phones[].device', 'hosts.{host}.inventory.*', 'hosts.{host}.locks[].phone.*', 'stale.*', 'format'];
  const maps = mapPrefixes(doc);
  assert.deepEqual([...maps], [['hosts', 'host']]);
  const open = openPrefixes(doc);
  assert.deepEqual(flatten({ hosts: { linux: { phones: [{ device: 's24' }], inventory: { xvfb: [] }, locks: [{ phone: null }] } } }, '', open, maps), ['hosts.{host}.inventory.*', 'hosts.{host}.locks[].phone.*', 'hosts.{host}.phones[].device']);
  // Every host is held to the same fields: a second host adds nothing, and a field one host lacks or adds is a difference.
  const two = flatten({ hosts: { linux: { phones: [{ device: 's24' }] }, mac: { phones: [{ device: 'ipad' }] } } }, '', open, maps);
  assert.deepEqual(two, ['hosts.{host}.phones[].device']);
  assert.deepEqual(fieldDiff(['hosts.{host}.phones[].device'], flatten({ hosts: { linux: { phones: [{ device: 's24' }] }, mac: { phones: [{ device: 'i', extra: 1 }] } } }, '', new Set(), maps)), ['hosts.{host}.phones[].extra is in the response but not in the document']);
  assert.deepEqual(flatten({ hosts: {}, stale: {} }, '', open, maps), ['stale.*']);
  assert.deepEqual(flatten({ a: { b: 1 } }, '', new Set(), new Map([['', 'k']])), ['{k}.b']);
  assert.deepEqual([...mapPrefixes(['a.b', 'x[].{id}.y'])], [['x[]', 'id']]);
});

test('GET /status is in the route table and its live answer\'s key set is the document\'s list exactly, hosts.linux the one host', async () => {
  const route = ROUTES.find(candidate => routeKey(candidate) === 'GET /status');
  assert.equal(contract.shapeOf['GET /status'], 'Status');
  assert.equal(route.shape, 'Status');
  const s = scratch();
  try {
    const answer = await callGet(route, s.ctx);
    assert.equal(answer.status, 200);
    assert.deepEqual(Object.keys(answer.body), ['format', 'contract', 'hosts', 'registry', 'stale', 'signals', 'checked_at']);
    assert.deepEqual(Object.keys(answer.body.hosts), ['linux']);
    assert.deepEqual(fieldDiff(contract.shapes.Status, shapeFields('Status', answer.body)), []);
    // The sample is rich enough to pin the fields that only some rows have.
    const live = shapeFields('Status', answer.body);
    for (const field of ['hosts.{host}.locks[].expected_end', 'hosts.{host}.waiters[].request', 'hosts.{host}.waiters[].positions.*', 'hosts.{host}.reservations[].grace.*', 'hosts.{host}.emulators[].avd']) assert.ok(live.includes(field), field);
  } finally { s.cleanup(); }
});

// Story 9.2: the Host Agent's own section. Its route table is held equal to AGENT_ROUTES (method, path and shape), `/health` answers exactly
// AgentHealth, and `/status` answers a view whose every key is in HostView and whose root keys are exactly the six v1a lists. An empty list
// is one leaf (`phones`), so a list counts as documented when any HostView field starts with it.
const agentKey = route => `${route.method} ${route.path}`;
const documented = (fields, path) => fields.includes(path) || fields.some(field => field.startsWith(`${path}[].`) || field.startsWith(`${path}.`));

function agentScratch() {
  const root = mkdtempSync(join(tmpdir(), 'host-agent-contract-'));
  const env = { PATH: process.env.PATH, HOME: root, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events') };
  const { udid, model } = loadDevices({}).ios;
  const ipad = { result: { devices: [{ identifier: 'IPAD', hardwareProperties: { udid, reality: 'physical', productType: model }, connectionProperties: { pairingState: 'paired', tunnelState: 'connected' }, deviceProperties: { developerModeStatus: 'enabled', bootState: 'booted' } }] } };
  const ctx = { env, policy: loadPolicy().policy, routes: AGENT_ROUTES, devices: structuredClone(loadDevices({})), qaDevices: () => [], hostKey: () => 'mac', inventory: () => ({ adb_servers: [], emulators: [], xvfb: [] }), devicectl: () => ipad, log: { out: () => {}, err: () => {} } };
  return { root, env, ctx, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('the Host Agent table of the document equals AGENT_ROUTES both ways, each with its shape, and the Hold routes keep the Hub API\'s shapes', () => {
  assert.ok(contract.agentRoutes.length > 0, 'the agent table parsed');
  assert.deepEqual(routeDiff(contract.agentRoutes, AGENT_ROUTES.map(agentKey)), []);
  for (const route of AGENT_ROUTES) {
    assert.equal(contract.agentShapeOf[agentKey(route)], route.shape, agentKey(route));
    assert.ok(contract.shapes[route.shape]?.length > 0, `${route.shape} has a field list`);
  }
  for (const route of AGENT_ROUTES.filter(candidate => !['AgentHealth', 'HostView', 'AgentSync'].includes(candidate.shape))) {
    assert.equal(ROUTES.find(candidate => routeKey(candidate) === agentKey(route))?.shape, route.shape, `${agentKey(route)} is the Hub API's route`);
  }
  for (const route of ROUTES.filter(candidate => !candidate.path.startsWith('/registry') && !['/resources', '/resources/{id}', '/pools', '/discovery', '/identity/verify', '/stream', '/history', '/utilisation', '/capacity', '/health', '/status', '/agent/push', '/install/{slug}/android'].includes(candidate.path))) {
    assert.ok(AGENT_ROUTES.some(candidate => agentKey(candidate) === routeKey(route)), `${routeKey(route)} is a Hold route the agent serves`);
  }
});

test('the agent\'s GET /health keys are exactly AgentHealth', async () => {
  const s = agentScratch();
  try {
    const answer = await handle({ method: 'GET', url: '/health' }, s.ctx);
    assert.equal(answer.status, 200);
    assert.deepEqual(fieldDiff(contract.shapes.AgentHealth, flatten(answer.body)), []);
    assert.ok(!('registry' in answer.body));
  } finally { s.cleanup(); }
});

test('the agent\'s GET /status is a HostView: the six v1a lists at the root, every key in the document', async () => {
  const s = agentScratch();
  try {
    const now = Date.now();
    const iso = ms => new Date(ms).toISOString();
    await acquireLease('mac-ios', { holder: 'contract-held', why: 'contract', forMs: 600_000, id: 'agent-held', env: s.env, log: () => {} });
    reserve('mac-ios', { env: { ...s.env, GITHUB_REPOSITORY: 'acme/app', GITHUB_RUN_ID: '79' }, log: () => {} });
    mkdirSync(join(s.env.HUB_LOCK_DIR, 'mac-ios.queue'), { recursive: true });
    writeFileSync(join(s.env.HUB_LOCK_DIR, 'mac-ios.queue', `${String(now).padStart(15, '0')}-000001-00000001.json`), JSON.stringify(buildTicket('lease', { env: s.env, requested: now, lease_id: 'agent-wait', holder: 'contract-wait', why: 'contract', expires_at: iso(now + 600_000) })));
    const answer = await handle({ method: 'GET', url: '/status' }, s.ctx);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(Object.keys(answer.body), ['phones', 'locks', 'waiters', 'reservations', 'inventory', 'emulators']);
    const fields = contract.shapes.HostView;
    const live = shapeFieldsOf(fields, answer.body);
    for (const path of live) assert.ok(documented(fields, path), `${path} is in the response but not in HostView`);
    for (const field of ['locks[].lock', 'locks[].reachability.*', 'waiters[].since', 'reservations[].run_key']) assert.ok(live.includes(field), `the sample is rich enough for ${field}`);
    for (const root of ['phones', 'locks', 'waiters', 'reservations', 'inventory', 'emulators']) assert.ok(fields.some(field => field.startsWith(`${root}[].`) || field.startsWith(`${root}.`)), `HostView documents ${root}`);
    // HostView is Status's `hosts.{host}.` list, unprefixed: nothing in one is missing from the other.
    const status = contract.shapes.Status.filter(field => field.startsWith('hosts.{host}.')).map(field => field.slice('hosts.{host}.'.length));
    assert.deepEqual(fieldDiff(status, fields), []);
  } finally { s.cleanup(); }
});

// Story 10.1: `POST /agent/sync` hands the agent the replica sizes and makes it push. Its answer's key set is exactly
// AgentSync, and a bad body is HUB_USAGE 400 with `bad-body` or `bad-replica`.
test('the agent\'s POST /agent/sync keys are exactly AgentSync, and a bad body is refused', async () => {
  const s = agentScratch();
  try {
    const ctx = { ...s.ctx, sync: async replica => ({ pushed: true, synced: true, replica }) };
    const answer = await handle({ method: 'POST', url: '/agent/sync', body: { replica: { '2026-11': 120 } } }, ctx);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(fieldDiff(contract.shapes.AgentSync, flatten(answer.body, '', openPrefixes(contract.shapes.AgentSync))), []);
    const cases = [
      ['bad-body', null], ['bad-body', { replica: {}, extra: 1 }], ['bad-body', {}], ['bad-body', []],
      ['bad-replica', { replica: [] }], ['bad-replica', { replica: 'x' }], ['bad-replica', { replica: { '2026-13': 1 } }], ['bad-replica', { replica: { '2026-11': -1 } }], ['bad-replica', { replica: { '2026-11': 1.5 } }],
    ];
    for (const [reason, body] of cases) {
      const refusal = await handle({ method: 'POST', url: '/agent/sync', body }, ctx);
      assert.equal(refusal.status, 400, `${reason} ${JSON.stringify(refusal.body)}`);
      assert.equal(refusal.body.code, 'HUB_USAGE');
      assert.equal(refusal.body.exit, 2);
      assert.equal(refusal.body.reason, reason);
    }
  } finally { s.cleanup(); }
});

test('GET /stream\'s frames carry exactly the StreamFrame list, and each frame\'s status is the Status list', async () => {
  const route = ROUTES.find(candidate => routeKey(candidate) === 'GET /stream');
  assert.equal(contract.shapeOf['GET /stream'], 'StreamFrame');
  assert.equal(route.shape, 'StreamFrame');
  const s = scratch();
  try {
    await prepareStatus(s.ctx);   // the rich state the Status list needs, so its documents are held to the whole list
    const sinks = [];
    const open = async headers => {
      const answer = await handle({ method: 'GET', url: '/stream', headers }, s.ctx);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      const sink = { text: '', on() {}, write(chunk) { this.text += chunk; return true; }, end() {} };
      answer.stream.open(sink);
      sinks.push(sink);
      return sink;
    };
    const ready = await open({});
    const document = JSON.parse(ready.text.split('\n').find(line => line.startsWith('data: ')).slice(6)).status;
    s.ctx.stream.status(document);
    s.ctx.stream.event({ id: 'host/2026-11/0', offset: 0, event: { ts: '2026-11-25T09:00:00.000Z', kind: 'lease', resource: 's24' } });
    await open({ 'last-event-id': 'bogus' });
    const frames = sinks.flatMap(sink => sink.text.split('\n\n').filter(block => block.includes('\ndata: ')).map(block => JSON.parse(/^data: (.*)$/m.exec(block)[1])));
    assert.deepEqual(new Set(frames.map(frame => frame.type)), new Set(['ready', 'status', 'event', 'reset']));
    const open2 = openPrefixes(contract.shapes.StreamFrame);
    const union = new Set(frames.flatMap(frame => flatten(frame, '', open2)));
    assert.deepEqual(fieldDiff(contract.shapes.StreamFrame, [...union]), []);
    for (const frame of frames) {
      assert.deepEqual(Object.keys(frame).slice(0, 4), ['type', 'seq', 'key', 'at'], frame.type);
      if ('status' in frame) assert.deepEqual(fieldDiff(contract.shapes.Status, shapeFields('Status', frame.status)), [], frame.type);
    }
  } finally { s.ctx.stream.close(); s.cleanup(); }
});

test('samplePath substitutes route parameters and fails on one it has no sample for', () => {
  assert.equal(samplePath('/resources/{id}'), '/resources/s26');
  assert.equal(samplePath('/health'), '/health');
  assert.throws(() => samplePath('/x/{ghost}'), /no sample for the route parameter \{ghost\}/);
});

test('an error answers with exactly the Problem field list', async () => {
  const s = scratch();
  try {
    const answer = await handle({ method: 'GET', url: '/nope' }, s.ctx);
    assert.equal(answer.status, 404);
    assert.deepEqual(fieldDiff(contract.shapes.Problem, flatten(answer.body)), []);
    const wrongMethod = await handle({ method: 'DELETE', url: '/health' }, s.ctx);
    assert.deepEqual(fieldDiff(contract.shapes.Problem, flatten(wrongMethod.body)), []);
  } finally { s.cleanup(); }
});

test('every key, in the document and in a response, is snake_case', async () => {
  const s = scratch();
  try {
    // `[]`, `*` and `{name}` are notation, not keys.
    const keysOf = path => path.split('.').filter(key => !/^\{[a-z_]+\}$/.test(key)).map(key => key.replace(/\[\]$/, '')).filter(key => key !== '*');
    const keys = new Set(Object.values(contract.shapes).flat().flatMap(keysOf));
    for (const route of ROUTES.filter(candidate => candidate.method === 'GET' && !candidate.stream)) {
      const body = (await callGet(route, s.ctx)).body;
      for (const path of shapeFields(route.shape, body)) for (const key of keysOf(path)) keys.add(key);
    }
    for (const route of postRoutes()) {
      const t = scratch();
      try {
        const body = (await callPost(route, t.ctx)).body;
        for (const path of shapeFields(route.shape, body)) for (const key of keysOf(path)) keys.add(key);
      } finally { t.cleanup(); }
    }
    for (const fields of Object.values(contract.extensions)) for (const field of fields) keys.add(field);
    for (const key of keys) assert.match(key, SNAKE, key);
    assert.ok(keys.size > 5);
  } finally { s.cleanup(); }
});

test('the error codes of the document are in the exit table, with the same exit', () => {
  assert.ok(Object.keys(contract.codes).length > 0, 'the table parsed');
  for (const [code, exit] of Object.entries(contract.codes)) assert.equal(EXIT_CODES[code], exit, code);
  for (const code of Object.keys(EXIT_CODES).filter(name => name.startsWith('HUB_API_') || name === 'HUB_NO_ROUTE')) assert.ok(code in contract.codes, `${code} is in the exit table but not in the document`);
});

test('the document pins the Holocene module and its mirrored routes', () => {
  const text = readFileSync(DOC, 'utf8');
  const headings = [...text.matchAll(/^## (.+)$/gm)];
  assert.equal(headings.at(-1)?.[1], 'The Holocene module', 'module section is last');
  const section = text.slice(headings.at(-1).index);
  for (const term of ['`mobile-deploy-hub`', 'MOBILE_DEPLOY_HUB_API_URL', 'http://127.0.0.1:8794', 'HUB_NO_ROUTE', 'no-route', 'since', 'stale.mac']) {
    assert.ok(section.includes(term), `module section names ${term}`);
  }
  assert.ok(section.includes("The page reads `capacity` and `utilisation` only when its panel opens, its window (1, 7, 14 or 30 days) changes or the operator refreshes, never on a stream frame, and renders the hub's figures as served (AD-54, AD-61)."));
  assert.doesNotMatch(section, /non-binding|proposal/i);
  assert.doesNotMatch(section, /^### |^\|/m, 'no shape heading or table');
  assert.match(section, /numeric `contract` 1 on both `\/health` and `\/status`/);
  assert.match(section, /either read at another contract answers 502 `MDH_CONTRACT` for that read, and every write is refused/);
  assert.match(section, /404 `HUB_NO_ROUTE` with reason `no-route` means the hub predates that route, while a 405 with reason `method` does not/);
  assert.match(section, /an absent `since` means the hub predates the field; a present `since: null` is a known field with no time/);
  assert.match(section, /`Status` and `StreamFrame` pass verbatim/);
  assert.match(section, /old or unreachable `stale\.mac` describes the Mac's view, never a down hub/);
  const routes = [...section.matchAll(/`(GET \/[^`]+)`/g)].map(match => match[1]);
  for (const route of routes) assert.ok(contract.routes.includes(route), `${route} is not in the Routes table`);
  for (const route of ['GET /health', 'GET /status', 'GET /stream', 'GET /discovery', 'GET /resources', 'GET /pools', 'GET /capacity', 'GET /utilisation', 'GET /history', 'GET /leases/{id}']) {
    assert.ok(routes.includes(route), `module section does not name ${route}`);
  }
  const posts = [...section.matchAll(/`(POST \/[^`]+)`/g)].map(match => match[1]);
  const expectedPosts = ['POST /leases', 'POST /leases/{id}/extend', 'POST /leases/{id}/release', 'POST /leases/{id}/force-release', 'POST /reservations/{run_key}/force-release', 'POST /requests/{id}/cancel', 'POST /registry/resources', 'POST /registry/resources/{id}', 'POST /registry/resources/{id}/retire'];
  for (const route of posts) assert.ok(contract.routes.includes(route), `${route} is not in the Routes table`);
  assert.deepEqual(posts.toSorted(), expectedPosts.toSorted());
  assert.ok(ACTOR_VIA.includes('control-surface'));
  assert.match(section, /`actor` `\{holder, via: "control-surface"\}`, with `holder` the signed-in person/);
  assert.match(section, /No Hold body carries `host`/);
  assert.match(section, /Reservation cancel names its lock by `name`/);
  assert.match(section, /forwards `why` as given/);
  assert.ok(section.includes("An edit forwards `name`, `capabilities` and `identity`, so the hub's refusal of an identity edit reaches the page; `id`, `lock`, `kind` and `host` are dropped."));
  assert.match(section, /Hub problems pass through unchanged/);
  assert.match(section, /actor's `holder` is the `X-Forwarded-User` header set by the edge's google-auth, recorded verbatim/, 'identity header and verbatim actor');
  assert.match(section, /write without a usable header is refused 403 `MDH_NO_IDENTITY` and never forwarded; reads stay open/, 'identity refusal and open reads');
  assert.match(section, /release rather than force-release is the module's `ownHolders` config, never a hub rule; the hub has no holder check/, 'ownership is module configuration, not hub authority');
  assert.match(section, /Each module call class has its own bound, and the browser closing never aborts a forwarded write/, 'class bounds and browser disconnect');
  assert.match(section, /write that times out after it was sent answers 504 `MDH_UNKNOWN`, meaning it may have applied \(the `HUB_API_UNKNOWN` meaning\); a page client must resolve it from the board and never repeat it/, 'ambiguous writes');
  assert.match(section, /page mints a fresh `l-` or `e-` id before each submit and the module forwards it unchanged, so a repeat of the same id and holder can never take a second Lease/, 'fresh lease ids');
  assert.ok(section.includes('The page never places a queued wait: its Lease body carries no `wait_ms`, and the module drops one if sent, so no Hold depends on a browser tab (AD-37).'), 'page leases never queue');
  assert.match(section, /holder is never mapped to an agent, pane or project/, 'holders are not mapped');
  assert.match(section, /module answers the signed-in holder and the holders `ownHolders` maps to it at its own identity read, `\/api\/modules\/mobile-deploy-hub\/identity`, as `\{holder, own\}` \(`holder` null and `own` empty without an identity\), never calling the hub/, 'module identity read');
});

// Story 11.10 (AD-57, AD-58, AD-59, AD-64): every additive field Epic 11 ships has a dated note at the top of the document, and so has the Story 11.9
// forward by `name`. A reader of the document finds each in the notes before the first `##` heading, never only in a spec.
test('the document keeps a 2026-11-28 note for every additive field Epic 11 ships, and for the Story 11.9 forward by name', () => {
  const text = readFileSync(DOC, 'utf8');
  const head = text.slice(0, text.indexOf('\n## '));
  const notes = head.split(/\n\n/).filter(paragraph => /^(Additive|Behaviour) note, 2026-11-28 \(Story 11\.\d+/.test(paragraph));
  assert.ok(notes.length >= 6, `${notes.length} dated notes for Epic 11`);
  for (const field of ['claimant_kind', 'holds', 'holds_more', 'since', 'delivered', 'signals']) {
    assert.ok(notes.some(note => note.includes(`\`${field}\``)), `no 2026-11-28 note names \`${field}\``);
  }
  const forward = notes.find(note => /^Behaviour note, 2026-11-28 \(Story 11\.9/.test(note));
  assert.ok(forward !== undefined, 'the Story 11.9 behaviour note');
  assert.match(forward, /`POST \/reservations\/\{run_key\}\/force-release`/);
  assert.match(forward, /forwarded by its body's `name`/);
  for (const [story, field] of [['11.2', 'claimant_kind'], ['11.3', 'holds'], ['11.4', 'delivered'], ['11.5', 'since'], ['11.7', 'signals']]) {
    const note = notes.find(candidate => candidate.startsWith(`Additive note, 2026-11-28 (Story ${story}`));
    assert.ok(note !== undefined && note.includes(`\`${field}\``), `Story ${story} has its own dated note naming \`${field}\``);
    assert.match(note, /`contract` stays 1/, `Story ${story}'s note says contract stays 1`);
  }
});

// ---- Story 10.4: contract 1 is frozen, a floor under the document ----

// What a freeze file holds, projected from a parsed document: every route (with its shape and `Calls`), every shape's field list, every error code
// with its exit and every problem extension's members. `contract-freeze.json` was written once from this (and is hand-owned since: the test never
// writes it, so a document that loses something cannot take the baseline down with it).
export function freezeOf(parsed, frozenAt) {
  const rows = (routes, shapeOf, callsOf) => Object.fromEntries(routes.map(key => [key, { shape: shapeOf[key], calls: callsOf[key] }]));
  return {
    contract: parsed.version,
    frozen_at: frozenAt,
    routes: rows(parsed.routes, parsed.shapeOf, parsed.callsOf),
    agent_routes: rows(parsed.agentRoutes, parsed.agentShapeOf, parsed.agentCallsOf),
    shapes: Object.fromEntries(Object.entries(parsed.shapes).map(([name, fields]) => [name, [...fields]])),
    codes: { ...parsed.codes },
    extensions: Object.fromEntries(Object.entries(parsed.extensions).map(([code, members]) => [code, [...members]])),
  };
}

// What the document lost of a freeze, as readable strings (empty when every frozen route, shape field, code and extension member is still there; an
// addition is never a difference). A document of another contract version is one difference and nothing else: a new version needs a new freeze file.
export function freezeDiff(frozen, parsed) {
  if (parsed.version !== frozen.contract) return [`the document is contract ${parsed.version} but the freeze is contract ${frozen.contract}: a new contract version needs a new freeze file (contract-freeze.json is contract ${frozen.contract}'s, and is never edited to follow the document)`];
  const out = [];
  const routes = (label, frozenRows, routesOf, shapeOf, callsOf) => {
    for (const [key, row] of Object.entries(frozenRows)) {
      if (!routesOf.includes(key)) { out.push(`${label} route ${key} is frozen but missing from the document`); continue; }
      if (shapeOf[key] !== row.shape) out.push(`${label} route ${key} was frozen with shape ${row.shape}, the document says ${shapeOf[key]}`);
      if (callsOf[key] !== row.calls) out.push(`${label} route ${key} was frozen calling ${row.calls}, the document says ${callsOf[key]}`);
    }
  };
  routes('Hub API', frozen.routes, parsed.routes, parsed.shapeOf, parsed.callsOf);
  routes('Host Agent', frozen.agent_routes, parsed.agentRoutes, parsed.agentShapeOf, parsed.agentCallsOf);
  for (const [name, fields] of Object.entries(frozen.shapes)) {
    if (!Object.hasOwn(parsed.shapes, name)) { out.push(`shape ${name} is frozen but missing from the document`); continue; }
    for (const field of fields) if (!parsed.shapes[name].includes(field)) out.push(`shape ${name} lost the field ${field}`);
  }
  for (const [code, exit] of Object.entries(frozen.codes)) {
    if (!Object.hasOwn(parsed.codes, code)) out.push(`error code ${code} is frozen but missing from the document`);
    else if (parsed.codes[code] !== exit) out.push(`error code ${code} was frozen with exit ${exit}, the document says ${parsed.codes[code]}`);
  }
  for (const [code, members] of Object.entries(frozen.extensions)) {
    if (!Object.hasOwn(parsed.extensions, code)) { out.push(`problem extension ${code} is frozen but missing from the document`); continue; }
    for (const member of members) if (!parsed.extensions[code].includes(member)) out.push(`problem extension ${code} lost the member ${member}`);
  }
  return out;
}

const FREEZE = JSON.parse(readFileSync(fileURLToPath(new URL('./contract-freeze.json', import.meta.url)), 'utf8'));

// The routes of contract 1 as v1b shipped them (the epic's set): the freeze file may not shrink below it.
const V1B_HUB = ['GET /health', 'GET /resources', 'GET /resources/{id}', 'GET /pools', 'GET /discovery', 'GET /status', 'GET /stream', 'GET /history', 'GET /utilisation', 'POST /agent/push', 'POST /registry/resources', 'POST /registry/resources/{id}', 'POST /registry/resources/{id}/retire', 'POST /leases', 'GET /leases/{id}', 'POST /leases/{id}/extend', 'POST /leases/{id}/release', 'POST /leases/{id}/force-release', 'POST /requests/{id}/cancel', 'POST /reservations/{run_key}/force-release'];
const V1B_AGENT = ['GET /health', 'GET /status', 'POST /agent/sync', 'POST /leases', 'GET /leases/{id}', 'POST /leases/{id}/extend', 'POST /leases/{id}/release', 'POST /leases/{id}/force-release', 'POST /requests/{id}/cancel', 'POST /reservations/{run_key}/force-release'];

test('contract 1 is frozen: the document still has everything contract-freeze.json lists, and the freeze lists the whole v1b set', () => {
  assert.equal(FREEZE.contract, 1);
  assert.match(FREEZE.frozen_at, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(freezeDiff(FREEZE, contract), []);
  assert.deepEqual(Object.keys(FREEZE.routes).sort(), [...V1B_HUB, 'GET /capacity'].sort(), 'the frozen Hub API routes are the v1b set and GET /capacity (Story 12.5)');
  assert.deepEqual(Object.keys(FREEZE.agent_routes).sort(), [...V1B_AGENT].sort(), 'the frozen Host Agent routes are the v1b set');
  for (const row of [...Object.values(FREEZE.routes), ...Object.values(FREEZE.agent_routes)]) assert.ok(row.shape && row.calls, JSON.stringify(row));
  for (const name of new Set([...Object.values(FREEZE.routes), ...Object.values(FREEZE.agent_routes)].map(row => row.shape))) assert.ok(FREEZE.shapes[name]?.length > 0, `${name} is frozen with its fields`);
  assert.ok(Object.keys(FREEZE.codes).length > 0 && Object.keys(FREEZE.extensions).length > 0);
});

test('the freeze is a floor: a removed field, a renamed route, a lost code or member is named, an addition passes, another version is refused', () => {
  const doc = () => structuredClone(contract);
  assert.deepEqual(freezeDiff(FREEZE, doc()), []);
  const some = (shape) => FREEZE.shapes[shape].at(-1);
  // A field removed from the document.
  const removed = doc();
  const field = some('Lease');
  removed.shapes.Lease = removed.shapes.Lease.filter(entry => entry !== field);
  assert.deepEqual(freezeDiff(FREEZE, removed), [`shape Lease lost the field ${field}`]);
  // A shape removed with its section.
  const gone = doc();
  delete gone.shapes.Cancel;
  assert.deepEqual(freezeDiff(FREEZE, gone), ['shape Cancel is frozen but missing from the document']);
  // A route renamed (the document and the table both say the new path).
  const renamed = doc();
  renamed.routes = renamed.routes.map(key => (key === 'GET /leases/{id}' ? 'GET /leases/{lease}' : key));
  assert.deepEqual(freezeDiff(FREEZE, renamed), ['Hub API route GET /leases/{id} is frozen but missing from the document']);
  const agentRenamed = doc();
  agentRenamed.agentRoutes = agentRenamed.agentRoutes.filter(key => key !== 'POST /agent/sync');
  assert.deepEqual(freezeDiff(FREEZE, agentRenamed), ['Host Agent route POST /agent/sync is frozen but missing from the document']);
  // A route whose shape or Calls changed is no longer the frozen one.
  const moved = doc();
  moved.shapeOf = { ...moved.shapeOf, 'GET /pools': 'Other' };
  moved.callsOf = { ...moved.callsOf, 'GET /pools': 'claims.statusView' };
  assert.equal(freezeDiff(FREEZE, moved).length, 2);
  // A code lost or its exit changed, an extension lost or one of its members.
  const code = Object.keys(FREEZE.codes)[0];
  const codes = doc();
  delete codes.codes[code];
  assert.deepEqual(freezeDiff(FREEZE, codes), [`error code ${code} is frozen but missing from the document`]);
  const exit = doc();
  exit.codes[code] += 1;
  assert.equal(freezeDiff(FREEZE, exit).length, 1);
  const [extension, [member]] = Object.entries(FREEZE.extensions)[0];
  const lost = doc();
  lost.extensions[extension] = lost.extensions[extension].filter(entry => entry !== member);
  assert.deepEqual(freezeDiff(FREEZE, lost), [`problem extension ${extension} lost the member ${member}`]);
  delete lost.extensions[extension];
  assert.deepEqual(freezeDiff(FREEZE, lost), [`problem extension ${extension} is frozen but missing from the document`]);
  // Additions pass: a new route (with its row), shape, field, code and extension member.
  const added = doc();
  added.routes.push('GET /ghost');
  added.shapeOf['GET /ghost'] = 'Ghost';
  added.callsOf['GET /ghost'] = 'claims.discover';
  added.shapes.Ghost = ['a'];
  added.shapes.Lease = [...added.shapes.Lease, 'new_field'];
  added.codes.HUB_NEW = 2;
  added.extensions[extension] = [...added.extensions[extension], 'new_member'];
  assert.deepEqual(freezeDiff(FREEZE, added), []);
  // Another version fails with one message that says a new version needs a new freeze file.
  const next = doc();
  next.version = 2;
  const refusal = freezeDiff(FREEZE, next);
  assert.equal(refusal.length, 1);
  assert.match(refusal[0], /a new contract version needs a new freeze file/);
});

// ---- Calls: each route runs one named library export ----

const CALLS_CELL = /^(claims|store|events|replica|receipt|capacity|s3|sigv4|enroll)\.([A-Za-z_$][\w$]*)$/;
const CALLS_MODULES = Object.freeze({
  enroll: '../device/enroll-validation.mjs',
  claims: '../device/claims.mjs',
  store: '../registry/store.mjs',
  events: '../ci/lib/events.mjs',
  replica: './replica.mjs',
  receipt: '../ci/lib/receipt.mjs',
  capacity: '../registry/capacity.mjs',
  s3: '../ci/lib/s3.mjs',
  sigv4: '../ci/lib/sigv4.mjs',
});
const HERE = dirname(fileURLToPath(import.meta.url));
const modulePath = key => resolve(HERE, CALLS_MODULES[key]);

// The non-test .mjs modules of the two services: what `Calls` must be imported by.
const serviceModules = () => ['hub-api', 'host-agent'].flatMap(dir => readdirSync(resolve(HERE, '..', dir)).filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs')).map(name => resolve(HERE, '..', dir, name)));

// Every `import { a, b as c } from '<spec>'` of a source, as [{names: ['a', 'b'], from: <absolute path>}]: the imported name, never the local alias.
export function importsOf(file, source = readFileSync(file, 'utf8')) {
  const out = [];
  for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']+)'/g)) {
    const names = match[1].replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').split(',').map(part => part.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
    out.push({ names, from: resolve(dirname(file), match[2]) });
  }
  return out;
}

test('importsOf reads named imports, multi-line lists and aliases', () => {
  const source = "import { a, b as c } from './x.mjs';\nimport {\n  d, // note\n  e as f,\n} from '../y.mjs';\nimport z from './z.mjs';";
  assert.deepEqual(importsOf('/r/s/m.mjs', source), [{ names: ['a', 'b'], from: '/r/s/x.mjs' }, { names: ['d', 'e'], from: '/r/y.mjs' }]);
});

test('every route of both tables has a Calls cell equal to its `calls`, an exported function that a service module imports', async () => {
  const imported = new Map();
  for (const file of serviceModules()) {
    for (const { names, from } of importsOf(file)) for (const name of names) imported.set(`${from}#${name}`, file);
  }
  const modules = Object.fromEntries(await Promise.all(Object.keys(CALLS_MODULES).map(async key => [key, await import(pathToFileURL(modulePath(key)).href)])));
  const tables = [
    ['Hub API', ROUTES, contract.routes, contract.callsOf],
    ['Host Agent', AGENT_ROUTES, contract.agentRoutes, contract.agentCallsOf],
  ];
  for (const [label, routes, docRoutes, docCalls] of tables) {
    assert.deepEqual(Object.keys(docCalls).sort(), [...docRoutes].sort(), `${label}: every row of the document table has a Calls cell`);
    for (const route of routes) {
      const key = routeKey(route);
      assert.equal(typeof route.calls, 'string', `${label} ${key} has \`calls\``);
      assert.equal(docCalls[key], route.calls, `${label} ${key}: the document's Calls cell equals the route's calls`);
      const cell = CALLS_CELL.exec(route.calls);
      assert.ok(cell, `${label} ${key}: "${route.calls}" is <module>.<export> of claims, store, events, replica, receipt or capacity`);
      const [, module, name] = cell;
      assert.equal(typeof modules[module][name], 'function', `${label} ${key}: ${route.calls} is an exported function`);
      assert.ok(imported.has(`${modulePath(module)}#${name}`), `${label} ${key}: no service module imports ${name} from ${CALLS_MODULES[module]}`);
    }
  }
  assert.deepEqual(contract.callsOf['POST /leases/{id}/force-release'], 'claims.serviceForceRelease');
  // The Calls legend names the six modules.
  const text = readFileSync(DOC, 'utf8');
  for (const [key, path] of Object.entries(CALLS_MODULES)) assert.ok(text.includes(`\`${key}\` (\`tools/${path.replace(/^\.\.\//, '').replace(/^\.\//, 'hub-api/')}\`)`), `the legend names ${key}`);
});

// ---- GET /capacity (Story 12.5): a Hub API route of contract 1, absent from the Host Agent, and no name is reserved ----

test('GET /capacity is a Hub API route of contract 1: in the document table and ROUTES with Calls capacity.estimate, in the freeze, 404 HUB_NO_ROUTE on the Host Agent, and nothing is reserved', async () => {
  const text = readFileSync(DOC, 'utf8');
  assert.equal(contract.version, 1);
  assert.ok(contract.routes.includes('GET /capacity'));
  assert.equal(contract.shapeOf['GET /capacity'], 'Capacity');
  assert.equal(contract.callsOf['GET /capacity'], 'capacity.estimate');
  assert.ok(!contract.agentRoutes.some(key => key.includes('/capacity')), 'the Host Agent table has no /capacity');
  assert.ok(!AGENT_ROUTES.some(route => route.path.includes('/capacity')));
  const route = ROUTES.find(candidate => routeKey(candidate) === 'GET /capacity');
  assert.deepEqual([route.calls, route.shape], ['capacity.estimate', 'Capacity']);
  assert.deepEqual(FREEZE.routes['GET /capacity'], { shape: 'Capacity', calls: 'capacity.estimate' });
  assert.ok(FREEZE.shapes.Capacity.length > 0);
  // `## Reserved` names no route: it says where `/capacity` went, and holds no table row.
  const reserved = text.split(/^## /m).find(section => section.startsWith('Reserved\n'));
  assert.ok(reserved, 'the Reserved section stays');
  assert.match(reserved, /`GET \/capacity`[^\n]*became a route of contract 1 in Story 12\.5/);
  assert.ok(!reserved.split('\n').some(line => line.startsWith('|')), 'no reserved name is listed');
  const agent = agentScratch();
  try {
    const answer = await handle({ method: 'GET', url: '/capacity' }, agent.ctx);
    assert.equal(answer.status, 404);
    assert.equal(answer.body.code, 'HUB_NO_ROUTE');
    assert.equal(answer.body.reason, 'no-route');
  } finally { agent.cleanup(); }
});

test('GET /capacity refuses its query with HUB_USAGE 400 and every reason, before anything is read', async () => {
  const s = scratch();
  try {
    for (const [url, reason] of [['/capacity?x=1', 'bad-query'], ['/capacity?pool=', 'bad-query'], ['/capacity?from=a&from=b', 'bad-query'], ['/capacity?from=nope', 'bad-range'], ['/capacity?from=2026-11-02&to=2026-11-01', 'bad-range'], ['/capacity?from=2020-01-01', 'bad-window'], ['/capacity?pool=phone&resource=s24', 'bad-target'], ['/capacity?pool=ghost', 'bad-target'], ['/capacity?resource=ghost', 'bad-target']]) {
      const answer = await handle({ method: 'GET', url }, s.ctx);
      assertProblem(answer, url);
      assert.deepEqual([answer.status, answer.body.code, answer.body.reason, answer.body.exit], [400, 'HUB_USAGE', reason, 2], url);
    }
    assert.ok(!existsSync(s.ctx.env.HUB_EVENT_DIR) || eventFiles(s.ctx).length === 0, 'no refusal wrote or read a month');
    const unknown = await handle({ method: 'GET', url: '/capacity' }, { ...s.ctx, hostKey: unknownHost });
    assertProblem(unknown, 'GET /capacity on a host that does not know its key');
    assert.deepEqual([unknown.status, unknown.body.code, unknown.body.reason], [503, 'HUB_HOST_UNKNOWN', 'host-unknown']);
  } finally { s.cleanup(); }
});

test('GET /capacity logs one HUB_CAPACITY line on the out seam and a refusal logs none', async () => {
  const s = scratch();
  try {
    const lines = [];
    const ctx = { ...s.ctx, log: { out: line => lines.push(line), err: () => {} } };
    const state = await prepareHistory(ctx);
    try {
      assert.equal((await handle({ method: 'GET', url: '/capacity?pool=phone' }, ctx)).status, 200);
      assert.equal((await handle({ method: 'GET', url: '/capacity?pool=phone' }, ctx)).status, 200);
      assert.equal((await handle({ method: 'GET', url: '/capacity?nope=1' }, ctx)).status, 400);
    } finally { afterHistory(state); }
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^HUB_CAPACITY target=pool:phone window=\S+\/\S+ ms=\d+ cached=false$/);
    assert.match(lines[1], /cached=true$/);
  } finally { s.cleanup(); }
});

// ---- every refusal is the same envelope, on every route ----

const PROBLEM_KEYS = new Set(contract.shapes.Problem);
function assertProblem(answer, label) {
  assert.ok(answer.status >= 400 && answer.status < 600, `${label}: status ${answer.status} ${JSON.stringify(answer.body)}`);
  assert.equal(answer.headers['Content-Type'], 'application/problem+json', label);
  const { body } = answer;
  assert.deepEqual(fieldDiff([...PROBLEM_KEYS, ...(contract.extensions[body.code] ?? [])], flatten(body)), [], `${label}: the keys are Problem plus the code's extensions`);
  assert.ok(typeof body.code === 'string' && body.code !== '', `${label}: code`);
  assert.ok(Number.isInteger(body.exit), `${label}: exit`);
  assert.ok(typeof body.reason === 'string' && body.reason !== '', `${label}: reason`);
  assert.equal(body.status, answer.status, label);
}

const POST_REFUSAL_PARAMS = Object.freeze({ id: 'contract-1', run_key: 'acme--app--77' });
const unknownHost = () => { throw Object.assign(new Error('this host does not know which host it is'), { code: 'HUB_HOST_UNKNOWN' }); };
// How each GET route refuses (a GET route with no entry fails): its `url`, over PARAM_SAMPLES, and `ctx` (what to change in the scratch); null for a route that has no refusal
// to give (it answers whatever state it is in).
const GET_REFUSALS = Object.freeze({
  hub: {
    '/health': null,
    '/resources': null,
    '/resources/{id}': { url: '/resources/ghost' },
    '/pools': null,
    '/discovery': { ctx: { hostKey: unknownHost } },
    '/status': { ctx: { hostKey: unknownHost } },
    '/stream': { ctx: { hostKey: unknownHost } },
    '/history': { url: '/history?bogus=1' },
    '/utilisation': { url: '/utilisation' },
    '/capacity': { url: '/capacity?bogus=1' },
    '/leases/{id}': { url: '/leases/ghost' },
    '/install/{slug}/android': { url: '/install/unknown-slug/android' },
  },
  agent: {
    '/health': null,
    '/status': { ctx: { hostKey: unknownHost } },
    '/leases/{id}': { url: '/leases/ghost' },
  },
});

test('every refusal of every route is application/problem+json with exactly the Problem fields: POST with a body that is no object, GET of a missing thing, GET /nope, a wrong method', async () => {
  const sides = [['hub', 'Hub API', ROUTES, scratch], ['agent', 'Host Agent', AGENT_ROUTES, agentScratch]];
  for (const [side, label, routes, make] of sides) {
    const s = make();
    try {
      for (const route of routes) {
        const key = `${label} ${routeKey(route)}`;
        const path = samplePath(route.path, { ...PARAM_SAMPLES, ...POST_REFUSAL_PARAMS });
        if (route.method === 'POST') assertProblem(await handle({ method: 'POST', url: path, body: [] }, s.ctx), `${key} with []`);
        else {
          assert.ok(Object.hasOwn(GET_REFUSALS[side], route.path), `no refusal entry for ${key}: add it to GET_REFUSALS`);
          const entry = GET_REFUSALS[side][route.path];
          if (entry !== null) assertProblem(await handle({ method: 'GET', url: entry.url ?? path, headers: {} }, { ...s.ctx, ...entry.ctx }), `${key} refusal`);
        }
        const wrong = await handle({ method: 'DELETE', url: path }, s.ctx);
        assertProblem(wrong, `${key} with DELETE`);
        assert.equal(wrong.status, 405, `${key} with DELETE`);
        assert.ok(wrong.headers.Allow, `${key} with DELETE names its Allow`);
        assert.equal(wrong.body.reason, 'method');
      }
      const missing = await handle({ method: 'GET', url: '/nope' }, s.ctx);
      assertProblem(missing, `${label} GET /nope`);
      assert.deepEqual([missing.status, missing.body.code, missing.body.reason], [404, 'HUB_NO_ROUTE', 'no-route']);
    } finally { s.cleanup(); }
  }
});

// ---- GET /install/{slug}/android contract tests ----

// A fake S3 server for testing the install endpoint. It serves latest.json and APK objects.
function createFakeS3({ latestText = null, apkExists = true, credentials = { access: 'TESTACCESS', secret: 'testsecret123' } } = {}) {
  const base = 'http://127.0.0.1:9012';
  const bucket = 'builds';
  return async (input, { signal, headers } = {}) => {
    const url = new URL(input);
    const key = url.pathname.replace(`/${bucket}/`, '');
    if (key === 'latest.json' || key.endsWith('/latest.json')) {
      if (!latestText) {
        return new Response(null, { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(latestText, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' } });
    }
    if (key.endsWith('.apk')) {
      if (!apkExists) {
        return new Response(null, { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      // Return a fake APK response
      return new Response('fake apk content', { status: 200, headers: { 'Content-Type': 'application/vnd.android.package-archive' } });
    }
    return new Response(null, { status: 404 });
  };
}

// Sample latest.json text for tower-of-lost-things with a private Android build
function sampleLatestText({ slug = 'tower-of-lost-things', version = '0.2.2', code = 4, androidUrl = null } = {}) {
  const base = 'https://s3.delo.sh/builds';
  const key = `${slug}/${version}/${slug}-${version}-${code}.apk`;
  const url = androidUrl ?? `${base}/${key}`;
  const androidRun = { repo: 'delorenj/tower-of-lost-things', id: '37940000000', attempt: 1, url: 'https://github.com/delorenj/tower-of-lost-things/actions/runs/37940000000' };
  const androidCorrelation = '6f1c2b44-0d1e-5a7b-9c3d-2e4f5a6b7c8d';
  const androidCommit = 'b'.repeat(40);
  const iosRun = { repo: 'delorenj/tower-of-lost-things', id: '37940000001', attempt: 1, url: 'https://github.com/delorenj/tower-of-lost-things/actions/runs/37940000001' };
  const iosCorrelation = '7f1c2b44-0d1e-5a7b-9c3d-2e4f5a6b7c8e';
  const iosCommit = 'c'.repeat(40);
  return JSON.stringify({
    schema: 1,
    slug,
    name: 'Tower of Lost Things',
    version,
    commit: 'b'.repeat(40),
    hub_ref: 'v1.1.0',
    run: { repo: 'delorenj/tower-of-lost-things', id: '37940000000', attempt: 1, url: 'https://github.com/delorenj/tower-of-lost-things/actions/runs/37940000000' },
    correlation: '6f1c2b44-0d1e-5a7b-9c3d-2e4f5a6b7c8d',
    updated_at: '2026-10-09T20:00:00Z',
    android: {
      package: 'io.automaticai.towerofdumbthings',
      version,
      code,
      key,
      url,
      bytes: 72300000,
      sha256: 'a'.repeat(64),
      signer_sha256: 'c'.repeat(64),
      quickdrop: `builds/${slug}-${version}-${code}.apk`,
      device: { name: 'S26', model: 'SM-S948U', status: 'pending', since: '2026-10-09T20:00:00Z', by: null, reason: "not on big-chungus's adb", failures: 0 },
      run: androidRun,
      correlation: androidCorrelation,
      commit: androidCommit,
    },
    ios: {
      bundle: 'io.automaticai.towerofdumbthings',
      version: '0.2.2',
      build: '4',
      key: `${slug}/0.2.2/${slug}-0.2.2-4.ipa`,
      url: `${base}/${slug}/0.2.2/${slug}-0.2.2-4.ipa`,
      bytes: 27300000,
      sha256: 'd'.repeat(64),
      manifest_url: `${base}/${slug}/ios/manifest.plist`,
      install_url: `itms-services://?action=download-manifest&url=${base}/${slug}/ios/manifest.plist`,
      device: { name: 'iPad', model: 'iPad14,5', status: 'installed', since: '2026-10-09T20:00:00Z', by: 'deploy', reason: null, failures: 0 },
      run: iosRun,
      correlation: iosCorrelation,
      commit: iosCommit,
    },
  });
}

test('GET /install/{slug}/android returns 302 with presigned URL for valid private app', async () => {
  const s = scratch();
  const fakeCredentials = Object.freeze({ access: 'TESTACCESS', secret: 'testsecret123' });
  try {
    const latestText = sampleLatestText();
    const fetchImpl = createFakeS3({ latestText });
    const route = ROUTES.find(candidate => routeKey(candidate) === 'GET /install/{slug}/android');
    const answer = await handle({ method: 'GET', url: '/install/tower-of-lost-things/android' }, { ...s.ctx, fetchImpl, credentials: fakeCredentials });
    assert.equal(answer.status, 302, JSON.stringify(answer.body));
    assert.ok(answer.headers.Location, 'has Location header');
    assert.match(answer.headers.Location, /^https:\/\/s3\.delo\.sh\/builds\/tower-of-lost-things\/0\.2\.2\/tower-of-lost-things-0\.2\.2-4\.apk\?/);
    assert.equal(answer.headers['Cache-Control'], 'no-store');
  } finally { s.cleanup(); }
});

test('GET /install/{slug}/android presigned URL has TTL ~300s and Cache-Control: private, no-store', async () => {
  const s = scratch();
  const fakeCredentials = Object.freeze({ access: 'TESTACCESS', secret: 'testsecret123' });
  try {
    const latestText = sampleLatestText();
    const fetchImpl = createFakeS3({ latestText });
    const route = ROUTES.find(candidate => routeKey(candidate) === 'GET /install/{slug}/android');
    const answer = await handle({ method: 'GET', url: '/install/tower-of-lost-things/android' }, { ...s.ctx, fetchImpl, credentials: fakeCredentials });
    assert.equal(answer.status, 302);
    const location = answer.headers.Location;
    // Parse the presigned URL to check X-Amz-Expires
    const url = new URL(location);
    const expires = url.searchParams.get('X-Amz-Expires');
    assert.equal(expires, '300', 'TTL should be 300 seconds');
    // The response-cache-control is in the signed query as response-cache-control
    const responseCacheControl = url.searchParams.get('response-cache-control');
    assert.equal(responseCacheControl, 'private, no-store', 'response-cache-control should be private, no-store');
    // The redirect itself has Cache-Control: no-store
    assert.equal(answer.headers['Cache-Control'], 'no-store');
  } finally { s.cleanup(); }
});

test('GET /install/{slug}/android second request produces different URL (fresh signature)', async () => {
  const s = scratch();
  const credentials = Object.freeze({ access: 'TESTACCESS', secret: 'testsecret123' });
  try {
    const fetchImpl = createFakeS3({ latestText: sampleLatestText() });
    // Two taps a second apart: the signature carries the signing time, so each tap's link is its own.
    const tap = at => handle({ method: 'GET', url: '/install/tower-of-lost-things/android' }, { ...s.ctx, fetchImpl, credentials, now: () => at });
    const [answer1, answer2] = [await tap(Date.UTC(2026, 11, 5, 12, 0, 0)), await tap(Date.UTC(2026, 11, 5, 12, 0, 1))];
    assert.equal(answer1.status, 302);
    assert.equal(answer2.status, 302);
    const sig = answer => new URL(answer.headers.Location).searchParams.get('X-Amz-Signature');
    assert.ok(sig(answer1) !== sig(answer2), 'second request should produce a different signature');
  } finally { s.cleanup(); }
});

test('GET /install/{slug}/android unknown slug returns 404', async () => {
  const s = scratch();
  try {
    const fetchImpl = createFakeS3({ latestText: sampleLatestText() });
    const answer = await handle({ method: 'GET', url: '/install/unknown-slug/android' }, { ...s.ctx, fetchImpl });
    assert.equal(answer.status, 404, JSON.stringify(answer.body));
    assert.equal(answer.body.code, 'HUB_INSTALL_NOT_FOUND');
    assert.equal(answer.body.reason, 'unknown');
  } finally { s.cleanup(); }
});

test('GET /install/{slug}/android no current build returns 404', async () => {
  const s = scratch();
  const fakeCredentials = Object.freeze({ access: 'TESTACCESS', secret: 'testsecret123' });
  try {
    // latest.json exists but has no android block
    const latestText = JSON.stringify({
      ...JSON.parse(sampleLatestText()),
      android: null,
    });
    const fetchImpl = createFakeS3({ latestText });
    const answer = await handle({ method: 'GET', url: '/install/tower-of-lost-things/android' }, { ...s.ctx, fetchImpl, credentials: fakeCredentials });
    assert.equal(answer.status, 404, JSON.stringify(answer.body));
    assert.equal(answer.body.code, 'HUB_INSTALL_NOT_FOUND');
    assert.equal(answer.body.reason, 'no-apk');
  } finally { s.cleanup(); }
});

test('GET /install/{slug}/android missing latest.json returns 404', async () => {
  const s = scratch();
  const fakeCredentials = Object.freeze({ access: 'TESTACCESS', secret: 'testsecret123' });
  try {
    const fetchImpl = createFakeS3({ latestText: null });
    const answer = await handle({ method: 'GET', url: '/install/tower-of-lost-things/android' }, { ...s.ctx, fetchImpl, credentials: fakeCredentials });
    assert.equal(answer.status, 404, JSON.stringify(answer.body));
    assert.equal(answer.body.code, 'HUB_INSTALL_NOT_FOUND');
    assert.equal(answer.body.reason, 'no-build');
  } finally { s.cleanup(); }
});

test('GET /install/{slug}/android missing signing keys returns 500 with honest error', async () => {
  const s = scratch();
  try {
    const latestText = sampleLatestText();
    const fetchImpl = createFakeS3({ latestText });
    const readSecret = async () => { throw new Error('the vault is unreachable'); };
    const answer = await handle({ method: 'GET', url: '/install/tower-of-lost-things/android' }, { ...s.ctx, fetchImpl, readSecret });
    assert.equal(answer.status, 500, JSON.stringify(answer.body));
    assert.equal(answer.body.code, 'HUB_API_ERROR');
    assert.match(answer.body.detail, /signing keys unavailable/);
    // Should NOT be a 302 redirect to a 403 URL
    assert.ok(!answer.headers.Location, 'should not redirect when keys are missing');
  } finally { s.cleanup(); }
});

// The service's context env is what startHubApi builds: withoutDeployIdentity drops every GITHUB_* key, and the unit sets no job context.
// The route must reach the signing step from that env, reading the writer's keys itself (it never depended on a job context).
test('GET /install/{slug}/android signs from the service env that startHubApi builds (no GITHUB_*, no injected credentials)', async () => {
  const s = scratch();
  try {
    const fetchImpl = createFakeS3({ latestText: sampleLatestText() });
    const env = withoutDeployIdentity({ ...s.ctx.env, GITHUB_ACTIONS: 'true', HUB_S3_LOCAL: 'true' });
    assert.equal(env.GITHUB_ACTIONS, undefined);
    const readSecret = async () => 'servicekey123';
    const answer = await handle({ method: 'GET', url: '/install/tower-of-lost-things/android' }, { ...s.ctx, env, fetchImpl, readSecret });
    assert.equal(answer.status, 302, JSON.stringify(answer.body));
    assert.match(answer.headers.Location, /X-Amz-Signature=/);
  } finally { s.cleanup(); }
});

// ---- every write answers the state a fresh read shows ----

const readJson = async (ctx, url) => handle({ method: 'GET', url }, ctx);
const statusOf = async ctx => (await readJson(ctx, '/status')).body.hosts.linux;

// What a fresh read shows after each POST route's sample (a POST route with no entry fails). `check({ctx, answer})` runs on the scratch the sample ran on.
const READBACKS = Object.freeze({
  '/agent/push': async ({ ctx, answer }) => {
    // The same push again is a duplicate: nothing applied, the same replica sizes; the sample carried no status, so no host view exists for the Mac.
    assert.equal(answer.body.applied, true);
    const again = await handle({ method: 'POST', url: '/agent/push', body: sampleBody({ method: 'POST', path: '/agent/push' }) }, ctx);
    assert.equal(again.status, 200);
    assert.equal(again.body.applied, false);
    assert.deepEqual(again.body.replica, answer.body.replica);
    assert.ok(!('mac' in (await readJson(ctx, '/status')).body.hosts), 'a push with no status adds no host view');
  },
  '/registry/resources': async ({ ctx, answer }) => {
    const read = await readJson(ctx, `/resources/${answer.body.resource.id}`);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.resource, answer.body.resource);
    assert.equal((await readJson(ctx, '/resources')).body.rev, answer.body.rev);
  },
  '/identity/verify': async ({ answer }) => { assert.equal(answer.body.outcome, 'platform_unavailable'); assert.equal(answer.body.verified, false); },
  '/registry/resources/{id}': async ({ ctx, answer }) => {
    const read = await readJson(ctx, `/resources/${answer.body.resource.id}`);
    assert.deepEqual(read.body.resource, answer.body.resource);
    assert.equal(read.body.rev, answer.body.rev);
    assert.equal((await readJson(ctx, '/resources')).body.rev, answer.body.rev);
  },
  '/registry/resources/{id}/retire': async ({ ctx, answer }) => {
    const read = await readJson(ctx, `/resources/${answer.body.id}`);
    if (answer.body.visibility === 'hidden') {
      assert.equal(read.status, 404);
      assert.equal(read.body.reason, 'retired');
    } else {
      assert.equal(read.body.resource.retired_at, answer.body.retired_at);
      assert.equal(read.body.resource.visibility, answer.body.visibility);
    }
    assert.equal((await readJson(ctx, '/resources')).body.rev, answer.body.rev);
  },
  '/leases': async ({ ctx, answer }) => assert.deepEqual((await readJson(ctx, `/leases/${answer.body.lease_id}`)).body, answer.body),
  '/leases/{id}/extend': async ({ ctx, answer }) => assert.deepEqual((await readJson(ctx, `/leases/${answer.body.lease_id}`)).body, answer.body),
  '/leases/{id}/release': async ({ ctx, answer }) => {
    assert.equal(answer.body.outcome, 'released');
    assert.equal((await readJson(ctx, `/leases/${answer.body.lease_id}`)).status, 404);
    assert.ok(!(await statusOf(ctx)).locks.some(lock => lock.lock === answer.body.lock), 'the lock is free in /status');
  },
  '/leases/{id}/force-release': async ({ ctx, answer }) => {
    assert.equal(answer.body.outcome, 'force-released');
    assert.equal((await readJson(ctx, `/leases/${answer.body.lease_id}`)).status, 404);
    assert.ok(!(await statusOf(ctx)).locks.some(lock => lock.lock === answer.body.lock), 'the lock is free in /status');
  },
  '/requests/{id}/cancel': async ({ ctx, answer }) => {
    assert.ok(answer.body.queues.length > 0);
    const waiters = (await statusOf(ctx)).waiters;
    for (const queue of answer.body.queues) {
      const shown = waiters.filter(waiter => waiter.lock === queue.lock).sort((a, b) => a.position - b.position).map(waiter => waiter.lease_id);
      assert.deepEqual(queue.waiters.slice().sort((a, b) => a.place - b.place).map(waiter => waiter.lease_id), shown, `the queue of ${queue.lock}`);
      assert.ok(!shown.includes(answer.body.request_id), 'the cancelled request is gone from /status');
    }
  },
  '/reservations/{run_key}/force-release': async ({ ctx, answer }) => {
    assert.ok(!(await statusOf(ctx)).reservations.some(entry => entry.run_key === answer.body.run_key), 'the Reservation is gone from /status');
  },
});

test('every POST route\'s success answers the state a following read shows', async () => {
  for (const route of postRoutes()) {
    assert.ok(Object.hasOwn(READBACKS, route.path), `no readback for ${routeKey(route)}: add it to READBACKS`);
    const s = scratch();
    try {
      let checked = false;
      const answer = await callPost(route, s.ctx, async answered => {
        assert.equal(answered.status, sampleOf(route).status, routeKey(route));
        await READBACKS[route.path]({ ctx: s.ctx, answer: answered });
        checked = true;
      });
      assert.ok(checked && answer.status < 300, routeKey(route));
    } finally { s.cleanup(); }
  }
  assert.deepEqual(Object.keys(READBACKS).sort(), postRoutes().map(route => route.path).sort(), 'no readback for a route that is gone');
});
