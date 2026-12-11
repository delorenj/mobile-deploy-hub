// The runner supervisor is the only process that talks HTTP to WDA. Clients
// speak one bounded request over a private Unix socket tied to this instance.
import { createServer, createConnection } from 'node:net';
import { chmodSync } from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { guarded } from './ipad-safety.mjs';

const MAX = 24 * 1024 * 1024;
const validInstance = x => typeof x?.key === 'string' && /^[0-9a-f]{64}$/.test(x.key) && typeof x.monotonic === 'string' && /^\d+$/.test(x.monotonic);
export const newInstance = () => ({ key: randomBytes(32).toString('hex'), monotonic: process.hrtime.bigint().toString() });
const proof = (instance, challenge, request) => createHmac('sha256', Buffer.from(instance.key, 'hex')).update(`${instance.monotonic}\n${challenge}\n${JSON.stringify(request)}`).digest('hex');
const validProof = (a, b) => typeof a === 'string' && /^[0-9a-f]{64}$/.test(a) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

// Read exactly one newline-delimited message, with explicit memory/deadline bounds.
function readMessage(socket) {
  return new Promise((resolve, reject) => {
    let data = '';
    const timer = setTimeout(() => error(new Error('broker message deadline exceeded')), 30_000);
    const error = e => { cleanup(); reject(e); };
    const end = () => error(new Error('broker connection ended'));
    const receive = chunk => {
      data += chunk;
      if (data.length > MAX) return error(new Error('broker message too large'));
      const i = data.indexOf('\n');
      if (i < 0) return;
      cleanup();
      try { resolve(JSON.parse(data.slice(0, i))); } catch (e) { reject(e); }
    };
    const cleanup = () => { clearTimeout(timer); socket.off('data', receive); socket.off('error', error); socket.off('end', end); socket.off('close', end); };
    socket.setEncoding('utf8'); socket.on('data', receive); socket.once('error', error); socket.once('end', end); socket.once('close', end);
  });
}

export async function startBroker({ socketPath, instance, signal, fence, getRunner, request = fetch, onCreated = () => {}, beforeDispatch = async () => {}, validateRequest = () => {} }) {
  if (!validInstance(instance)) throw new Error('invalid supervisor instance');
  if (Buffer.byteLength(socketPath) > 103) throw new Error('private runner socket path exceeds macOS limit; choose a shorter state directory');
  signal.throwIfAborted();
  const stop = new AbortController();
  const sockets = new Set();
  const shutdown = () => {
    if (!stop.signal.aborted) stop.abort(new Error('supervisor stopped'));
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  const server = createServer(socket => {
    // Keep transport errors contained even between framed-message listeners.
    socket.on('error', () => {});
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    const disconnected = new AbortController();
    socket.once('close', () => disconnected.abort(new Error('broker client disconnected')));
    (async () => {
      const hello = await readMessage(socket);
      if (typeof hello.challenge !== 'string' || !/^[0-9a-f]{64}$/.test(hello.challenge)) throw new Error('invalid broker challenge');
      const challenge = randomBytes(32).toString('hex');
      socket.write(`${JSON.stringify({ challenge, proof: proof(instance, hello.challenge, null) })}\n`);
      const first = await readMessage(socket);
      const runner = getRunner();
      if (!runner || !validInstance(runner.instance) || !validProof(first.proof, proof(instance, challenge, first.request))) throw new Error('supervisor instance mismatch');
      const msg = first.request;
      if (!['GET', 'POST', 'DELETE'].includes(msg.method) || typeof msg.path !== 'string' || !/^\/(?:session(?:\/[A-Za-z0-9-]+(?:\/(?:wda\/(?:apps\/state|activeAppInfo)|screenshot|actions))?)?)$/.test(msg.path)) throw new Error('invalid WDA request');
      if (msg.method !== 'POST' && msg.body !== undefined) throw new Error('invalid WDA body');
      fence.check();
      await beforeDispatch();
      const combined = AbortSignal.any([signal, stop.signal, disconnected.signal, AbortSignal.timeout(30_000)]);
      combined.throwIfAborted();
      let output, created = false;
      try {
        await guarded(fence, async monitor => {
          const callSignal = AbortSignal.any([combined, monitor]);
          callSignal.throwIfAborted();
          fence.check();
          validateRequest(msg, runner);
          // The request starts in this supervisor, with no asynchronous gap after
          // the last fence. Process death closes both IPC and HTTP sockets.
          const response = await request(`${runner.url.replace(/\/$/, '')}${msg.path}`, {
            method: msg.method, headers: { 'Content-Type': 'application/json' },
            ...(msg.body === undefined ? {} : { body: JSON.stringify(msg.body) }), signal: callSignal, redirect: 'error',
          });
          const doc = await response.json();
          if (msg.path === '/session' && msg.method === 'POST' && response.ok && doc && Object.hasOwn(doc, 'value') && (doc.status === undefined || doc.status === 0) && !doc.value?.error) { onCreated(doc, runner); created = true; }
          output = { ok: response.ok, status: response.status, doc };
          try { callSignal.throwIfAborted(); fence.check(); }
          catch (error) { if (!created) throw error; output = { ...output, error: error.message }; }
        });
      } catch (error) {
        if (!created || !output) throw error;
        output = { ...output, error: error.message };
        // The successful creation receipt survives a post-response refusal.
      }
      if (!socket.destroyed) socket.end(`${JSON.stringify(output)}\n`);
    })().catch(error => { if (!socket.destroyed && !socket.writableEnded) socket.end(`${JSON.stringify({ error: error.message })}\n`); });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => { server.off('error', reject); resolve(); }); });
  try { chmodSync(socketPath, 0o600); }
  catch (error) { server.close(); throw error; }
  signal.addEventListener('abort', shutdown, { once: true });
  if (signal.aborted) shutdown();
  return { close() { signal.removeEventListener('abort', shutdown); shutdown(); } };
}

export async function brokerRequest(runner, path, method, body, signal) {
  signal.throwIfAborted();
  if (!validInstance(runner.instance) || typeof runner.socket !== 'string') throw new Error('invalid supervisor broker identity');
  const socket = createConnection(runner.socket);
  socket.on('error', () => {});
  const abort = () => socket.destroy(signal.reason instanceof Error ? signal.reason : new Error('broker request aborted'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    const challenge = randomBytes(32).toString('hex');
    const greeting = readMessage(socket);
    socket.write(`${JSON.stringify({ challenge })}\n`);
    if (signal.aborted) abort();
    const hello = await greeting;
    if (!validProof(hello.proof, proof(runner.instance, challenge, null)) || typeof hello.challenge !== 'string' || !/^[0-9a-f]{64}$/.test(hello.challenge)) throw new Error('supervisor instance mismatch');
    signal.throwIfAborted();
    const request = { path, method, ...(body === undefined ? {} : { body }) };
    const reply = readMessage(socket);
    socket.write(`${JSON.stringify({ request, proof: proof(runner.instance, hello.challenge, request) })}\n`);
    const result = await reply;
    if (result.error) throw new Error(result.error);
    return { ok: result.ok, status: result.status, json: async () => result.doc };
  } finally { signal.removeEventListener('abort', abort); socket.destroy(); }
}
