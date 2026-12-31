import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermetic } from '../ci/test-fixtures.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { loadDevices } from '../ci/lib/devices.mjs';
import { buildTicket } from '../ci/lib/lock.mjs';
import { inventory } from './inventory.mjs';
import { createContext, phonesOf, statusView } from './claims.mjs';
import { seed } from '../registry/seed.mjs';
import { readFarmSnapshot, FARM_FORMAT, FARM_TIMEOUT_MS } from './farm-snapshot.mjs';
import { main } from './hub-farm-snapshot.mjs';
hermetic();
const at = Date.parse('2026-11-29T04:00:00Z');
const iso = new Date(at).toISOString();
const listed = seed(loadDevices(), { qaDevices: () => [] });
const registry = { rev: 4, source: 'file', resources: listed.resources, pools: listed.pools };
const empty = { phones: [], locks: [], waiters: [], reservations: [], inventory: { adb_servers: [], emulators: [], xvfb: [] }, emulators: [] };
const phone = (id, state, held = 'free', stale = false) => ({ device: id, lock: id === 's26' ? 'adb' : id, held, reachability: { state, checked_at: iso, age_ms: 0, stale } });
const fixture = (status = empty, other = {}) => ({ env: { HOME: '/not-real', HUB_LOCK_DIR: '/not-real/locks', PATH: '' }, now: () => at,
  sources: { registryState: () => 'ok', readRegistry: () => registry, loadFleet: () => [], policy: loadPolicy().policy,
    hostKey: () => 'linux', hostPool: () => 2, statusView: async () => status, ...other } });

test('dedicated QA is declared through the existing private seed and redacted in every returned row', async () => {
  const qa = seed(loadDevices(), { qaDevices: () => [{ name: 'S24', serial: loadDevices().android_extra[0].serial, model: 'SM-S928U' }] });
  const id = qa.resources.find(r => r.id === 's24').identity.serial;
  const status = { ...empty, phones: [{ ...phone('s24', 'reachable'), resource: 's24', serial: id, adb_id: id }],
    locks: [{ lock: 's24', kind: 'lease', resource: 's24', phone: { serial: id, adb_id: id } }] };
  const view = await readFarmSnapshot(fixture(status, { readRegistry: () => ({ ...registry, resources: qa.resources }) }));
  const row = view.registry.resources.find(r => r.id === 's24');
  assert.equal(row.identity.serial, null);
  assert.equal(row.capabilities.dedicated_qa, true);
  assert.equal(view.claims.leases[0].phone.serial, null);
  assert.equal(JSON.stringify(view).includes(id), false);
});

test('Mac iPad read does not imply capability, times out unknown, and does not reuse an old status reading', async () => {
  const mac = fixture({ ...empty, locks: [] }, { hostKey: () => 'mac', laneReachability: async () => 'reachable' });
  const up = await readFarmSnapshot(mac);
  const ipad = up.registry.resources.find(r => r.id === 'ios-lane');
  assert.equal(ipad.availability.available, true);
  assert.equal(ipad.availability.observation.source, 'devicectl');
  assert.equal(ipad.kind, 'ios-lane');
  const down = await readFarmSnapshot({ ...mac, sources: { ...mac.sources, laneReachability: () => new Promise(() => {}) }, timeoutMs: 12 });
  assert.equal(down.degraded, true);
  assert.ok(down.errors.some(e => e.source === 'ipad' && e.error === 'timeout'));
  assert.equal(down.registry.resources.find(r => r.id === 'ios-lane').availability.available, false);
});

test('ADB did not answer is explicit degradation while Registry and capacity remain readable', async () => {
  const view = await readFarmSnapshot(fixture({ ...empty, phones: [{ ...phone('s24', 'unknown'), presence: 'adb did not answer' }] }));
  assert.equal(view.degraded, true);
  assert.ok(view.errors.some(e => e.source === 'adb' && e.error === 'no-answer'));
  assert.equal(view.registry.resources.length, listed.resources.length);
});

