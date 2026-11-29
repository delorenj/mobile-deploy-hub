// Story 11.9: the Hub API forwards POST /reservations/{run_key}/force-release by its body's `name` to the host the lock lives on, hermetic. The world is
// the one of forward.test.mjs: each side is a `handle()` over its own temp lock and event dirs, and each one's transport (`ctx.request`) is a bridge into the
// other's `handle()`, so a forward crosses as it would over ssh. No port, ssh, adb or live host is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkReservationForceReleaseBody } from '../device/claims.mjs';
import { loadDevices } from '../ci/lib/devices.mjs';
import { readEvents } from '../ci/lib/events.mjs';
import { reserve } from '../ci/lib/lock.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { FORWARD_HEADER } from '../hub-client.mjs';
import { createKnown } from '../host-agent/known.mjs';
import { AGENT_ROUTES } from '../host-agent/routes.mjs';
import { ROUTES, handle } from './routes.mjs';

hermetic();

const policy = loadPolicy().policy;
const T0 = Date.parse('2026-11-28T10:00:00Z');
const MIN = 60_000;
const HEADER = FORWARD_HEADER.toLowerCase();
const KEY = 'acme--app--77';
const URL = `/reservations/${KEY}/force-release`;
const noServer = () => ({ adb_servers: [], emulators: [], xvfb: [] });
const problemOf = answer => [answer.status, answer.body.code, answer.body.exit, answer.body.reason];
const responseOf = answer => new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
  status: answer.status, headers: { 'content-type': answer.status >= 400 ? 'application/problem+json' : 'application/json' },
});

function world({ macUp = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'reservation-forward-'));
  const devices = structuredClone(loadDevices({}));
  const sideEnv = name => ({ PATH: process.env.PATH, HOME: join(root, name), HUB_LOCK_DIR: join(root, name, 'locks'), HUB_EVENT_DIR: join(root, name, 'events') });
  const linuxEnv = sideEnv('linux');
  const macEnv = sideEnv('mac');
  const log = { out: () => {}, err: () => {} };
  const reachedMac = [];
  const attempts = [];
  const state = { macUp };
  const known = createKnown({ env: macEnv, devices, qaDevices: () => [] });
  const base = { policy, now: () => T0, devices, qaDevices: () => [], log };
  const linux = { ...base, env: linuxEnv, routes: ROUTES, hostId: 'linux-host', hostKey: () => 'linux' };
  const mac = { ...base, env: macEnv, routes: AGENT_ROUTES, hostKey: () => 'mac', known, devicectl: () => ({ result: { devices: [] } }), inventory: noServer };
  linux.request = async args => {
    attempts.push(args);
    if (!state.macUp) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    reachedMac.push(args);
    return responseOf(await handle({ method: args.method, url: args.path, headers: args.forwarded ? { [HEADER]: args.forwarded } : {}, body: args.body === undefined ? undefined : structuredClone(args.body), signal: args.signal }, mac));
  };
  // The Mac agent refreshes its view from the Hub API; nothing else is sent that way here.
  mac.request = async args => responseOf(await handle({ method: args.method, url: args.path, headers: args.forwarded ? { [HEADER]: args.forwarded } : {}, body: args.body === undefined ? undefined : structuredClone(args.body), signal: args.signal }, linux));
  const post = (side, url, body, headers = {}) => handle({ method: 'POST', url, body, headers }, side);
  return {
    root, linux, mac, state, reachedMac, attempts,
    api: (body, url = URL) => post(linux, url, body),
    agent: (body, url = URL) => post(mac, url, body),
    forwardToAgent: (body, door = 'api') => post(mac, URL, body, { [HEADER]: door }),
    forwardToApi: (body, door = 'cli') => post(linux, URL, body, { [HEADER]: door }),
    // Run acme/app#77 reserves `lock` on `side` five minutes before T0.
    reserve: (side, lock, run = '77') => reserve(lock, { env: { ...side.env, GITHUB_REPOSITORY: 'acme/app', GITHUB_RUN_ID: run }, now: () => T0 - 5 * MIN, policy, log: () => {}, hostId: 'test-host' }),
    entries: (side, lock) => { try { return readdirSync(join(side.env.HUB_LOCK_DIR, `${lock}.reservations`)).sort(); } catch { return []; } },
    forced: side => [...readEvents({ env: side.env })].filter(event => event.event === 'force-release'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('forward to the Mac: the Hub API sends the body as received with door api and no resource, the Mac releases mac-ios, big-chungus is untouched', async () => {
  const w = world();
  try {
    w.reserve(w.mac, 'mac-ios');
    assert.deepEqual(w.entries(w.mac, 'mac-ios'), [KEY]);
    const body = { why: 'dead run', holder: 'ops', name: 'mac-ios' };
    const answer = await w.api(body);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.outcome, 'force-released');
    assert.deepEqual(answer.body.released.map(hold => [hold.lock, hold.resource]), [['mac-ios', 'ios-lane']]);
    assert.equal(w.reachedMac.length, 1);
    const seen = w.reachedMac[0];
    assert.deepEqual([seen.host, seen.method, seen.path, seen.forwarded], ['mac', 'POST', URL, 'api']);
    assert.deepEqual(Object.keys(seen.body).sort(), ['actor', 'holder', 'name', 'why']);
    assert.equal(seen.body.resource, undefined);
    assert.deepEqual(seen.body.actor, { holder: 'ops', via: 'api' });
    assert.doesNotThrow(() => checkReservationForceReleaseBody(seen.body), 'the far body check takes what was forwarded');
    assert.deepEqual(w.entries(w.mac, 'mac-ios'), []);
    const [event, ...more] = w.forced(w.mac);
    assert.equal(more.length, 0);
    assert.deepEqual([event.lock, event.run_key, event.actor, event.why], ['mac-ios', KEY, { holder: 'ops', via: 'api' }, 'dead run']);
    assert.equal(existsSync(w.linux.env.HUB_LOCK_DIR), false, 'big-chungus\' lock dir is untouched');
    assert.equal(w.forced(w.linux).length, 0);
  } finally { w.cleanup(); }
});

test('page actor: a control-surface actor in the body is forwarded as given and recorded on the Mac', async () => {
  const w = world();
  try {
    w.reserve(w.mac, 'mac-ios');
    const body = { why: 'dead run', actor: { holder: 'holocene', via: 'control-surface' }, name: 'mac-ios' };
    const answer = await w.api(body);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(w.reachedMac[0].body, body, 'the forwarded body deep-equals the sent one');
    assert.deepEqual(w.forced(w.mac)[0].actor, { holder: 'holocene', via: 'control-surface' });
  } finally { w.cleanup(); }
});

test('no name: the Hub API acts on its own host (adb) and calls nobody', async () => {
  const w = world();
  try {
    w.reserve(w.linux, 'adb');
    w.reserve(w.mac, 'mac-ios');
    const answer = await w.api({ why: 'dead run', holder: 'ops' });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.released.map(hold => hold.lock), ['adb']);
    assert.equal(w.attempts.length, 0);
    assert.deepEqual([w.entries(w.linux, 'adb'), w.entries(w.mac, 'mac-ios')], [[], [KEY]]);
    assert.equal(w.forced(w.linux)[0].actor.via, 'api');
  } finally { w.cleanup(); }
});

