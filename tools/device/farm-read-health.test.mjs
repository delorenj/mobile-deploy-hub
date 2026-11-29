import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { hermetic } from '../ci/test-fixtures.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { loadDevices } from '../ci/lib/devices.mjs';
import { processStart } from '../ci/lib/lock.mjs';
import { readEvents } from '../ci/lib/events.mjs';
import { readRegistryFile } from '../registry/store.mjs';
import { seed } from '../registry/seed.mjs';
import { createContext, lockActivity, phonesOf, statusView } from './claims.mjs';
import { hostPool, liveStart } from './emulator.mjs';
import { inventory } from './inventory.mjs';
import { readFarmSnapshot } from './farm-snapshot.mjs';
hermetic();
const at = Date.parse('2026-11-29T04:00:00Z');
const resources = seed(loadDevices(), { qaDevices: () => [] }).resources;

function digest(root) {
  const hash = createHash('sha256');
  const walk = path => {
    const info = statSync(path);
    hash.update(`${path.slice(root.length)}:${info.mode}:`);
    if (info.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name));
    else hash.update(readFileSync(path));
  };
  walk(root);
  return hash.digest('hex');
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'farm-source-health-'));
  const locks = join(root, 'locks'), proc = join(root, 'proc'), events = join(root, 'events');
  for (const dir of [locks, proc, events]) mkdirSync(dir);
  writeFileSync(join(locks, 'registry.json'), JSON.stringify({ format: 1, rev: 9, resources, pools: [{ name: 'emulator', gate: 'emulator', size: 3 }] }));
  const env = { HOME: root, HUB_LOCK_DIR: locks, HUB_EVENT_DIR: events, TMPDIR: root, PATH: '' };
  const context = {
    fleet: phonesOf(resources), policy: loadPolicy().policy, processStart: () => null, liveStart: () => null,
    inventory: options => inventory({ ...options, procRoot: proc }),
    adbQuery: async () => ({ note: null, listed: resources.filter(row => row.kind === 'phone').map(row => ({ id: row.identity.serial, state: 'device' })), serials: new Map() }),
  };
  const options = { env, now: () => at, sources: { hostKey: () => 'linux', context } };
  const fake = (pid, managed = false) => {
    const dir = join(proc, String(pid)); mkdirSync(dir);
    writeFileSync(join(dir, 'cmdline'), ['emulator', '-avd', `proof-${pid}`, '-port', String(pid)].join('\0'));
    writeFileSync(join(dir, 'environ'), managed ? 'HUB_MANAGED=1\0' : '');
    return dir;
  };
  fake(772001, true); fake(772002);
  return { root, locks, proc, events, env, context, options, fake };
}

async function compatibility(f, source) {
  const ctx = createContext({ env: f.env, now: () => at, ...f.context });
  const errors = [];
  const legacy = await statusView('linux', { audience: 'service' }, ctx);
  const diagnosed = await statusView('linux', { audience: 'service', onReadError: error => errors.push(error) }, ctx);
  assert.deepEqual(diagnosed, legacy, 'read diagnostics do not change legacy status fields or values');
  assert.ok(errors.some(error => error.source === source), JSON.stringify(errors));
}

function preserved(result, f) {
  assert.equal(result.degraded, true);
  assert.equal(result.sources.status.state, 'unknown');
  assert.equal(result.sources.status.error, 'partial-read-failure');
  assert.equal(result.registry.revision, 9);
  assert.equal(result.emulator.capacity.configured, 3);
  assert.equal(result.sources.registry.state, 'observed');
  assert.equal(result.registry.resources.find(row => row.id === 's24').availability.available, true, 'independent fake ADB observation stays readable');
  assert.equal(JSON.stringify(result).includes(f.root), false, 'diagnostics contain no scratch paths');
}