test('format, declared resources and profiles stay separate from observations and instances', async () => {
  const view = await readFarmSnapshot(fixture());
  assert.equal(view.format, FARM_FORMAT);
  assert.equal(view.registry.revision, 4);
  assert.deepEqual(view.registry.resources.map(r => r.id), ['s24', 's26', 'ios-lane', 'res-holocene-auto', 'emulator']);
  assert.equal(view.registry.resources.find(r => r.id === 'ios-lane').availability.observation.state, 'unknown');
  assert.equal(view.registry.resources.find(r => r.id === 's24').availability.available, false);
  assert.equal(view.emulator.capacity.configured, 2);
  assert.deepEqual(view.emulator.running, []);
  assert.deepEqual(view.emulator.managed, []);
  assert.deepEqual(Object.keys(view.emulator.profiles).sort(), ['default', 'playstore']);
});

test('registered Android tablet capability limits are declarations, not inferred reachability', async () => {
  for (const kind of ['phone', 'tablet']) {
  const tablet = { id: 'res-tablet', lock: 'res-tablet', name: 'tablet', kind, host: 'linux', identity: { model: 'fixture-tablet', serial: 'fixture-tablet-id' }, capabilities: { platform: 'android', form_factor: 'tablet', api: 34, ram_mb: 4096 }, deploy_target: false };
  const input = { ...registry, resources: [...registry.resources, tablet] };
  const before = structuredClone(input);
  const view = await readFarmSnapshot(fixture(empty, { readRegistry: () => input }));
  const served = view.registry.resources.find(row => row.id === 'res-tablet');
  assert.deepEqual(served.capabilities, tablet.capabilities);
  assert.equal(served.availability.available, false);
  assert.equal(served.availability.observation.state, 'unknown');
  assert.deepEqual(input, before, 'source declarations are not mutated');
  const live = await readFarmSnapshot(fixture({ ...empty, phones: [phone('tablet', 'reachable')].map(row => ({ ...row, lock: 'res-tablet', resource: 'res-tablet' })) }, { readRegistry: () => input }));
  assert.equal(live.registry.resources.find(row => row.id === 'res-tablet').availability.observation.state, 'reachable', kind);
  }
});

test('status vocabulary, availability and reachability cover free, held, unauthorized, offline, absent, unknown and stale', async () => {
  for (const state of ['reachable', 'unauthorized', 'offline', 'absent', 'unknown']) {
    const s = { ...empty, phones: [phone('s24', state), phone('s26', 'reachable', 'lease')],
      locks: [{ lock: 'adb', kind: 'lease', lease_id: 'l-1', holder: 'agent' }, { lock: 'emulator-1', kind: 'job', repo: 'o/a', run: '2' }],
      waiters: [{ lock: 'adb', kind: 'lease', lease_id: 'l-2' }], reservations: [{ lock: 'adb', run_key: 'o--a--2', blocking: true }],
      inventory: { adb_servers: [], emulators: [{ pid: 19, avd: 'foreign' }], xvfb: [] } };
    const view = await readFarmSnapshot(fixture(s));
    const s24 = view.registry.resources.find(r => r.id === 's24').availability;
    assert.equal(s24.available, state === 'reachable');
    assert.equal(s24.observation.state, state);
    assert.equal(s24.observation.observed_at, iso);
    assert.equal(s24.observation.source, 'adb');
    assert.equal(view.registry.resources.find(r => r.id === 's26').availability.available, false);
    assert.deepEqual(view.claims.leases.map(r => r.lease_id), ['l-1']);
    assert.deepEqual(view.claims.holds.map(r => r.run), ['2']);
    assert.equal(view.claims.waiters[0].lease_id, 'l-2');
    assert.equal(view.claims.reservations[0].run_key, 'o--a--2');
    assert.equal(view.emulator.running[0].managed, false);
  }
  const stale = await readFarmSnapshot(fixture({ ...empty, phones: [phone('s24', 'reachable', 'free', true)] }));
  assert.equal(stale.registry.resources[0].availability.available, false);
});

test('a folded Pool waiter blocks every member, and stale waiters do not block availability', async () => {
  const status = { ...empty, phones: [phone('s24', 'reachable'), phone('s26', 'reachable')],
    waiters: [{ lock: 'adb', pool: 'phone', request: 'req-1', positions: { adb: 1, s24: 2 }, stale: false }] };
  const queued = await readFarmSnapshot(fixture(status));
  for (const id of ['s24', 's26']) assert.equal(queued.registry.resources.find(r => r.id === id).availability.available, false);
  const stale = await readFarmSnapshot(fixture({ ...status, waiters: [{ ...status.waiters[0], stale: true }] }));
  for (const id of ['s24', 's26']) assert.equal(stale.registry.resources.find(r => r.id === id).availability.available, true);
});

