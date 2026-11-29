// Story 11.8: `hub-device status` shows the Signals section from the Hub API's `/status.signals`. Hermetic: temp lock and event dirs,
// an injected adb wire, host key, clock and a fake Hub API (`fetchImpl`). Nothing reaches a real adb server, host key or API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { acquireLease } from '../ci/lib/lock.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { signals as judge } from '../registry/signals.mjs';
import { main } from './hub-device.mjs';
import { fakeWire } from './wire-fixtures.mjs';

hermetic();

const T0 = Date.parse('2026-11-25T10:20:00.000Z');
const iso = ms => new Date(ms).toISOString();
const S24 = 'R5CX31AEJDA';
const S26 = 'R5GL43A7PCH';
const usbId = serial => `adb-${serial}-zz._adb-tls-connect._tcp`;
const listed = [{ id: usbId(S24), state: 'device', model: 'SM_S928U' }, { id: usbId(S26), state: 'device', model: 'SM_S948U' }];
const inventory = () => ({ adb_servers: [{ port: 5037, pid: 4242, cwd: null }], emulators: [], xvfb: [] });
const apiDown = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };

function side() {
  const root = mkdtempSync(join(tmpdir(), 'status-signals-'));
  const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_DEVICE_POLL_MS: '5', HUB_ADB_SERVER_PORT: '5037' };
  const wire = fakeWire({ listed });
  const cli = async (argv, extra = {}) => {
    const out = [];
    const err = [];
    const code = await main(argv, { env, stdout: line => out.push(line), stderr: line => err.push(line), adbWire: wire, inventory, policy: loadPolicy().policy, now: () => T0, hostKey: () => 'linux', fetchImpl: apiDown, ...extra });
    return { code, out, err };
  };
  const json = async (fetchImpl, extra = {}) => JSON.parse((await cli(['status', '--json'], { fetchImpl, ...extra })).out.join('\n'));
  return { env, cli, json, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function digest(...dirs) {
  const hash = createHash('sha256');
  const walk = (dir, base) => {
    let names = [];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { hash.update(`d:${base}/${name}\n`); walk(path, `${base}/${name}`); } else hash.update(`f:${base}/${name}:${readFileSync(path).toString('hex')}\n`);
    }
  };
  for (const dir of dirs) walk(dir, dir === dirs[0] ? 'locks' : 'events');
  return hash.digest('hex');
}

const emptySignals = () => ({ starving: [], pending: [], away: [], retire: [] });
const statusBody = (signals, extra = {}) => ({ format: 1, contract: 1, hosts: { linux: { phones: [] } }, registry: { rev: 0, source: 'seed', resources: [] }, stale: {}, checked_at: iso(T0), ...(signals === undefined ? {} : { signals }), ...extra });

function fakeApi(body) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    calls.push(`${init.method ?? 'GET'} ${path}`);
    const reply = (code, value) => ({ status: code, headers: { get: () => 'application/json; charset=utf-8' }, text: async () => JSON.stringify(value) });
    if (path === '/health') return reply(200, { ok: true, service: 'mobile-deploy-hub-api', contract: 1 });
    if (path === '/status') return reply(200, body);
    return reply(404, {});
  };
  return { fetchImpl, calls };
}

const starving = (extra = {}) => ({ host: 'linux', resource: 's26', pool: null, lock: 'adb', lease_id: 'w1', request: null, claimant: { kind: 'agent', holder: 'waiter', repo: null, run: null }, since: iso(T0 - 20 * 60_000), starving_at: iso(T0 - 5 * 60_000), ...extra });
const away = (extra = {}) => ({ host: 'linux', resource: 's24', state: 'offline', since: iso(T0 - 40 * 60_000), flag_at: iso(T0 - 10 * 60_000), view_at: iso(T0 - 1000), ...extra });
const retire = (extra = {}) => ({ host: 'linux', resource: 'smoke-1', absent_since: iso(T0 - 20 * 86_400_000), suggest_at: iso(T0 - 6 * 86_400_000), view_at: iso(T0 - 1000), ...extra });
const pending = (extra = {}) => ({ host: 'linux', event_id: 'e1', at: iso(T0 - 80 * 60_000), lock: 'adb', resource: 'adb', repo: 'delorenj/gruvato', run: '77', job: 'android', holds: null, holds_more: 0, blocked_by: null, ...extra });

const block = out => out.slice(out.indexOf('SIGNALS (from the Hub API)'));