for (const code of ['ENOTDIR', 'EACCES']) test(`real process inventory ${code} is Unknown, not healthy-empty; state and legacy contract preserved`, async () => {
  const f = fixture();
  let restore = () => {};
  try {
    const baseline = await readFarmSnapshot(f.options);
    assert.equal(baseline.degraded, false);
    assert.deepEqual(baseline.emulator.running.map(row => row.managed), [true, false]);
    // A readable managed record remains represented when process enumeration fails.
    mkdirSync(join(f.locks, 'emulators'));
    writeFileSync(join(f.locks, 'emulators/e-bbbbbbbbbbbb.json'), JSON.stringify({ lease_id: 'e-bbbbbbbbbbbb', pids: [] }));
    const original = digest(f.root);
    if (code === 'ENOTDIR') { rmSync(f.proc, { recursive: true }); writeFileSync(f.proc, 'not a directory'); }
    else {
      const mode = statSync(f.proc).mode & 0o7777;
      chmodSync(f.proc, 0); restore = () => chmodSync(f.proc, mode);
    }
    assert.throws(() => readdirSync(f.proc), { code }, 'exercise the actual OS failure, not an injected exception');
    const before = code === 'ENOTDIR' ? digest(f.root) : null;
    const answer = await readFarmSnapshot(f.options);
    preserved(answer, f);
    assert.ok(answer.errors.some(error => error.source === 'inventory' && error.error === code));
    assert.equal(answer.sources.inventory.state, 'unknown');
    assert.equal(answer.sources.inventory.observed_at, null);
    assert.equal(answer.sources.inventory.error, code);
    assert.deepEqual(answer.emulator.running, []);
    assert.equal(answer.emulator.managed.length, 1);
    const pool = answer.registry.resources.find(row => row.id === 'emulator').availability;
    assert.equal(pool.held, 'unknown');
    assert.equal(pool.available, false);
    await compatibility(f, 'inventory');
    restore(); restore = () => {};
    assert.equal(digest(f.root), code === 'ENOTDIR' ? before : original);
  } finally { restore(); rmSync(f.root, { recursive: true, force: true }); }
});

for (const failure of ['missing-root', 'cmdline-directory', 'cmdline-permission', 'environ-directory', 'cwd-file', 'managed-json', 'managed-shape', 'managed-directory'])
  test(`inventory read-health audit: ${failure} is explicit and readable process rows survive`, async () => {
    const f = fixture();
    let restore = () => {};
    try {
      const original = digest(f.root);
      let source = 'inventory';
      const first = join(f.proc, '772001');
      if (failure === 'missing-root') rmSync(f.proc, { recursive: true });
      else if (failure === 'cmdline-directory') { rmSync(join(first, 'cmdline')); mkdirSync(join(first, 'cmdline')); }
      else if (failure === 'cmdline-permission') {
        const path = join(first, 'cmdline'), mode = statSync(path).mode & 0o7777;
        chmodSync(path, 0); restore = () => chmodSync(path, mode);
        assert.throws(() => readFileSync(path), { code: 'EACCES' });
      } else if (failure === 'environ-directory') {
        source = 'inventory-ownership'; rmSync(join(first, 'environ')); mkdirSync(join(first, 'environ'));
      } else if (failure === 'cwd-file') { source = 'inventory-metadata'; writeFileSync(join(first, 'cwd'), 'not a link'); }
      else {
        source = 'inventory-ownership';
        const path = join(f.locks, 'managed.json');
        if (failure === 'managed-directory') mkdirSync(path);
        else writeFileSync(path, failure === 'managed-json' ? '{' : '{"pids":"bad"}');
      }
      const before = failure === 'cmdline-permission' ? original : digest(f.root);
      const answer = await readFarmSnapshot(f.options);
      preserved(answer, f);
      assert.ok(answer.errors.some(error => error.source === source));
      assert.equal(answer.sources.inventory.state, 'unknown');
      if (failure !== 'missing-root') assert.ok(answer.emulator.running.some(row => row.avd === 'proof-772002'), 'readable foreign row retained');
      if (source === 'inventory-ownership') assert.equal(answer.emulator.running.find(row => row.avd === 'proof-772002').managed, null, 'failed ownership is not proof of foreign ownership');
      await compatibility(f, source);
      restore(); restore = () => {};
      assert.equal(digest(f.root), before);
    } finally { restore(); rmSync(f.root, { recursive: true, force: true }); }
  });