test('timeout returns degraded, without losing the readable Registry and emulator capacity', async () => {
  const result = await readFarmSnapshot({ ...fixture(empty, { statusView: () => new Promise(() => {}) }), timeoutMs: 12 });
  assert.equal(result.degraded, true);
  assert.ok(result.errors.some(e => e.source === 'status' && e.error === 'timeout'));
  assert.equal(result.registry.resources.length, listed.resources.length);
  assert.equal(result.registry.resources[0].availability.observation.state, 'unknown');
  assert.equal(result.emulator.capacity.configured, 2);
  await assert.rejects(readFarmSnapshot({ timeoutMs: FARM_TIMEOUT_MS + 1 }), /timeoutMs/);
});

test('unreadable registry and failed status do not create a healthy empty farm', async () => {
  const failed = await readFarmSnapshot(fixture(empty, { registryState: () => 'unreadable', statusView: () => { throw Error('failed'); } }));
  assert.equal(failed.degraded, true);
  assert.ok(failed.errors.some(e => e.source === 'registry'));
  assert.ok(failed.errors.some(e => e.source === 'status'));
  assert.equal(failed.registry.resources[0].availability.observation.state, 'unknown');
});

test('missing Registry is an explicitly degraded seed, and a failed policy keeps declarations', async () => {
  const missing = await readFarmSnapshot(fixture(empty, { registryState: () => 'missing', readRegistry: () => ({ ...registry, rev: 0, source: 'seed' }) }));
  assert.equal(missing.degraded, true);
  assert.equal(missing.registry.source, 'seed');
  assert.deepEqual(missing.errors, [{ source: 'registry', error: 'missing' }]);
  const failed = await readFarmSnapshot(fixture(empty, { policy: () => { throw Object.assign(Error('private path'), { code: 'POLICY_FAILED' }); } }));
  assert.equal(failed.registry.resources.length, listed.resources.length);
  assert.ok(failed.errors.some(row => row.source === 'policy' && row.error === 'POLICY_FAILED'));
  assert.equal(failed.sources.status.state, 'unknown');
  assert.equal(JSON.stringify(failed).includes('private path'), false);
});

test('stale lease/device/ADB exports are not passed to sources or redirected into private server', async () => {
  const touched = [];
  const env = { ...fixture().env, ANDROID_SERIAL: 'unrelated', ADB_SERVER_PORT: '19999', HUB_ADB_SERVER_PORT: '19999', HUB_DEVICE: 'unrelated', HUB_DEVICES: '/private/devices.json', HUB_LEASE_ID: 'l-old', HUB_ADB: '/private/adb', HUB_EMULATOR_POOL: '8' };
  await readFarmSnapshot({ ...fixture(), env, sources: { ...fixture().sources,
    readRegistry: ({ env: e }) => { touched.push(e); return registry; },
    createContext: ({ env: e }) => { touched.push(e); return { env: e, timing: { now: () => at } }; },
    hostPool: (e, opts) => { touched.push(e); assert.equal(opts.useEnv, false); return 2; },
  } });
  assert.equal(touched.length, 3);
  for (const e of touched) for (const key of ['ANDROID_SERIAL', 'ADB_SERVER_PORT', 'HUB_ADB_SERVER_PORT', 'HUB_DEVICE', 'HUB_DEVICES', 'HUB_LEASE_ID', 'HUB_ADB', 'HUB_EMULATOR_POOL']) assert.equal(e[key], undefined, key);
  assert.equal(env.ANDROID_SERIAL, 'unrelated');
});

test('CLI and library return identical snapshot and reject mutating verbs', async () => {
  const opts = fixture();
  const out = [], err = [];
  assert.equal(await main(['--json'], { ...opts, stdout: line => out.push(line), stderr: line => err.push(line) }), 0);
  assert.deepEqual(JSON.parse(out[0]), await readFarmSnapshot(opts));
  assert.equal(await main(['lease'], { ...opts, stdout: line => out.push(line), stderr: line => err.push(line) }), 2);
  assert.match(err[0], /usage/);
});

