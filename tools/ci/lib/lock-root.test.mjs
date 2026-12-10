// Cross-process root selection and contention only: no adb, device, emulator or live lock root is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { lockDir } from './lock.mjs';
import { lockIsFree, reapIfFree } from './qa-phones.mjs';
import { hermetic } from '../test-fixtures.mjs';

hermetic();

const library = new URL('./lock.mjs', import.meta.url).href;
const cli = fileURLToPath(new URL('../../device/hub-device.mjs', import.meta.url));
const jobSource = `
  import { withLock } from ${JSON.stringify(library)};
  try {
    await withLock('adb', async () => console.log('JOB_RAN'), { timeoutMs: 0, log: () => {} });
  } catch (error) {
    console.log(JSON.stringify({ code: error.code, owner: error.owner }));
    process.exitCode = 1;
  }
`;
const evaluate = (source, env) => spawnSync(process.execPath, ['--input-type=module', '-e', source], { env, encoding: 'utf8', timeout: 10_000 });
const runCli = (env, ...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 10_000 });
const ok = result => {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'hub-lock-root-'));
  const homes = ['runner', 'profile'].map(name => join(root, name));
  const envs = homes.map(HOME => {
    // No host-key file: keep s26 local even on a Mac test runner; never enter peer forwarding/network discovery.
    mkdirSync(HOME, { recursive: true });
    return { ...process.env, HOME, HUB_LOCK_DIR: join(root, 'shared-locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_ADB: join(root, 'must-not-run-adb'), HUB_DEVICE_POLL_MS: '5' };
  });
  return { root, homes, envs, lock: join(root, 'shared-locks/adb.lock'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('the default lock root is the OS account home, not either process HOME; selection writes nothing', () => {
  const f = fixture();
  try {
    const source = `import { lockDir } from ${JSON.stringify(library)}; console.log(lockDir());`;
    const before = f.homes.map(home => readdirSync(home));
    for (const env of f.envs) {
      const { HUB_LOCK_DIR: _override, ...withoutOverride } = env;
      const selected = ok(evaluate(source, withoutOverride)).stdout.trim();
      assert.equal(selected, join(userInfo().homedir, '.cache/mobile-deploy-hub/locks'));
    }
    assert.deepEqual(f.homes.map(home => readdirSync(home)), before);
    assert.ok(!existsSync(join(f.root, 'shared-locks')));
  } finally { f.cleanup(); }
});

test('an explicit root wins in both HOME environments, including the QA lock reader', async () => {
  const f = fixture();
  try {
    for (const env of f.envs) assert.equal(lockDir(env), env.HUB_LOCK_DIR);
    mkdirSync(f.lock, { recursive: true });
    for (const env of f.envs) {
      assert.equal(lockIsFree('adb', env), false);
      let called = false;
      assert.equal(await reapIfFree({ lock: 'adb', port: 5060 }, { env, home: env.HOME, runner: () => { called = true; }, inventoryOf: () => ({ adb_servers: [{ port: 5060, pid: 1 }], emulators: [], xvfb: [] }) }), false);
      assert.equal(called, false, 'a profile must not mistake the shared hold for a free lock');
    }
  } finally { f.cleanup(); }
});

async function holdJob(env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withLock } from ${JSON.stringify(library)};
    await withLock('adb', async () => {
      const release = new Promise(done => process.once('message', done));
      process.send('held');
      await release;
    }, { log: () => {} });
    process.disconnect();
  `], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    const [message] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(10_000) }),
      exited.then(result => { throw new Error(`job exited before acquiring: ${JSON.stringify(result)} ${stderr}`); }),
    ]);
    assert.equal(message, 'held');
  } catch (error) {
    child.kill('SIGTERM');
    await exited;
    throw error;
  }
  return {
    release: async () => {
      child.send('release');
      const result = await exited;
      assert.deepEqual(result, { code: 0, signal: null }, stderr);
    },
    cleanup: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    },
  };
}

for (const [leaseSide, jobSide] of [[0, 1], [1, 0]]) {
  test(`CLI lease in HOME ${leaseSide} blocks a real withLock process in HOME ${jobSide}`, { timeout: 20_000 }, () => {
    const f = fixture();
    try {
      ok(runCli(f.envs[leaseSide], 'lease', 's26', '--no-connect', '--for', '1m', '--wait', '0', '--why', 'hermetic root proof', '--id', 'cross-home', '--json'));
      const held = readFileSync(join(f.lock, 'owner.json'), 'utf8');
      const blocked = evaluate(jobSource, f.envs[jobSide]);
      assert.ifError(blocked.error);
      assert.equal(blocked.status, 1, blocked.stderr);
      const answer = JSON.parse(blocked.stdout);
      assert.equal(answer.code, 'HUB_LOCK_TIMEOUT');
      assert.equal(answer.owner.lease_id, 'cross-home');
      assert.equal(readFileSync(join(f.lock, 'owner.json'), 'utf8'), held, 'the contender leaves the CLI lease unchanged');
      ok(runCli(f.envs[jobSide], 'release', 'cross-home'));
      assert.equal(ok(evaluate(jobSource, f.envs[jobSide])).stdout.trim(), 'JOB_RAN');
      assert.ok(!existsSync(f.lock));
      assert.ok(!existsSync(join(f.envs[0].HUB_LOCK_DIR, 'adb.queue')) || readdirSync(join(f.envs[0].HUB_LOCK_DIR, 'adb.queue')).length === 0);
    } finally { f.cleanup(); }
  });

  test(`real withLock in HOME ${jobSide} blocks a CLI lease in HOME ${leaseSide}`, { timeout: 20_000 }, async () => {
    const f = fixture();
    let job;
    try {
      job = await holdJob(f.envs[jobSide]);
      const held = readFileSync(join(f.lock, 'owner.json'), 'utf8');
      const blocked = runCli(f.envs[leaseSide], 'lease', 's26', '--no-connect', '--for', '1m', '--wait', '0', '--why', 'hermetic root proof', '--id', 'after-job');
      assert.ifError(blocked.error);
      assert.equal(blocked.status, 76, blocked.stderr);
      assert.match(blocked.stderr, /HUB_DEVICE_BUSY/);
      assert.equal(readFileSync(join(f.lock, 'owner.json'), 'utf8'), held, 'the CLI leaves the running job unchanged');
      await job.release();
      ok(runCli(f.envs[leaseSide], 'lease', 's26', '--no-connect', '--for', '1m', '--wait', '0', '--why', 'hermetic root proof', '--id', 'after-job'));
      ok(runCli(f.envs[jobSide], 'release', 'after-job'));
      assert.ok(!existsSync(f.lock));
    } finally { await job?.cleanup(); f.cleanup(); }
  });
}