test('ordinary per-PID exit races and empty kernel cmdlines are healthy, not blanket failure', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.proc, '772003')); // enumerated, then its cmdline is already gone
    writeFileSync(join(f.proc, '772003/cmdline'), '');
    mkdirSync(join(f.proc, '772004')); // an exited PID has no cmdline
    const before = digest(f.root);
    const answer = await readFarmSnapshot(f.options);
    assert.equal(answer.degraded, false);
    assert.equal(answer.sources.inventory.state, 'observed');
    assert.equal(answer.emulator.running.length, 2);
    assert.equal(digest(f.root), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

for (const kind of ['directory', 'month', 'malformed']) test(`ETA history ${kind} failure is explicit without discarding Claims or inventory`, async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.locks, 's24.queue'));
    writeFileSync(join(f.locks, 's24.queue/proof.json'), JSON.stringify({ format: 1, kind: 'lease', lease_id: 'l-proof', holder: 'fixture', why: 'proof', enqueued_at: new Date(at).toISOString(), expires_at: new Date(at + 60000).toISOString() }));
    if (kind === 'directory') { rmSync(f.events, { recursive: true }); writeFileSync(f.events, 'not a directory'); }
    else if (kind === 'month') mkdirSync(join(f.events, '2026-11.jsonl'));
    else writeFileSync(join(f.events, '2026-11.jsonl'), '{\n');
    const before = digest(f.root);
    const errors = [];
    assert.deepEqual([...readEvents({ env: f.env, since: at - 60000, until: at + 1, log: () => {}, onReadError: error => errors.push(error) })], [...readEvents({ env: f.env, since: at - 60000, until: at + 1, log: () => {} })]);
    assert.equal(errors[0].source, 'events');
    const answer = await readFarmSnapshot(f.options);
    assert.equal(answer.degraded, true);
    assert.ok(answer.errors.some(error => error.source === 'events'));
    assert.equal(answer.claims.waiters.length, 1);
    assert.equal(answer.claims.waiters[0].eta, null);
    assert.equal(answer.emulator.running.length, 2);
    assert.equal(answer.sources.inventory.state, 'observed');
    await compatibility(f, 'events');
    assert.equal(digest(f.root), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('unreadable capacity override cannot silently select healthy Registry/default capacity', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.locks, 'emulator-pool'));
    const before = digest(f.root), diagnostics = [];
    assert.equal(hostPool(f.env, { useEnv: false, registrySize: 3 }), 3, 'legacy fallback unchanged');
    assert.equal(hostPool(f.env, { useEnv: false, registrySize: 3, onReadError: error => diagnostics.push(error) }), 3);
    assert.deepEqual(diagnostics, [{ source: 'emulator-pool', error: 'EISDIR' }]);
    const answer = await readFarmSnapshot(f.options);
    assert.equal(answer.degraded, true);
    assert.equal(answer.emulator.capacity.configured, null);
    assert.ok(answer.errors.some(error => error.source === 'emulator-pool'));
    assert.equal(answer.registry.revision, 9);
    assert.equal(answer.emulator.running.length, 2);
    assert.equal(digest(f.root), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('retiring Resource remains visible/unknown when activity cannot prove it idle', async () => {
  const f = fixture();
  try {
    const retired = { ...resources[0], retired_at: new Date(at - 1000).toISOString() };
    writeFileSync(join(f.locks, 'registry.json'), JSON.stringify({ format: 1, rev: 9, resources: [retired], pools: [] }));
    writeFileSync(join(f.locks, 's24.queue'), 'not a directory');
    const diagnostics = [], before = digest(f.root);
    assert.deepEqual(lockActivity('s24', { env: f.env, now: () => at, onReadError: error => diagnostics.push(error) }), lockActivity('s24', { env: f.env, now: () => at }));
    assert.equal(diagnostics[0].source, 'queue');
    const answer = await readFarmSnapshot(f.options);
    assert.equal(answer.degraded, true);
    assert.equal(answer.registry.resources[0].visibility, 'retiring');
    assert.equal(answer.registry.resources[0].availability.held, 'unknown');
    assert.equal(digest(f.root), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('repeated Registry read failure is observable without changing readRegistryFile legacy result', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.locks, 'registry.json'), '{');
    const errors = [], before = digest(f.root);
    assert.equal(readRegistryFile(f.env, { onReadError: error => errors.push(error) }), readRegistryFile(f.env));
    assert.deepEqual(errors, [{ source: 'registry', error: 'unreadable' }]);
    const answer = await readFarmSnapshot(f.options);
    assert.equal(answer.degraded, true);
    assert.equal(answer.sources.registry.state, 'unknown');
    assert.equal(answer.registry.source, 'seed');
    assert.equal(answer.emulator.running.length, 2);
    assert.equal(digest(f.root), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('unreadable process identity propagates through real lock and Queue readers with the affected lock', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.proc, '772001/stat'));
    f.context.processStart = (_pid, options) => processStart(772001, { ...options, procRoot: f.proc });
    mkdirSync(join(f.locks, 's24.lock'));
    writeFileSync(join(f.locks, 's24.lock/owner.json'), JSON.stringify({ kind: 'lease', lease_id: 'l-proof', host: hostname(), holder_pid: process.pid,
      holder_process_start: 'expected', started_at: new Date(at - 1000).toISOString(), expires_at: new Date(at + 60000).toISOString() }));
    mkdirSync(join(f.locks, 's24.queue'));
    writeFileSync(join(f.locks, 's24.queue/proof.json'), JSON.stringify({ format: 1, kind: 'lease', lease_id: 'l-wait', pid: process.pid,
      host: hostname(), process_start: 'expected', enqueued_at: new Date(at).toISOString() }));
    const before = digest(f.root);
    const answer = await readFarmSnapshot(f.options);
    assert.equal(answer.degraded, true);
    assert.ok(answer.errors.some(error => error.source === 'process-start' && error.lock === 's24'));
    assert.equal(answer.registry.resources[0].availability.held, 'unknown');
    assert.equal(answer.registry.resources[0].availability.available, false);
    assert.equal(answer.claims.leases.length, 1);
    assert.equal(answer.claims.waiters.length, 1);
    assert.equal(answer.emulator.running.length, 2);
    await compatibility(f, 'process-start');
    assert.equal(digest(f.root), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('retiring declarations survive a later status timeout until activity can be read', async () => {
  const f = fixture();
  try {
    const retired = { ...resources[0], retired_at: new Date(at - 1000).toISOString() };
    writeFileSync(join(f.locks, 'registry.json'), JSON.stringify({ format: 1, rev: 9, resources: [retired], pools: [] }));
    let checkpoint;
    const answer = await readFarmSnapshot({ ...f.options, timeoutMs: 10, onPartial: value => { checkpoint = value; },
      sources: { ...f.options.sources, statusView: () => new Promise(() => {}) } });
    assert.equal(checkpoint.registry.resources[0].visibility, 'retiring');
    assert.equal(checkpoint.registry.resources[0].availability.held, 'unknown');
    assert.equal(answer.degraded, true);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('unreadable managed process lifetime is unknown, not positive proof of a dead process', async () => {
  const f = fixture();
  try {
    const dir = join(f.proc, '772001');
    mkdirSync(join(dir, 'stat'));
    mkdirSync(join(f.locks, 'emulators'));
    writeFileSync(join(f.locks, 'emulators/e-bbbbbbbbbbbb.json'), JSON.stringify({ lease_id: 'e-bbbbbbbbbbbb', pids: [{ pid: 772001, start: 'expected' }] }));
    f.context.liveStart = (pid, options) => liveStart(pid, { ...options, procRoot: f.proc });
    const diagnostics = [], before = digest(f.root);
    assert.equal(liveStart(772001, { procRoot: f.proc, onReadError: error => diagnostics.push(error) }), null);
    assert.equal(processStart(772001, { procRoot: f.proc, onReadError: error => diagnostics.push(error) }), null);
    assert.deepEqual(diagnostics.map(error => error.source), ['managed-processes', 'process-start']);
    const answer = await readFarmSnapshot(f.options);
    assert.equal(answer.degraded, true);
    assert.ok(answer.errors.some(error => error.source === 'managed-processes'));
    assert.equal(answer.emulator.managed[0].pids[0].alive, null);
    assert.equal(answer.emulator.running.length, 2);
    assert.equal(answer.emulator.running.find(row => row.avd === 'proof-772001').managed, true, 'independent environment tag still proves managed ownership');
    assert.equal(answer.emulator.running.find(row => row.avd === 'proof-772002').managed, null);
    assert.equal(answer.sources.inventory.state, 'unknown');
    await compatibility(f, 'managed-processes');
    assert.equal(digest(f.root), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