test('production child returns the same projection from scratch authorities without changing disk or processes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'farm-worker-proof-'));
  try {
    const locks = join(root, 'locks'), events = join(root, 'events');
    mkdirSync(locks); mkdirSync(events);
    writeFileSync(join(root, '.config-placeholder'), 'untouched');
    writeFileSync(join(locks, 'registry.json'), JSON.stringify({ format: 1, rev: 1, resources: listed.resources, pools: Object.entries(listed.pools).map(([name, fields]) => ({ name, ...fields })) }));
    writeFileSync(join(events, 'proof.jsonl'), 'unchanged\n');
    const env = { HOME: root, HUB_LOCK_DIR: locks, HUB_EVENT_DIR: events, PATH: '', HUB_DEVICES: '/nonexistent/private.json', HUB_ADB_SERVER_PORT: '19999' };
    const before = [readdirSync(locks), readFileSync(join(locks, 'registry.json'), 'utf8'), readdirSync(events), readFileSync(join(events, 'proof.jsonl'), 'utf8')];
    const pid = process.pid;
    const answer = await readFarmSnapshot({ env });
    assert.equal(answer.registry.revision, 1);
    assert.equal(answer.format, FARM_FORMAT);
    assert.equal(answer.registry.resources.length, listed.resources.length);
    assert.equal(answer.registry.resources[0].availability.available, false);
    assert.equal(process.pid, pid);
    assert.deepEqual([readdirSync(locks), readFileSync(join(locks, 'registry.json'), 'utf8'), readdirSync(events), readFileSync(join(events, 'proof.jsonl'), 'utf8')], before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('production hard deadline returns degraded instead of waiting for a whole-query worker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'farm-deadline-'));
  try {
    const started = Date.now();
    const result = await readFarmSnapshot({ env: { HOME: root, HUB_LOCK_DIR: join(root, 'locks'), PATH: '' }, timeoutMs: 1 });
    assert.equal(result.degraded, true);
    assert.ok(result.errors.some(e => e.source === 'farm-worker' && e.error === 'timeout'));
    assert.ok(Date.now() - started < 500, 'caller does not await a blocked worker');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function treeDigest(root) {
  const hash = createHash('sha256');
  const walk = (dir, relative = '') => {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name), path = `${relative}/${name}`;
      const stat = statSync(file);
      hash.update(`${path}:${stat.mode}\n`);
      if (stat.isDirectory()) walk(file, path);
      else hash.update(readFileSync(file));
    }
  };
  walk(root);
  return hash.digest('hex');
}

test('real read-only status preserves nonempty state, injected managed/foreign processes and a live unrelated child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'farm-proof-'));
  const sentinel = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await once(sentinel.stdout, 'data');
    const locks = join(root, 'locks'), events = join(root, 'events'), proc = join(root, 'proc');
    for (const dir of [locks, events, proc]) mkdirSync(dir);
    const fake = join(root, 'adb');
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(root, 'adb-ran')}"\nexit 1\n`);
    chmodSync(fake, 0o755);
    const env = { HOME: root, HUB_LOCK_DIR: locks, HUB_EVENT_DIR: events, PATH: root, HUB_ADB: fake, ANDROID_SERIAL: 'unrelated' };
    writeFileSync(join(locks, 'registry.json'), JSON.stringify({ format: 1, rev: 1, resources: listed.resources, pools: Object.entries(listed.pools).map(([name, fields]) => ({ name, ...fields })) }));
    writeFileSync(join(events, 'proof.jsonl'), 'unchanged\n');
    mkdirSync(join(locks, 's24.lock'));
    writeFileSync(join(locks, 's24.lock', 'owner.json'), JSON.stringify({ kind: 'lease', lease_id: 'l-proof', holder: 'proof', started_at: iso, expires_at: new Date(at + 60_000).toISOString() }));
    mkdirSync(join(locks, 'adb.queue'));
    writeFileSync(join(locks, 'adb.queue', `${at}-000001-00000001.json`), JSON.stringify(buildTicket('lease', { env, requested: at, lease_id: 'l-wait', holder: 'proof', why: 'queued proof', expires_at: new Date(at + 60_000).toISOString() })));
    mkdirSync(join(locks, 'emulators'));
    writeFileSync(join(locks, 'emulators', 'e-aaaaaaaaaaaa.json'), JSON.stringify({ lease_id: 'e-aaaaaaaaaaaa', slot: 'emulator-1', profile: 'default', serial: 'emulator-5600', created_at: iso, pids: [{ pid: 7101, start: 'proof-start' }] }));
    for (const [pid, avd, managed] of [[7101, 'managed-proof', true], [7102, 'foreign-proof', false]]) {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, String(pid), 'cmdline'), ['emulator', '-avd', avd, '-port', '5600'].join('\0'));
      writeFileSync(join(proc, String(pid), 'environ'), managed ? 'HUB_MANAGED=1\0' : '');
    }
    const before = treeDigest(root);
    const view = await readFarmSnapshot({ env, now: () => at,
      sources: { hostKey: () => 'linux', context: { inventory: opts => inventory({ ...opts, procRoot: proc }),
        adbQuery: async () => ({ port: 5037, note: 'no adb server', listed: [], serials: new Map() }), liveStart: pid => pid === 7101 ? 'proof-start' : null, processStart: () => null } } });
    assert.equal(view.registry.revision, 1);
    assert.equal(view.claims.leases[0].lease_id, 'l-proof');
    assert.equal(view.claims.waiters[0].lease_id, 'l-wait');
    assert.deepEqual(view.emulator.running.map(row => [row.avd, row.managed]), [['managed-proof', true], ['foreign-proof', false]]);
    assert.equal(sentinel.exitCode, null);
    assert.equal(process.kill(sentinel.pid, 0), true, 'unrelated child still lives');
    assert.equal(treeDigest(root), before, 'every registry/lock/queue/emulator/Event Log/process fixture byte and mode is unchanged');
  } finally {
    sentinel.kill('SIGTERM');
    await once(sentinel, 'close');
    rmSync(root, { recursive: true, force: true });
  }
});