test('own lock: name adb acts here, no transport call', async () => {
  const w = world();
  try {
    w.reserve(w.linux, 'adb');
    const answer = await w.api({ why: 'dead run', holder: 'ops', name: 'adb' });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.released.map(hold => hold.lock), ['adb']);
    assert.equal(w.attempts.length, 0);
  } finally { w.cleanup(); }
});

test('the Mac\'s own problem: no such Reservation there is its 404 HUB_RESERVATION_NOT_FOUND, relayed', async () => {
  const w = world();
  try {
    const answer = await w.api({ why: 'dead run', holder: 'ops', name: 'mac-ios' });
    assert.deepEqual(problemOf(answer), [404, 'HUB_RESERVATION_NOT_FOUND', 2, 'unknown']);
    assert.equal(w.reachedMac.length, 1, 'it did reach the Mac');
    assert.equal(w.forced(w.mac).length, 0);
  } finally { w.cleanup(); }
});

test('Mac unreachable: 503 HUB_DEVICE_AWAY (exit 75, host-unreachable), then the same with no transport call, nothing written', async () => {
  const w = world({ macUp: false });
  try {
    const first = await w.api({ why: 'dead run', holder: 'ops', name: 'mac-ios' });
    assert.deepEqual(problemOf(first), [503, 'HUB_DEVICE_AWAY', 75, 'host-unreachable']);
    const tried = w.attempts.length;
    assert.ok(tried >= 1);
    const second = await w.api({ why: 'dead run', holder: 'ops', name: 'mac-ios' });
    assert.deepEqual(problemOf(second), [503, 'HUB_DEVICE_AWAY', 75, 'host-unreachable']);
    assert.equal(w.attempts.length, tried, 'a host marked unreachable fails before any transport call');
    assert.equal(existsSync(w.linux.env.HUB_LOCK_DIR), false);
    assert.equal(existsSync(w.mac.env.HUB_LOCK_DIR), false);
  } finally { w.cleanup(); }
});

