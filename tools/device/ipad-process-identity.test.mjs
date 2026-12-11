import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { alive, lifetime } from './ipad-safety.mjs';
import { MAC_IDENTITY_SOURCE, macObservation } from './ipad-process-identity.mjs';
import { runnerFence, wda } from './ipad-wda.mjs';
import { newInstance, startBroker } from './ipad-wda-broker.mjs';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const observation = stdout => macObservation(4242, { helperPath: () => '/fixture/helper', run: () => ({ status: 0, stdout }) });

test('embedded native helper compiles and rejects malformed kernel observations with a hermetic libproc stub', t => {
  if (process.platform !== 'linux') { t.skip('Linux compiler fixture; native macOS is separate'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'proc-src-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const header = '#include <stdint.h>\n#define PROC_PIDTBSDINFO 3\nstruct proc_bsdinfo { uint32_t pbi_pid; uint32_t pbi_status; uint64_t pbi_start_tvsec; uint64_t pbi_start_tvusec; };\nint proc_pidinfo(int, int, uint64_t, void *, int);\n';
  writeFileSync(join(dir, 'libproc.h'), header);
  writeFileSync(join(dir, 'helper.c'), MAC_IDENTITY_SOURCE);
  writeFileSync(join(dir, 'stub.c'), '#include "libproc.h"\n#include <stdlib.h>\nint proc_pidinfo(int p, int f, uint64_t a, void *v, int size) { (void)f; (void)a; struct proc_bsdinfo *b=v; int mode=atoi(getenv("MODE") ? getenv("MODE") : "0"); b->pbi_pid=mode==1 ? p+1 : p; b->pbi_status=2; b->pbi_start_tvsec=mode==2 ? 0 : 1700000000; b->pbi_start_tvusec=mode==3 ? 1000000 : 123456; return mode==4 ? 0 : size; }\n');
  const binary = join(dir, 'helper');
  const cc = spawnSync('cc', ['-std=c11', '-O2', '-Wall', '-Werror', '-I', dir, join(dir, 'helper.c'), join(dir, 'stub.c'), '-o', binary], { encoding: 'utf8', timeout: 15000 });
  assert.equal(cc.status, 0, cc.stderr);
  const run = (pid, mode = '0') => spawnSync(binary, [pid], { encoding: 'utf8', env: { PATH: process.env.PATH, MODE: mode } });
  assert.equal(run('4242').stdout, '2 1700000000 123456\n');
  for (const mode of ['1', '2', '3', '4']) assert.notEqual(run('4242', mode).status, 0);
  for (const pid of ['-1', '0', '2x', '2147483648']) assert.notEqual(run(pid).status, 0);
});

test('fine mac identity parses one kernel observation and rejects invalid/unavailable output', () => {
  assert.deepEqual(observation('2 1700000000 123456\n'), { status: 2, start: 'mac:1700000000:123456' });
  for (const output of ['', '2 1700000000 1000000\n', '2 1700000000 01\n', '2 0 1\n', '7 1700000000 1\n', '2 1700000000 1\nextra']) assert.equal(observation(output), null);
  assert.equal(macObservation(4242, { helperPath: () => null }), null);
  assert.equal(macObservation(4242, { helperPath: () => '/fake', run: () => ({ status: 1, stdout: '2 1700000000 1\n' }) }), null);
  assert.equal(macObservation(4242, { helperPath: () => { throw Error('compiler'); } }), null);
  const observe = () => observation('2 1700000000 123456\n');
  assert.equal(lifetime(4242, { platform: 'darwin', observe }), 'mac:1700000000:123456');
  assert.equal(alive({ pid: 4242, start: 'ps:Thu Dec 10 12:34:56 2026' }, { platform: 'darwin', observe }), false);
});

async function fixture(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wi-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const instance = newInstance(), socket = join(dir, 'wda.sock');
  const lease = { id: 'fixture' };
  const record = { format: 2, lease, supervisor: { pid: 4242, start: 'mac:1700000000:123456' }, child: { pid: 4243, start: 'mac:1700000000:444444' }, instance, socket, url: 'http://fixture.invalid:8100' };
  writeFileSync(join(dir, 'runner.json'), JSON.stringify(record));
  let current = '2 1700000000 123456\n'; let sends = 0; const controller = new AbortController();
  const observe = pid => pid === 4242 ? observation(current) : observation('2 1700000000 444444\n');
  const ctx = { fence: { take: lease, check() {} }, processAlive: r => alive(r, { platform: 'darwin', observe }) };
  const fence = runnerFence(ctx, dir);
  const broker = await startBroker({ socketPath: socket, instance, signal: controller.signal, fence, getRunner: () => record,
    request: async (...args) => { sends++; return overrides.request ? overrides.request(...args) : { ok: true, status: 200, json: async () => ({ value: null }) }; },
    ...(overrides.beforeDispatch ? { beforeDispatch: overrides.beforeDispatch } : {}) });
  t.after(() => broker.close());
  const call = () => wda({ ...ctx, fence }, record, '/session/id/actions', {}, new AbortController().signal);
  return { call, fence, controller, set: value => { current = value; }, sends: () => sends };
}

test('real runner fence and IPC deny same PID same second new microsecond, unknown, reaped and zombie', async t => {
  const f = await fixture(t);
  await f.call(); assert.equal(f.sends(), 1);
  for (const output of ['2 1700000000 123457\n', '', '5 1700000000 123456\n', '6 1700000000 123456\n']) {
    f.set(output); await assert.rejects(f.call(), /stale/); assert.equal(f.sends(), 1);
  }
});

test('real runner fence with real IPC refuses changed kernel identity in check-to-dispatch gap', async t => {
  const entered = deferred(), resume = deferred();
  const f = await fixture(t, { beforeDispatch: async () => { entered.resolve(); await resume.promise; } });
  const pending = assert.rejects(f.call()); await entered.promise;
  f.set('2 1700000000 123457\n'); resume.resolve(); await pending; assert.equal(f.sends(), 0);
});

test('real runner fence and IPC abort in-flight on monitored supervisor identity loss', async t => {
  const entered = deferred(), aborted = deferred();
  const f = await fixture(t, { request: async (_url, { signal }) => {
    entered.resolve(); return new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason); }, { once: true }));
  } });
  const pending = assert.rejects(f.call()); await entered.promise; f.set('');
  await aborted.promise; await pending; assert.equal(f.sends(), 1);
  await assert.rejects(f.call()); assert.equal(f.sends(), 1);
});