test('API down: SIGNALS says unavailable, --json signals is null, the rest is unchanged, exit 0 and nothing is written', async () => {
  const s = side();
  try {
    await acquireLease('adb', { holder: 'agent-a', why: 'device proof', forMs: 3_600_000, id: 'held', env: s.env, log: () => {}, now: () => T0 });
    const before = digest(s.env.HUB_LOCK_DIR, s.env.HUB_EVENT_DIR);
    const text = await s.cli(['status']);
    assert.equal(text.code, 0, text.err.join('\n'));
    assert.deepEqual(block(text.out), ['SIGNALS (from the Hub API)', '  unavailable (the Hub API is not answering)']);
    assert.ok(text.out.includes('  mac  unavailable (the Hub API is not answering)'));
    const body = await s.json(apiDown);
    assert.equal(body.signals, null);
    assert.deepEqual(Object.keys(body).slice(-2), ['remote_hosts', 'signals']);
    assert.equal(digest(s.env.HUB_LOCK_DIR, s.env.HUB_EVENT_DIR), before, 'status stays read only');
  } finally { s.cleanup(); }
});

test('a quiet hub prints none, and --json carries the served signals deep-equal after remote_hosts, every earlier key in place', async () => {
  const s = side();
  try {
    const api = fakeApi(statusBody(emptySignals()));
    const text = await s.cli(['status'], { fetchImpl: api.fetchImpl });
    assert.deepEqual(block(text.out), ['SIGNALS (from the Hub API)', '  none']);
    assert.ok(text.out.indexOf('REMOTE HOSTS (from the Hub API)') < text.out.indexOf('SIGNALS (from the Hub API)'));
    const body = await s.json(api.fetchImpl);
    assert.deepEqual(body.signals, emptySignals());
    assert.deepEqual(Object.keys(body), ['phones', 'locks', 'waiters', 'reservations', 'inventory', 'emulators', 'remote_hosts', 'signals']);
    assert.equal(body.remote_hosts.mac.reason, 'not-served');
  } finally { s.cleanup(); }
});

test('status makes one GET /status behind the health probe, shared by REMOTE HOSTS and SIGNALS', async () => {
  const s = side();
  try {
    const api = fakeApi(statusBody(emptySignals()));
    await s.cli(['status'], { fetchImpl: api.fetchImpl });
    assert.deepEqual(api.calls, ['GET /health', 'GET /status']);
  } finally { s.cleanup(); }
});

test('a due starving entry prints one STARVING line with host, resource, lock, claimant kind and holder, since and starving_at', async () => {
  const s = side();
  try {
    const text = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ ...emptySignals(), starving: [starving()] })).fetchImpl });
    assert.deepEqual(block(text.out), [
      'SIGNALS (from the Hub API)',
      `  STARVING  s26 (adb) on linux  agent holder=waiter  waiting since ${iso(T0 - 20 * 60_000)}  starving since ${iso(T0 - 5 * 60_000)}`,
    ]);
    // a deploy waiter names its repo and run; an entry exactly at now is due
    const deploy = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ ...emptySignals(), starving: [starving({ resource: 'ipad', lock: 'mac-ios', host: 'mac', claimant: { kind: 'deploy', holder: null, repo: 'delorenj/gruvato', run: '9' }, starving_at: iso(T0) })] })).fetchImpl });
    assert.ok(deploy.out.some(line => line.startsWith('  STARVING  ipad (mac-ios) on mac  deploy delorenj/gruvato run 9  ')), deploy.out.join('\n'));
  } finally { s.cleanup(); }
});

test('an entry that is not yet due is counted, not printed as a flag, and --json still carries it', async () => {
  const s = side();
  try {
    const later = starving({ starving_at: iso(T0 + 60_000) });
    const served = { ...emptySignals(), starving: [later] };
    const api = fakeApi(statusBody(served));
    const text = await s.cli(['status'], { fetchImpl: api.fetchImpl });
    assert.deepEqual(block(text.out), ['SIGNALS (from the Hub API)', '  1 listed, not yet due (status --json shows them)']);
    assert.deepEqual((await s.json(api.fetchImpl)).signals, served);
    // a due one beside a not-yet-due one: the flag, then the count
    const mixed = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ ...emptySignals(), starving: [starving(), later], away: [away({ flag_at: iso(T0 + 1) })] })).fetchImpl });
    const lines = block(mixed.out);
    assert.equal(lines.length, 3);
    assert.ok(lines[1].startsWith('  STARVING  '));
    assert.equal(lines[2], '  2 listed, not yet due (status --json shows them)');
  } finally { s.cleanup(); }
});