test('the Host Agent\'s public call for another host\'s lock is 409 HUB_WRONG_HOST and forwards nothing', async () => {
  const w = world();
  try {
    w.reserve(w.linux, 'adb');
    const answer = await w.agent({ why: 'dead run', holder: 'ops', name: 'adb' });
    assert.deepEqual(problemOf(answer).slice(0, 2), [409, 'HUB_WRONG_HOST']);
    assert.equal(w.attempts.length, 0);
    assert.deepEqual(w.entries(w.linux, 'adb'), [KEY]);
  } finally { w.cleanup(); }
});

test('a forward to the Host Agent acts on the Mac\'s lock dir, through its gate and never the Hub API\'s Registry-reading wrapper', async () => {
  const w = world();
  try {
    // The agent never reads a Registry: the Hub API's `hold()` wrapper (which would) must not run behind the agent's gate.
    w.mac.registry = () => { throw new Error('the Host Agent read the Registry'); };
    w.reserve(w.mac, 'mac-ios');
    const answer = await w.forwardToAgent({ why: 'dead run', holder: 'ops', name: 'mac-ios', actor: { holder: 'ops', via: 'api' } });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(w.entries(w.mac, 'mac-ios'), []);
    w.reserve(w.mac, 'mac-ios', '78');
    const pub = await w.agent({ why: 'dead run', holder: 'ops', name: 'mac-ios' }, '/reservations/acme--app--78/force-release');
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
  } finally { w.cleanup(); }
});

test('a forward to the Hub API that names the Mac\'s lock is 409 HUB_WRONG_HOST and is never forwarded again', async () => {
  const w = world();
  try {
    w.reserve(w.mac, 'mac-ios');
    const answer = await w.forwardToApi({ why: 'dead run', holder: 'ops', name: 'mac-ios' }, 'api');
    assert.deepEqual(problemOf(answer).slice(0, 2), [409, 'HUB_WRONG_HOST']);
    assert.equal(w.attempts.length, 0);
    assert.deepEqual(w.entries(w.mac, 'mac-ios'), [KEY]);
    assert.equal(existsSync(w.linux.env.HUB_LOCK_DIR), false);
  } finally { w.cleanup(); }
});

test('a Hub API that does not know its host key forwards nothing: a name of mac-ios releases its own mac-ios in-process', async () => {
  const w = world();
  try {
    w.reserve(w.linux, 'mac-ios');
    const unknown = { ...w.linux, hostKey: () => { throw Object.assign(new Error('which host?'), { code: 'HUB_HOST_UNKNOWN' }); } };
    const answer = await handle({ method: 'POST', url: URL, body: { why: 'dead run', holder: 'ops', name: 'mac-ios' } }, unknown);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.released.map(hold => hold.lock), ['mac-ios']);
    assert.equal(w.attempts.length, 0);
    assert.deepEqual(w.entries(w.linux, 'mac-ios'), []);
  } finally { w.cleanup(); }
});

test('a bad body is 400 HUB_USAGE before any forward', async () => {
  const w = world();
  try {
    w.reserve(w.mac, 'mac-ios');
    assert.deepEqual(problemOf(await w.api({ why: 'x', holder: 'ops', name: 'mac-ios', extra: 1 })).slice(0, 4), [400, 'HUB_USAGE', 2, 'bad-body']);
    assert.deepEqual(problemOf(await w.api({ holder: 'ops', name: 'mac-ios' })), [400, 'HUB_USAGE', 2, 'no-why']);
    assert.deepEqual(problemOf(await w.api({ why: 'x', holder: 'ops', name: '' })), [400, 'HUB_USAGE', 2, 'bad-name']);
    assert.deepEqual(problemOf(await w.api({ why: 'x', holder: 'ops', name: 'mac-ios', resource: 'ios-lane' })), [400, 'HUB_USAGE', 2, 'bad-body'], 'a public request carries no resource');
    assert.deepEqual(problemOf(await w.api({ why: 'x', holder: 'ops', name: 'mac-ios', resource: { id: 'ios-lane' } })), [400, 'HUB_USAGE', 2, 'bad-resource'], 'an object resource is a forward\'s');
    assert.equal(w.attempts.length, 0);
    assert.deepEqual(w.entries(w.mac, 'mac-ios'), [KEY]);
  } finally { w.cleanup(); }
});
