import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { hermetic } from './test-fixtures.mjs';
import { main, resolveHubSha, sshRequest } from './workflow-handoff-cli.mjs';
hermetic();
const sha = 'a'.repeat(40), hubSha = 'b'.repeat(40), build = 'c'.repeat(40);
const resolveHub = async () => hubSha;
function storeFixture() { const objects = new Map(); return { objects, store: { async create(k, v) { if (objects.has(k)) throw Error('exists'); objects.set(k, Buffer.from(v)); }, async read(k) { if (!objects.has(k)) throw Error('missing'); return objects.get(k); } } }; }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-adapter-')); t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, 'output'); await writeFile(output, '');
  return { root, env: { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'owner/app', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: sha, HUB_REF: 'v1.2.3', HUB_NEEDS: '{}', RUNNER_OS: 'Linux', RUNNER_TEMP: root, GITHUB_OUTPUT: output, GH_TOKEN: 'fake' }, ...storeFixture() };
}
function job(f, name, extra = {}) { return { ...f.env, GITHUB_JOB: name, HUB_EXPECTED_JOB: name, HUB_COMMAND: name, ...extra }; }
async function receipt(f, lane, name, data = {}) { const dir = join(f.root, 'hub-out', lane); await mkdir(dir, { recursive: true }); await writeFile(join(dir, name), JSON.stringify(data)); }
async function output(f) { const lines = (await readFile(f.env.GITHUB_OUTPUT, 'utf8')).trim().split('\n'); return JSON.parse(lines.at(-1).slice('handoff='.length)); }
const need = (ticket, extra = {}) => ({ result: 'success', outputs: { handoff: JSON.stringify(ticket), ...extra } });
test('gate to plan and plan to android, with prior attempt provenance', async t => {
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  await receipt(f, 'gate', 'hub-receipt-gate.json', { lane: 'gate' });
  await main('publish', job(f, 'gate'), deps); const gate = await output(f);
  await main('consume', job(f, 'plan', { HUB_NEEDS: JSON.stringify({ gate: need(gate) }), GITHUB_RUN_ATTEMPT: '2' }), deps);
  assert.equal(JSON.parse(await readFile(join(f.root, 'hub-out/receipts/gate-out/hub-receipt-gate.json'))).lane, 'gate');
  await receipt(f, 'plan', 'hub-receipt-plan.json', { lane: 'plan', sha: build, version: '1.0.0' });
  await main('publish', job(f, 'plan', { HUB_PUBLISHED_BUILD_SHA: build, HUB_PUBLISHED_VERSION: '1.0.0' }), deps); const plan = await output(f);
  const android = job(f, 'android', { HUB_NEEDS: JSON.stringify({ plan: need(plan, { build_sha: build, version: '1.0.0' }) }), HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0', GITHUB_RUN_ATTEMPT: '2' });
  await main('consume', android, deps); await main('consume', { ...android, HUB_COMMAND: 'release' }, deps);
  assert.equal(JSON.parse(await readFile(join(f.root, 'hub-out/receipts/plan/hub-receipt-plan.json'))).sha, build);
  await assert.rejects(main('consume', { ...android, HUB_VERSION: '2.0.0' }, deps), /plan version mismatch/);
  await assert.rejects(main('consume', { ...android, GITHUB_RUN_ID: '124' }, deps), /identity differs/);
});
test('no early android publishing; final handoff and absent failure evidence', async t => {
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  await receipt(f, 'android', 'hub-receipt-android.json', { lane: 'android' });
  const env = job(f, 'android', { HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0' });
  await main('publish', env, deps); assert.equal(f.objects.size, 0);
  await main('publish', { ...env, HUB_COMMAND: 'handoff-publish' }, deps); assert.equal((await output(f)).identity.handoff, 'android-out');
  await assert.rejects(main('consume', job(f, 'announce', { HUB_NEEDS: JSON.stringify({ gate: { result: 'failure', outputs: {} } }) }), deps), /missing producer handoff/);
});
test('tag lookup is authenticated and fails closed', async () => {
  let call; const fake = async (...args) => { call = args; return { status: 200, json: async () => ({ sha: hubSha }) }; };
  assert.equal(await resolveHubSha('v1.2.3', 'secret', fake), hubSha);
  assert.equal(call[0], 'https://api.github.com/repos/delorenj/mobile-deploy-hub/commits/v1.2.3');
  assert.equal(call[1].headers.authorization, 'Bearer secret');
  await assert.rejects(resolveHubSha('main', 'secret', fake));
  await assert.rejects(resolveHubSha('v1.2.3', 'secret', async () => ({ status: 404 })));
});
test('SSH sends payload on stdin and verifies host, never argv', async () => {
  let args, body = '';
  const spawnImpl = (command, argv) => { args = [command, ...argv]; const p = new EventEmitter(); p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough(); p.kill = () => {}; p.stdin.on('data', c => body += c); p.stdin.on('end', () => { p.stdout.end('{"ok":true}'); p.emit('close', 0); }); return p; };
  assert.deepEqual(await sshRequest({ op: 'create', key: 'private-key', bytes: 'c2VjcmV0' }, { spawnImpl, sources: {} }), { ok: true });
  assert.match(args.join(' '), /StrictHostKeyChecking=yes/); assert.match(args.join(' '), /big-chungus/);
  assert.doesNotMatch(args.join(' '), /private-key|c2VjcmV0/); assert.equal(JSON.parse(body).key, 'private-key');
  body = '';
  await sshRequest({ op: 'read', key: 'private-key' }, { spawnImpl });
  assert.ok(JSON.parse(body).sources['tools/ci/lib/private-handoff.mjs']);
});