test('a pending entry names its Holds, with +N more', async () => {
  const s = side();
  try {
    const holds = [
      { role: 'holder', kind: 'lease', holder: 'agent-a', lease_id: 'L1', why: 'device proof', since: iso(T0 - 60_000), until: iso(T0 + 3_600_000) },
      { role: 'ahead', place: 1, kind: 'lease', holder: 'agent-b', lease_id: 'L2', why: 'x', since: iso(T0 - 1000), until: iso(T0 + 1000) },
    ];
    const text = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ ...emptySignals(), pending: [pending({ holds, holds_more: 2, blocked_by: 'ignored when holds are there' })] })).fetchImpl });
    assert.deepEqual(block(text.out), [
      'SIGNALS (from the Hub API)',
      `  PENDING  delorenj/gruvato run 77 job android  adb on linux  since ${iso(T0 - 80 * 60_000)}  blocked by holder lease L1 holder=agent-a why="device proof" until ${iso(T0 + 3_600_000)}; #1 lease L2 holder=agent-b  +2 more`,
    ]);
  } finally { s.cleanup(); }
});

test('a pending entry from an older pin (holds null or empty) shows blocked_by, or a dash', async () => {
  const s = side();
  try {
    const text = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ ...emptySignals(), pending: [pending({ blocked_by: 'host lock adb is held by agent-a' }), pending({ holds: [], blocked_by: 'second' }), pending({ event_id: 'e3' })] })).fetchImpl });
    const lines = block(text.out);
    assert.ok(lines[1].endsWith('blocked by host lock adb is held by agent-a'), lines[1]);
    assert.ok(lines[2].endsWith('blocked by second'), lines[2]);
    assert.ok(lines[3].endsWith('blocked by -'), lines[3]);
  } finally { s.cleanup(); }
});

test('away and retire entries print once their flag_at and suggest_at are at or before the clock', async () => {
  const s = side();
  try {
    const text = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ ...emptySignals(), away: [away()], retire: [retire(), retire({ resource: 'smoke-2', suggest_at: iso(T0 + 1) })] })).fetchImpl });
    assert.deepEqual(block(text.out), [
      'SIGNALS (from the Hub API)',
      `  AWAY  s24 on linux  offline since ${iso(T0 - 40 * 60_000)}  flagged since ${iso(T0 - 10 * 60_000)}`,
      `  RETIRE?  smoke-1 on linux  absent since ${iso(T0 - 20 * 86_400_000)}  retire suggested since ${iso(T0 - 6 * 86_400_000)}`,
      '  1 listed, not yet due (status --json shows them)',
    ]);
  } finally { s.cleanup(); }
});

test('an old hub (a good status document with no valid signals) says not-served; REMOTE HOSTS stays available', async () => {
  const s = side();
  try {
    const old = statusBody(undefined, { hosts: { linux: {}, mac: { phones: [], locks: [], waiters: [], reservations: [], inventory: {}, emulators: [] } } });
    const text = await s.cli(['status'], { fetchImpl: fakeApi(old).fetchImpl });
    assert.deepEqual(block(text.out), ['SIGNALS (from the Hub API)', '  unavailable (the Hub API serves no signals: a hub release before v1c)']);
    assert.ok(text.out.includes('  mac  0 held, 0 waiting (from the Hub API)'), text.out.join('\n'));
    assert.equal(text.code, 0);
    for (const bad of [null, [], 'x', { starving: [] }, { ...emptySignals(), retire: {} }]) {
      const body = await s.json(fakeApi(statusBody(bad, { hosts: old.hosts, ...(bad === null ? { signals: null } : {}) })).fetchImpl);
      assert.equal(body.signals, null, JSON.stringify(bad));
      assert.equal(body.remote_hosts.mac.state, 'available');
    }
  } finally { s.cleanup(); }
});

test('a body that is no status document says bad-answer', async () => {
  const s = side();
  try {
    for (const bad of [{ nope: 1 }, [], 'x', { format: 1, hosts: [], signals: emptySignals() }]) {
      const text = await s.cli(['status'], { fetchImpl: fakeApi(bad).fetchImpl });
      assert.deepEqual(block(text.out), ['SIGNALS (from the Hub API)', '  unavailable (the Hub API answered something that is not a status document)'], JSON.stringify(bad));
      assert.equal(text.code, 0);
      assert.equal((await s.json(fakeApi(bad).fetchImpl)).signals, null);
    }
  } finally { s.cleanup(); }
});

