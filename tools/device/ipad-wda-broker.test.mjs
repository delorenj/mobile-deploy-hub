import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import test from 'node:test';
import { brokerRequest, newInstance, startBroker } from './ipad-wda-broker.mjs';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const root = t => { const p = mkdtempSync(join(tmpdir(), 'wb-')); t.after(() => rmSync(p, { recursive: true, force: true })); return p; };
const answer = { ok: true, status: 200, json: async () => ({ value: null }) };
const make = async (t, extra = {}) => {
  const socket = join(root(t), 's'); const instance = newInstance(); const controller = new AbortController();
  const runner = { socket, instance, url: 'http://fixture.invalid:8100' };
  const broker = await startBroker({ socketPath: socket, instance, signal: controller.signal, fence: { check() {} }, getRunner: () => runner, request: async () => answer, ...extra });
  t.after(() => broker.close());
  return { runner, controller, broker };
};

test('real IPC allows live matching instance and refuses reused or unknown instance before HTTP', async t => {
  let count = 0;
  const { runner } = await make(t, { request: async () => { count++; return answer; } });
  const signal = new AbortController().signal;
  assert.deepEqual(await (await brokerRequest(runner, '/session/id/actions', 'POST', {}, signal)).json(), { value: null });
  await assert.rejects(brokerRequest({ ...runner, instance: newInstance() }, '/session/id/actions', 'POST', {}, signal), /instance mismatch/);
  await assert.rejects(brokerRequest({ ...runner, instance: { nonce: '', monotonic: '' } }, '/session/id/actions', 'POST', {}, signal), /invalid supervisor/);
  assert.equal(count, 1);
});

test('replacement socket cannot learn the instance key or receive a WDA request', async t => {
  const socket = join(root(t), 's'), instance = newInstance();
  let received = '';
  const fake = createServer(peer => peer.on('data', chunk => { received += chunk; peer.end(`${JSON.stringify({ challenge: 'a'.repeat(64), proof: 'b'.repeat(64) })}\n`); }));
  await new Promise(resolve => fake.listen(socket, resolve));
  t.after(() => fake.close());
  await assert.rejects(brokerRequest({ socket, instance }, '/session/id/actions', 'POST', { dangerous: true }, new AbortController().signal), /instance mismatch/);
  assert(!received.includes(instance.key));
  assert(!received.includes('dangerous'));
});

test('real IPC exit between first check and initiation never sends HTTP', async t => {
  const entered = deferred(), resume = deferred(); let count = 0;
  const { runner, controller } = await make(t, { beforeDispatch: async () => { entered.resolve(); await resume.promise; }, request: async () => { count++; return answer; } });
  const call = brokerRequest(runner, '/session/id/actions', 'POST', {}, new AbortController().signal);
  const rejected = assert.rejects(call);
  await entered.promise; controller.abort(); resume.resolve(); await rejected;
  assert.equal(count, 0);
});

test('real IPC supervisor shutdown aborts in-flight request and forbids later dispatch', async t => {
  const entered = deferred(), aborted = deferred(); let count = 0;
  const { runner, controller } = await make(t, { request: async (_url, { signal }) => {
    count++; entered.resolve();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason); }, { once: true }));
  } });
  const pending = brokerRequest(runner, '/session/id/actions', 'POST', {}, new AbortController().signal);
  const rejected = assert.rejects(pending); await entered.promise; controller.abort(); await aborted.promise; await rejected;
  await assert.rejects(brokerRequest(runner, '/session/id/actions', 'POST', {}, new AbortController().signal));
  assert.equal(count, 1);
});

test('real broker journals successful creation before a post-response fence refuses it', async t => {
  let live = true, saved = false;
  const { runner } = await make(t, {
    fence: { check() { if (!live) throw new Error('lease expired'); } },
    request: async () => ({ ok: true, status: 200, json: async () => { live = false; return { value: { sessionId: 'abc' } }; } }),
    onCreated: doc => { assert.equal(doc.value.sessionId, 'abc'); saved = true; },
  });
  await assert.rejects(brokerRequest(runner, '/session', 'POST', {}, new AbortController().signal), /lease expired/);
  assert.equal(saved, true);
});

test('fence failure before request refuses real IPC without WDA', async t => {
  let count = 0;
  const { runner } = await make(t, { fence: { check() { throw new Error('dead, zombie, reused or unknown'); } }, request: async () => { count++; return answer; } });
  await assert.rejects(brokerRequest(runner, '/session/id/actions', 'POST', {}, new AbortController().signal), /dead, zombie, reused or unknown/);
  assert.equal(count, 0);
});

test('SIGKILL of actual broker process closes IPC and rejects subsequent requests', async t => {
  const dir = root(t), socket = join(dir, 's'), module = pathToFileURL(join(process.cwd(), 'tools/device/ipad-wda-broker.mjs')).href;
  const script = join(dir, 'broker.mjs');
  writeFileSync(script, `import { startBroker, newInstance } from ${JSON.stringify(module)};\nconst instance=newInstance(), socket=process.argv[2], runner={instance,socket,url:'http://fixture.invalid:8100'};\nawait startBroker({socketPath:socket,instance,signal:new AbortController().signal,fence:{check(){}},getRunner:()=>runner,request:async()=>{ console.log('INFLIGHT'); return new Promise(()=>{}); }});\nconsole.log(JSON.stringify(runner));\n`);
  const child = spawn(process.execPath, [script, socket], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const [bytes] = await once(child.stdout, 'data'); const runner = JSON.parse(bytes.toString());
  const pending = brokerRequest(runner, '/session/id/actions', 'POST', {}, new AbortController().signal);
  const rejected = assert.rejects(pending);
  const [inflight] = await once(child.stdout, 'data'); assert.match(inflight.toString(), /INFLIGHT/);
  child.kill('SIGKILL'); await once(child, 'exit'); await rejected;
  await assert.rejects(brokerRequest(runner, '/session/id/actions', 'POST', {}, new AbortController().signal));
});