test('production timeout retains readable Registry/capacity when the Claims lock read hangs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'farm-partial-'));
  try {
    const locks = join(root, 'locks');
    mkdirSync(locks);
    mkdirSync(join(root, '.config', 'mobile-deploy-hub'), { recursive: true });
    writeFileSync(join(root, '.config', 'mobile-deploy-hub', 'host-key'), process.platform === 'darwin' ? 'mac' : 'linux');
    writeFileSync(join(locks, 'registry.json'), JSON.stringify({ format: 1, rev: 1, resources: listed.resources, pools: Object.entries(listed.pools).map(([name, fields]) => ({ name, ...fields })) }));
    mkdirSync(join(locks, 's24.lock'));
    assert.equal(spawnSync('mkfifo', [join(locks, 's24.lock', 'owner.json')]).status, 0);
    const answer = await readFarmSnapshot({ env: { HOME: root, HUB_LOCK_DIR: locks, PATH: '', TMPDIR: root }, timeoutMs: 500 });
    assert.equal(answer.degraded, true);
    assert.ok(answer.errors.some(row => row.source === 'farm-worker' && row.error === 'timeout'));
    assert.equal(answer.registry.revision, 1);
    assert.equal(answer.registry.resources.length, listed.resources.length);
    assert.equal(answer.emulator.capacity.configured, 2);
    assert.ok(answer.registry.resources.every(row => row.availability.available === false));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('production query and real CLI exit within the bound with registry blocked on a scratch FIFO', async () => {
  const root = mkdtempSync(join(tmpdir(), 'farm-fifo-'));
  try {
    const locks = join(root, 'locks');
    mkdirSync(locks);
    const fifo = spawnSync('mkfifo', [join(locks, 'registry.json')]);
    assert.equal(fifo.status, 0);
    const env = { HOME: root, HUB_LOCK_DIR: locks, PATH: '', TMPDIR: root };
    const started = Date.now();
    const result = await readFarmSnapshot({ env, timeoutMs: 200 });
    assert.deepEqual(result.errors, [{ source: 'farm-worker', error: 'timeout' }]);
    assert.ok(Date.now() - started < 1500);
    const cli = spawn(process.execPath, [fileURLToPath(new URL('./hub-farm-snapshot.mjs', import.meta.url)), '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    cli.stdout.on('data', chunk => { out += chunk; });
    const timeout = setTimeout(() => cli.kill('SIGKILL'), FARM_TIMEOUT_MS + 2000);
    try {
      const [code, signal] = await once(cli, 'close');
      assert.equal(signal, null, 'CLI exits itself despite its blocked child');
      assert.equal(code, 0);
      assert.deepEqual(JSON.parse(out).errors, [{ source: 'farm-worker', error: 'timeout' }]);
    } finally { clearTimeout(timeout); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function readerFixture(resources = listed.resources) {
  const root = mkdtempSync(join(tmpdir(), 'farm-read-health-'));
  const locks = join(root, 'locks'), events = join(root, 'events');
  mkdirSync(locks); mkdirSync(events);
  writeFileSync(join(locks, 'registry.json'), JSON.stringify({ format: 1, rev: 9, resources, pools: [{ name: 'emulator', gate: 'emulator', size: 3 }] }));
  writeFileSync(join(events, 'proof.jsonl'), 'unchanged\n');
  const env = { HOME: root, HUB_LOCK_DIR: locks, HUB_EVENT_DIR: events, PATH: '', TMPDIR: root };
  const context = {
    fleet: phonesOf(resources), policy: loadPolicy().policy,
    inventory: () => ({ adb_servers: [], emulators: [{ pid: 7102, avd: 'foreign-proof', managed: false }], xvfb: [] }),
    adbQuery: async () => ({ note: null, listed: resources.filter(row => row.kind === 'phone').map(row => ({ id: row.identity.serial, state: 'device' })), serials: new Map() }),
    liveStart: () => null, processStart: () => null,
  };
  return { root, locks, env, context, options: { env, now: () => at, sources: { hostKey: () => 'linux', context } } };
}

for (const [label, source, corrupt] of [
  ['unreadable queue directory', 'queue', f => writeFileSync(join(f.locks, 's24.queue'), 'not a directory')],
  ['malformed queue ticket JSON', 'queue', f => { mkdirSync(join(f.locks, 's24.queue')); writeFileSync(join(f.locks, 's24.queue', 'broken.json'), '{'); }],
  ['invalid queue ticket shape', 'queue', f => { mkdirSync(join(f.locks, 's24.queue')); writeFileSync(join(f.locks, 's24.queue', 'broken.json'), '[]'); }],
  ['unreadable queue ticket', 'queue', f => mkdirSync(join(f.locks, 's24.queue', 'broken.json'), { recursive: true })],
  ['unreadable Reservations directory', 'reservations', f => writeFileSync(join(f.locks, 's24.reservations'), 'not a directory')],
  ['malformed Reservation record', 'reservations', f => { mkdirSync(join(f.locks, 's24.reservations', 'proof'), { recursive: true }); writeFileSync(join(f.locks, 's24.reservations', 'proof', 'reservation.json'), '{'); }],
  ['malformed lock owner', 'locks', f => { mkdirSync(join(f.locks, 's24.lock')); writeFileSync(join(f.locks, 's24.lock', 'owner.json'), '{'); }],
]) test(`real readers report ${label} without changing legacy status or state`, async () => {
  const f = readerFixture();
  try {
    const baseline = await readFarmSnapshot(f.options);
    assert.equal(baseline.degraded, false, 'missing queue/Reservation/emulator paths are normal absence');
    assert.equal(baseline.registry.resources.find(row => row.id === 's24').availability.available, true);
    corrupt(f);
    const before = treeDigest(f.root);
    const result = await readFarmSnapshot(f.options);
    assert.equal(result.degraded, true);
    assert.ok(result.errors.some(error => error.source === source && error.lock === 's24'));
    assert.equal(result.sources.status.state, 'unknown');
    assert.equal(result.sources.status.error, 'partial-read-failure');
    const affected = result.registry.resources.find(row => row.id === 's24').availability;
    assert.equal(affected.available, false);
    assert.equal(affected.held, 'unknown');
    assert.equal(affected.observation.state, 'unknown');
    assert.equal(affected.observation.source, source);
    assert.equal(result.registry.resources.find(row => row.id === 's26').availability.available, true, 'readable unrelated phone remains represented');
    assert.equal(result.registry.revision, 9);
    assert.equal(result.emulator.capacity.configured, 3);
    assert.equal(JSON.stringify(result).includes(f.root), false, 'no private paths in diagnostics');
    const ctx = createContext({ env: f.env, now: () => at, ...f.context });
    const diagnostics = [];
    const legacy = await statusView('linux', { audience: 'service' }, ctx);
    const diagnosed = await statusView('linux', { audience: 'service', onReadError: error => diagnostics.push(error) }, ctx);
    assert.ok(diagnostics.some(error => error.source === source));
    assert.deepEqual(diagnosed, legacy, 'opt-in diagnostics do not add fields or change legacy return values');
    assert.equal(treeDigest(f.root), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

for (const [label, corrupt] of [
  ['unreadable managed directory', f => writeFileSync(join(f.locks, 'emulators'), 'not a directory')],
  ['malformed managed record JSON', f => { mkdirSync(join(f.locks, 'emulators')); writeFileSync(join(f.locks, 'emulators', 'e-bbbbbbbbbbbb.json'), '{'); }],
  ['invalid managed record shape', f => { mkdirSync(join(f.locks, 'emulators')); writeFileSync(join(f.locks, 'emulators', 'e-bbbbbbbbbbbb.json'), '{"lease_id":"wrong","pids":[]}'); }],
  ['unreadable managed record', f => mkdirSync(join(f.locks, 'emulators', 'e-bbbbbbbbbbbb.json'), { recursive: true })],
]) test(`real readers degrade ${label} and preserve running inventory`, async () => {
  const f = readerFixture();
  try {
    corrupt(f);
    const before = treeDigest(f.root);
    const result = await readFarmSnapshot(f.options);
    assert.equal(result.degraded, true);
    assert.ok(result.errors.some(error => error.source === 'managed-emulators'));
    assert.equal(result.sources.status.state, 'unknown');
    assert.equal(result.registry.resources.find(row => row.id === 'emulator').availability.observation.state, 'unknown');
    assert.equal(result.emulator.running[0].avd, 'foreign-proof');
    assert.equal(result.registry.revision, 9);
    assert.equal(result.emulator.capacity.configured, 3);
    const ctx = createContext({ env: f.env, now: () => at, ...f.context });
    const diagnostics = [];
    assert.deepEqual(await statusView('linux', { audience: 'service', onReadError: error => diagnostics.push(error) }, ctx), await statusView('linux', { audience: 'service' }, ctx));
    assert.ok(diagnostics.some(error => error.source === 'managed-emulators'));
    assert.equal(treeDigest(f.root), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('real iPad mapper only observes its exact seeded identity, not another declared lane or alias', async () => {
  const ipad = listed.resources.find(row => row.id === 'ios-lane');
  const other = { ...ipad, id: 'res-other-ipad', lock: 'res-other-ipad', name: 'other-ipad', seeded: false, identity: { udid: 'not-observed', model: 'OtherTablet' } };
  const alias = { ...ipad, id: 'res-ipad-alias', lock: 'res-ipad-alias', name: 'ipad-alias', seeded: false };
  const f = readerFixture([ipad, other, alias]);
  const calls = [];
  f.options.sources.hostKey = () => 'mac';
  f.context.devicectl = async args => {
    calls.push(args);
    return { result: { devices: [{ identifier: 'seeded-ipad', hardwareProperties: { udid: ipad.identity.udid, productType: ipad.identity.model, reality: 'physical' }, connectionProperties: { pairingState: 'paired' }, deviceProperties: { bootState: 'booted', developerModeStatus: 'enabled' } }] } };
  };
  try {
    const before = treeDigest(f.root);
    const view = await readFarmSnapshot(f.options);
    assert.equal(view.registry.resources.find(row => row.id === 'ios-lane').availability.available, true);
    for (const id of [other.id, alias.id]) {
      const availability = view.registry.resources.find(row => row.id === id).availability;
      assert.equal(availability.available, false);
      assert.equal(availability.held, 'unknown');
      assert.equal(availability.observation.state, 'unknown');
      assert.equal(availability.observation.observed_at, null);
      assert.equal(availability.observation.error, 'unsupported-identity');
    }
    assert.deepEqual(calls, [['list', 'devices']]);
    assert.equal(treeDigest(f.root), before);
    // A changed identity at the seeded lock must not fall back to statusView's seeded lock reading.
    const changed = { ...ipad, identity: other.identity };
    writeFileSync(join(f.locks, 'registry.json'), JSON.stringify({ format: 1, rev: 10, resources: [changed], pools: [] }));
    mkdirSync(join(f.locks, 'mac-ios.lock'));
    writeFileSync(join(f.locks, 'mac-ios.lock', 'owner.json'), JSON.stringify({ kind: 'lease', lease_id: 'l-ipad-proof', expires_at: new Date(at + 60000).toISOString() }));
    const mismatch = await readFarmSnapshot(f.options);
    assert.equal(mismatch.registry.resources[0].availability.observation.state, 'unknown');
    assert.equal(mismatch.registry.resources[0].availability.observation.error, 'unsupported-identity');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
