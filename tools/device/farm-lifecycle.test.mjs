import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermetic } from '../ci/test-fixtures.mjs';
import { FARM_TIMEOUT_MS, readFarmSnapshot } from './farm-snapshot.mjs';
hermetic();

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const linux = { skip: process.platform !== 'linux' };
const moduleUrl = new URL('./farm-snapshot.mjs', import.meta.url).href;
const cliPath = fileURLToPath(new URL('./hub-farm-snapshot.mjs', import.meta.url));
const lifecycleEvents = ['SIGINT', 'SIGTERM', 'exit', 'beforeExit', 'disconnect'];
const listeners = () => lifecycleEvents.map(name => process.rawListeners(name));
function fixture(blocked = true) {
  const root = mkdtempSync(join(tmpdir(), 'farm-lifecycle-'));
  const locks = join(root, 'locks');
  mkdirSync(locks);
  if (blocked) assert.equal(spawnSync('mkfifo', [join(locks, 'registry.json')]).status, 0);
  else writeFileSync(join(locks, 'registry.json'), JSON.stringify({ format: 1, rev: 9, resources: [], pools: [] }));
  return { root, env: { HOME: root, TMPDIR: root, HUB_LOCK_DIR: locks, PATH: '' },
    unchanged: () => [statSync(join(locks, 'registry.json')).mode, blocked ? null : readFileSync(join(locks, 'registry.json'), 'utf8')] };
}
function identity(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
    return { pid, state: fields[0], ppid: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
  } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
function children(pid) {
  try { return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number); }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return []; throw error; }
}
const live = record => { const current = identity(record.pid); return current?.start === record.start && !['Z', 'X'].includes(current.state); };
async function until(check, timeout = 1800) {
  const end = performance.now() + timeout;
  do { if (check()) return; await pause(10); } while (performance.now() < end);
  assert.fail('test-owned process condition did not settle within the bound');
}
function procText(pid, name) {
  try { return readFileSync(`/proc/${pid}/${name}`, 'utf8'); }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
async function ownedReaders(caller, count, records) {
  const remember = (pid, parent) => {
    const record = identity(pid);
    // A fork may not have completed setsid/exec yet. Retain only lifetime-checked private groups.
    if (!record || record.ppid !== parent || record.group !== pid) return null;
    if (!records.some(saved => saved.pid === pid && saved.start === record.start)) records.push(record);
    return record;
  };
  await until(() => {
    // Only the caller this test just spawned and its direct query-owned descendants.
    const supervisors = children(caller.pid).map(pid => remember(pid, caller.pid)).filter(Boolean);
    const readers = supervisors.flatMap(supervisor => children(supervisor.pid)
      .map(pid => remember(pid, supervisor.pid)).filter(Boolean));
    const ready = (record, command) => {
      const cmdline = procText(record.pid, 'cmdline');
      const worker = command === 'farm-snapshot-worker.mjs';
      const wait = worker ? procText(record.pid, 'wchan') : null;
      const current = identity(record.pid);
      return cmdline?.includes(command) && (!worker || wait?.includes('wait_for_partner')) &&
        current?.start === record.start && current.ppid === record.ppid && current.group === record.pid;
    };
    return supervisors.length === count && readers.length === count &&
      supervisors.every(record => ready(record, 'farm-snapshot-supervisor.mjs')) &&
      readers.every(record => ready(record, 'farm-snapshot-worker.mjs'));
  });
  for (const record of records) assert.equal(record.group, record.pid, 'each query-owned process has a private group');
  return records;
}
function launch(args, env) {
  const caller = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  caller.output = '';
  caller.errors = '';
  caller.stdout.on('data', data => { caller.output += data; });
  caller.stderr.on('data', data => { caller.errors += data; });
  caller.closed = once(caller, 'close');
  return caller;
}
async function cleanup(caller, records) {
  if (caller.exitCode === null && caller.signalCode === null) caller.kill('SIGKILL');
  await caller.closed;
  for (const record of records) if (live(record)) process.kill(-record.group, 'SIGKILL');
  await until(() => records.every(record => !live(record)));
}

for (const signal of ['SIGTERM', 'SIGINT']) test(`real CLI ${signal} cleans its blocked reader without changing signal exit semantics`, linux, async t => {
  const f = fixture();
  const before = f.unchanged();
  const sentinel = launch(['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], f.env);
  const caller = launch([cliPath, '--json'], f.env);
  const records = [];
  try {
    await ownedReaders(caller, 1, records);
    const sentAt = performance.now();
    caller.kill(signal);
    const [code, actualSignal] = await caller.closed;
    assert.equal(code, null);
    assert.equal(actualSignal, signal);
    await until(() => records.every(record => !live(record)), FARM_TIMEOUT_MS);
    assert.ok(performance.now() - sentAt < FARM_TIMEOUT_MS);
    assert.equal(sentinel.exitCode, null);
    assert.equal(process.kill(sentinel.pid, 0), true);
    assert.deepEqual(f.unchanged(), before);
    t.diagnostic(`${signal}: query-owned supervisor/reader stopped in ${(performance.now() - sentAt).toFixed(1)} ms; sentinel survived`);
  } finally {
    await cleanup(caller, records);
    sentinel.kill('SIGTERM'); await sentinel.closed;
    rmSync(f.root, { recursive: true, force: true });
  }
});

const handlerScript = `
  import { readFarmSnapshot } from ${JSON.stringify(moduleUrl)};
  import { writeFileSync } from 'node:fs';
  const events = ${JSON.stringify(lifecycleEvents)};
  process.on('SIGTERM', () => process.stdout.write('handled\\n'));
  process.on('exit', code => writeFileSync(process.env.HOME + '/exit-code', String(code)));
  const before = events.map(name => process.rawListeners(name));
  const calls = Array.from({length:3}, () => readFarmSnapshot());
  const after = events.map(name => process.rawListeners(name));
  if (before.some((list, i) => list.length !== after[i].length || list.some((fn,j) => fn !== after[i][j]))) process.exit(99);
  process.stdin.on('data', () => process.exit(23));
  process.stdout.write('ready\\n');
  await Promise.all(calls);
`;
test('library explicit exit cleans three concurrent blocked reads and preserves caller handlers', linux, async t => {
  const f = fixture();
  const before = f.unchanged();
  const caller = launch(['--input-type=module', '-e', handlerScript], f.env);
  const records = [];
  try {
    await ownedReaders(caller, 3, records);
    caller.kill('SIGTERM');
    await until(() => caller.output.includes('handled\n'));
    assert.equal(caller.exitCode, null, 'caller custom signal handler retains control');
    assert.ok(records.every(live), 'the handled signal does not cancel queries');
    caller.stdin.write('exit');
    assert.deepEqual(await caller.closed, [23, null], caller.errors);
    await until(() => records.every(record => !live(record)), FARM_TIMEOUT_MS);
    assert.equal(readFileSync(join(f.root, 'exit-code'), 'utf8'), '23', 'caller exit listener still runs');
    assert.deepEqual(f.unchanged(), before);
    t.diagnostic('explicit exit: all three query reader groups stopped; original signal/exit handlers retained');
  } finally { await cleanup(caller, records); rmSync(f.root, { recursive: true, force: true }); }
});

test('supervisor deadline remains effective when the library caller event loop is blocked', linux, async () => {
  const f = fixture();
  const script = `import { readFarmSnapshot } from ${JSON.stringify(moduleUrl)};
    const pending = readFarmSnapshot({timeoutMs:1200});
    process.stdin.on('data', () => { const end = Date.now() + 2600; while (Date.now() < end) {} });
    process.stdout.write(JSON.stringify(await pending));`;
  const caller = launch(['--input-type=module', '-e', script], f.env);
  const records = [];
  try {
    await ownedReaders(caller, 1, records);
    caller.stdin.write('block');
    await until(() => records.every(record => !live(record)), 2000);
    assert.equal(caller.exitCode, null, 'caller event loop is still blocked after query cleanup');
    caller.stdin.end();
    assert.deepEqual(await caller.closed, [0, null], caller.errors);
    assert.equal(JSON.parse(caller.output).errors[0].error, 'timeout');
  } finally { await cleanup(caller, records); rmSync(f.root, { recursive: true, force: true }); }
});

test('supervisor disconnect during startup cannot leave a reader behind', linux, async () => {
  const f = fixture();
  const supervisor = fork(new URL('./farm-snapshot-supervisor.mjs', import.meta.url), [String(Date.now() + FARM_TIMEOUT_MS)], {
    env: f.env, execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = once(supervisor, 'exit');
  try {
    supervisor.disconnect();
    assert.deepEqual(await exited, [0, null]);
    assert.equal(identity(supervisor.pid), null, 'supervisor reaps any startup reader before exiting');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('an early query-owned reader exit still reports WORKER_EXIT and cleans the supervisor', linux, async () => {
  const f = fixture();
  const caller = launch(['--input-type=module', '-e', `import { readFarmSnapshot } from ${JSON.stringify(moduleUrl)};
    process.stdout.write(JSON.stringify(await readFarmSnapshot()));`], f.env);
  const records = [];
  try {
    await ownedReaders(caller, 1, records);
    const reader = records.find(record => record.ppid !== caller.pid);
    assert.ok(live(reader));
    process.kill(-reader.group, 'SIGKILL');
    assert.deepEqual(await caller.closed, [0, null], caller.errors);
    assert.equal(JSON.parse(caller.output).errors[0].error, 'WORKER_EXIT');
    await until(() => records.every(record => !live(record)));
  } finally { await cleanup(caller, records); rmSync(f.root, { recursive: true, force: true }); }
});

for (const blocked of [false, true]) test(`concurrent ${blocked ? 'timeout' : 'success'} reads leave caller lifecycle listeners unchanged`, async () => {
  const f = fixture(blocked);
  try {
    const before = listeners();
    const calls = Array.from({ length: 6 }, () => readFarmSnapshot({ env: f.env, timeoutMs: blocked ? 350 : 2000 }));
    assert.deepEqual(listeners(), before, 'no library lifecycle handlers while reads are active');
    const results = await Promise.all(calls);
    assert.deepEqual(listeners(), before, 'no leaked/removed caller lifecycle handlers');
    if (blocked) for (const result of results) assert.equal(result.errors[0].error, 'timeout');
    else for (const result of results) {
      assert.equal(result.registry.revision, 9);
      assert.ok(result.errors.every(error => error.source !== 'farm-worker'), 'normal collection returns its snapshot, not a worker failure');
    }
    if (process.platform === 'linux') await until(() => children(process.pid).length === 0);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