test('a host key that is null, mac or unknown makes no call, prints no SIGNALS block and carries signals: null', async () => {
  const s = side();
  try {
    for (const hostKey of [() => null, () => 'mac', () => { throw Object.assign(new Error('x'), { code: 'HUB_HOST_UNKNOWN' }); }]) {
      const api = fakeApi(statusBody(emptySignals()));
      const extra = { hostKey, fetchImpl: api.fetchImpl, devicectl: async () => ({ result: { devices: [] } }) };
      const json = JSON.parse((await s.cli(['status', '--json'], extra)).out.join('\n'));
      assert.equal(json.signals, null);
      assert.deepEqual(json.remote_hosts, {});
      const text = await s.cli(['status'], extra);
      assert.ok(!text.out.some(line => line.includes('SIGNALS')));
      assert.deepEqual(api.calls, []);
    }
  } finally { s.cleanup(); }
});

test('served free text is printed as one ASCII line', async () => {
  const s = side();
  try {
    const holds = [{ role: 'holder', kind: 'lease', holder: 'a', lease_id: 'L1', why: 'line one\nline two \u00e9"', until: iso(T0) }];
    const text = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ ...emptySignals(), pending: [pending({ holds })] })).fetchImpl });
    const lines = block(text.out);
    assert.equal(lines.length, 2);
    assert.ok(lines[1].includes('why="line one?line two ?"'), lines[1]);
    assert.ok(/^[\x20-\x7e]*$/.test(lines[1]));
  } finally { s.cleanup(); }
});

test('a Pool request shows its pool, and a missing resource names the lock alone', async () => {
  const s = side();
  try {
    const pooled = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ ...emptySignals(), starving: [starving({ pool: 'phone' }), starving({ resource: null, lock: 'adb' })] })).fetchImpl });
    const lines = block(pooled.out);
    assert.equal(lines[1], `  STARVING  s26 (adb) on linux  pool phone  agent holder=waiter  waiting since ${iso(T0 - 20 * 60_000)}  starving since ${iso(T0 - 5 * 60_000)}`);
    assert.equal(lines[2], `  STARVING  adb on linux  agent holder=waiter  waiting since ${iso(T0 - 20 * 60_000)}  starving since ${iso(T0 - 5 * 60_000)}`);
  } finally { s.cleanup(); }
});

test('holds_more shows as +N more even when the line falls back to blocked_by', async () => {
  const s = side();
  try {
    const text = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ ...emptySignals(), pending: [pending({ holds: null, holds_more: 3, blocked_by: 'host lock adb is held' })] })).fetchImpl });
    assert.ok(block(text.out)[1].endsWith('blocked by host lock adb is held  +3 more'), block(text.out)[1]);
  } finally { s.cleanup(); }
});

test('round trip: what the real signals() judges, the CLI prints as STARVING, AWAY, RETIRE? and PENDING', async () => {
  const s = side();
  try {
    const settings = loadPolicy().policy;
    const views = { linux: { waiters: [{ lock: 'adb', resource: 's26', lease_id: 'w', holder: 'waiter', claimant_kind: 'agent', since: iso(T0 - 20 * 60_000) }] } };
    const registry = { resources: [{ id: 'smoke-1', host: 'linux', seeded: false, kind: 'phone', name: 'smoke-1' }] };
    const readings = { 'smoke-1': { state: 'absent', source: 'probe', checked_at: iso(T0 - 1000), since: iso(T0 - 20 * 86_400_000) } };
    const held = [{ event_id: 'e1', host: 'linux', at: iso(T0 - 80 * 60_000), lock: 'adb', resource: 's26', repo: 'delorenj/gruvato', run: '77', job: 'android', holds: [{ role: 'holder', kind: 'lease', holder: 'agent-a', lease_id: 'L1', why: 'proof', until: iso(T0 + 60_000) }], holds_more: 0 }];
    const served = judge(views, readings, registry, held, {}, settings);
    const text = await s.cli(['status'], { fetchImpl: fakeApi(statusBody(served)).fetchImpl });
    const lines = block(text.out);
    for (const word of ['STARVING', 'AWAY', 'RETIRE?', 'PENDING']) assert.ok(lines.some(line => line.startsWith(`  ${word}  `)), `${word}: ${lines.join('\n')}`);
  } finally { s.cleanup(); }
});
