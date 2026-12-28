// Trusted Actions adapter: provenance comes from job outputs, never the store.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, mkdir, rename, lstat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { isEntry } from './lib/entry.mjs';
import { loadManifest } from './lib/manifest.mjs';
import { createPrivateHandoffStore, handoffIdentity } from './lib/private-handoff.mjs';
import { writerCredentials } from './lib/s3.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { setOutputs } from './lib/receipt.mjs';
import { publishReceipts, consumeReceipts } from './workflow-handoff.mjs';
import { publishExternal } from './external-handoff-producer.mjs';
import { markerChunks } from './external-handoff.mjs';
const fail = message => { throw Error(`workflow handoff adapter: ${message}`); };
const specs = Object.freeze({
  gate: { handoff: 'gate-out', lane: 'gate', source: 'gate', required: 'hub-receipt-gate.json' },
  plan: { handoff: 'plan-out', lane: 'plan', source: 'plan', required: 'hub-receipt-plan.json' },
  'ios-export': { handoff: 'ios-receipt', lane: 'ios-export', source: 'ios', required: 'hub-receipt-ios-export.json' },
  android: { handoff: 'android-out', lane: 'android', source: 'android', required: 'hub-receipt-android.json' },
  ios: { handoff: 'ios-out', lane: 'ios', source: 'ios', required: 'hub-receipt-ios.json', only: ['hub-receipt-ios.json', 'testflight-upload.json'] },
  'deliver-android': { handoff: 'deliver-android-out', lane: 'deliver-android', source: 'deliver', required: 'hub-receipt-deliver-android.json' },
  'deliver-ios': { handoff: 'deliver-ios-out', lane: 'deliver-ios', source: 'deliver', required: 'hub-receipt-deliver-ios.json' },
});
export async function resolveHubSha(ref, token, fetchImpl = fetch) {
  if (!/^v\d+\.\d+\.\d+$/.test(ref || '') || !token) fail('released action ref and GitHub token required');
  const response = await fetchImpl(`https://api.github.com/repos/delorenj/mobile-deploy-hub/commits/${ref}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'mobile-deploy-hub-handoff' }, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (response.status !== 200) fail('hub tag resolution failed');
  const data = await response.json();
  if (!/^[0-9a-f]{40}$/.test(data?.sha || '')) fail('hub tag commit invalid');
  return data.sha;
}
function needsOf(env) {
  let needs; try { needs = JSON.parse(env.HUB_NEEDS || '{}'); } catch { fail('invalid needs JSON'); }
  if (!needs || typeof needs !== 'object' || Array.isArray(needs)) fail('invalid needs');
  return needs;
}
function jobFor(env) {
  const command = env.HUB_COMMAND;
  const job = command === 'deliver' ? `deliver-${env.HUB_SCOPE}` : command === 'handoff-publish' ? 'android' : ['release', 'play'].includes(command) ? 'android' : command;
  if (env.HUB_EXPECTED_JOB !== job || env.GITHUB_JOB !== job) fail('command/job mismatch');
  return job;
}
function identityFor(spec, env, needs, hubSha, policySha, publish) {
  let build = env.HUB_BUILD_SHA, version = env.HUB_VERSION;
  if (spec.lane === 'gate') { build = env.GITHUB_SHA; version = 'preplan'; }
  else if (spec.lane === 'plan' && ((publish && env.HUB_STEP_OUTCOME === 'failure' && !env.HUB_PUBLISHED_BUILD_SHA && !env.HUB_PUBLISHED_VERSION) || (!publish && needs.plan?.result === 'failure' && !needs.plan?.outputs?.build_sha && !needs.plan?.outputs?.version))) { build = env.GITHUB_SHA; version = 'preplan-failure'; }
  else if (publish && spec.lane === 'plan') { build = env.HUB_PUBLISHED_BUILD_SHA; version = env.HUB_PUBLISHED_VERSION; }
  else {
    const plan = needs.plan?.outputs;
    if (plan?.build_sha && build && plan.build_sha !== build) fail('plan build mismatch');
    if (plan?.version && version && plan.version !== version) fail('plan version mismatch');
    build = plan?.build_sha || build; version = plan?.version || version;
  }
  return handoffIdentity({ repo: env.GITHUB_REPOSITORY, run: env.GITHUB_RUN_ID, attempt: Number(env.GITHUB_RUN_ATTEMPT), handoff: spec.handoff, dispatch_sha: env.GITHUB_SHA, build_sha: build, hub_ref: env.HUB_REF, hub_sha: hubSha, policy_sha256: policySha, lane: spec.lane, version });
}
function consumption(command, job, needs) {
  if (command === 'plan' || command === 'preflight-ios') return ['gate'];
  if (command === 'android' || command === 'release' || command === 'ios-export') return ['plan'];
  if (command === 'ios') return ['plan', ...(needs['ios-export']?.result === 'success' ? ['ios-export'] : [])];
  if (job === 'deliver-android') return ['gate', 'plan', 'android'];
  if (job === 'deliver-ios') return ['gate', 'plan', ...(needs['ios-export']?.result === 'success' ? ['ios-export'] : []), 'ios'];
  if (job === 'announce') return Object.keys(specs).filter(key => needs[key]?.result === 'success' || needs[key]?.result === 'failure');
  return [];
}
function ticketOf(needs, job) {
  if (!['success', 'failure'].includes(needs[job]?.result)) fail(`missing producer status: ${job}`);
  try { return JSON.parse(needs[job]?.outputs?.handoff); } catch { fail(`missing producer handoff: ${job}`); }
}

function androidReceiptNames(repo) {
  return new Set(['android', 'android-play', 'android-release', ...Object.keys(loadPolicy().policy.apps[repo]?.android?.editions ?? {}).map(name => `android-edition-${name}`)].map(lane => `hub-receipt-${lane}.json`));
}
async function typedFiles(key, files, identity, env, { publish = false } = {}) {
  const map = new Map(files.map(file => [file.name, file.data]));
  const parse = name => { try { const x = JSON.parse(map.get(name)); if (!x || typeof x !== 'object' || Array.isArray(x)) throw Error(); return x; } catch { fail(`invalid receipt JSON: ${name}`); } };
  const allowed = new Set([specs[key].required]);
  if (key === 'android') for (const name of androidReceiptNames(identity.repo)) allowed.add(name);
  if (key === 'ios') allowed.add('testflight-upload.json');
  const main = parse(specs[key].required);
  if (key === 'ios-export') {
    const artifacts = main.artifacts ?? [];
    if (!Array.isArray(artifacts)) fail('invalid export artifacts');
    let declared = null;
    if (publish || env.HUB_COMMAND === 'ios') {
      const manifest = await loadManifest(env.GITHUB_WORKSPACE || process.cwd(), env.HUB_MANIFEST || 'mobile-deploy.json');
      declared = [manifest.ios?.receipt, ...(env.HUB_TESTFLIGHT === 'true' ? [manifest.ios?.store?.receipt] : [])].filter(Boolean);
    }
    for (const item of artifacts) {
      if (typeof item?.name !== 'string' || !item.name.endsWith('.json')) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(item.name) || item.name.startsWith('hub-receipt-') || !/^[0-9a-f]{64}$/.test(item.sha256 || '') || (declared && !declared.includes(item.name)) || allowed.has(item.name)) fail('invalid export receipt declaration');
      const bytes = map.get(item.name);
      if (!bytes || createHash('sha256').update(bytes).digest('hex') !== item.sha256) fail('export receipt digest mismatch');
      allowed.add(item.name);
    }
    if (main.outcome === 'success' && declared && declared.some(name => !allowed.has(name))) fail('declared export receipt missing');
  }
  for (const [name] of map) {
    if (!allowed.has(name)) fail(`unexpected ${key} file: ${name}`);
    const data = parse(name);
    if (name.startsWith('hub-receipt-')) {
      const lane = name.slice('hub-receipt-'.length, -5);
      if (data.lane !== lane || data.repo !== identity.repo || String(data.run_id) !== identity.run || Number(data.run_attempt) !== identity.attempt || data.dispatch_sha !== identity.dispatch_sha || data.hub_ref !== identity.hub_ref || data.policy !== identity.policy_sha256) fail(`receipt provenance mismatch: ${name}`);
      if (identity.version === 'preplan-failure') {
        if (data.outcome !== 'failure' || data.sha !== identity.dispatch_sha) fail('invalid preplan failure receipt');
      } else if (data.sha !== identity.build_sha || (key !== 'gate' && data.version !== identity.version)) fail(`receipt build mismatch: ${name}`);
    }
  }
}
// Fixed remote program: only storage operations, never hooks or Actions claims.
const remoteProgram = `const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),url=require('node:url');(async()=>{let chunks=[],n=0;for await(const c of process.stdin){n+=c.length;if(n>27000000)throw Error('request too large');chunks.push(c)}const r=JSON.parse(Buffer.concat(chunks));const root=await fs.mkdtemp(path.join(os.tmpdir(),'hub-handoff-rpc-'));try{for(const [name,data] of Object.entries(r.sources)){if(!/^tools\\/ci\\/(?:lib\\/[a-zA-Z0-9._-]+\\.mjs|policy\\.json)$/.test(name))throw Error('bad source');const p=path.join(root,name);await fs.mkdir(path.dirname(p),{recursive:true});await fs.writeFile(p,Buffer.from(data,'base64'),{flag:'wx',mode:0o600})}const p=await import(url.pathToFileURL(path.join(root,'tools/ci/lib/private-handoff.mjs'))),s=await import(url.pathToFileURL(path.join(root,'tools/ci/lib/s3.mjs')));const store=p.createPrivateHandoffStore({credentials:await s.writerCredentials()});if(r.op==='create'){await store.create(r.key,Buffer.from(r.bytes,'base64'));process.stdout.write(JSON.stringify({ok:true}))}else if(r.op==='read'){const b=await store.read(r.key);if(b.length>17000000)throw Error('object too large');process.stdout.write(JSON.stringify({bytes:b.toString('base64')}))}else throw Error('bad operation')}finally{await fs.rm(root,{recursive:true,force:true})}})().catch(()=>{process.stderr.write('remote handoff storage failed; write outcome may be unknown\\n');process.exitCode=1})`;
async function remoteSources() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const pending = ['tools/ci/lib/private-handoff.mjs', 'tools/ci/lib/s3.mjs'], sources = {};
  while (pending.length) {
    const name = pending.pop(); if (sources[name]) continue;
    if (!/^tools\/ci\/lib\/[A-Za-z0-9._-]+\.mjs$/.test(name)) fail('unsupported SSH module dependency');
    const bytes = await readFile(join(root, name)); sources[name] = bytes.toString('base64');
    for (const match of bytes.toString('utf8').matchAll(/(?:from\s*|import\s*\()\s*['"](\.[^'"]+)['"]/g)) pending.push(relative(root, resolve(root, dirname(name), match[1])));
  }
  sources['tools/ci/policy.json'] = (await readFile(join(root, 'tools/ci/policy.json'))).toString('base64');
  return sources;
}
export async function sshRequest(request, { spawnImpl = spawn, sources = null } = {}) {
  const payload = Buffer.from(JSON.stringify({ ...request, sources: sources || await remoteSources() }));
  if (payload.length > 27000000) fail('SSH request too large');
  return new Promise((resolvePromise, reject) => {
    const child = spawnImpl('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', 'big-chungus', 'node', '-e', `'${remoteProgram.replaceAll("'", "'\\''")}'`], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = []; let size = 0, settled = false;
    const done = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolvePromise(value); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(Error('SSH handoff timeout; write outcome may be unknown')); }, 31 * 60_000);
    child.on('error', () => done(Error('SSH handoff could not start')));
    child.stdout.on('data', chunk => { size += chunk.length; if (size > 24000000) { child.kill('SIGKILL'); done(Error('SSH handoff response too large')); } else chunks.push(chunk); });
    child.stderr.resume(); child.stdin.on('error', () => {});
    child.on('close', code => { if (code !== 0) return done(Error('SSH handoff failed; write outcome may be unknown')); try { done(null, JSON.parse(Buffer.concat(chunks))); } catch { done(Error('invalid SSH handoff response')); } });
    child.stdin.end(payload);
  });
}
export function sshStore(options = {}) {
  return { async create(key, bytes) { const result = await sshRequest({ op: 'create', key, bytes: bytes.toString('base64') }, options); if (result?.ok !== true) fail('SSH create not confirmed'); },
    async read(key) { const result = await sshRequest({ op: 'read', key }, options); if (typeof result?.bytes !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.bytes)) fail('invalid SSH bytes'); return Buffer.from(result.bytes, 'base64'); } };
}
async function restore({ ticket, expected, directory, store, required, validate }) {
  await mkdir(dirname(directory), { recursive: true });
  const tmp = await mkdtemp(join(dirname(directory), '.handoff-verify-')), fresh = join(tmp, 'bundle');
  try {
    const names = await consumeReceipts({ ticket, expected, directory: fresh, store, required, validate });
    let exists = true;
    try { const stat = await lstat(directory); if (!stat.isDirectory() || stat.isSymbolicLink()) fail('existing receipt directory unsafe'); } catch (error) { if (error.code === 'ENOENT') exists = false; else throw error; }
    if (!exists) { await rename(fresh, directory); return; }
    const existing = await readdir(directory);
    if (existing.length !== names.length || names.some(name => !existing.includes(name))) fail('existing receipt directory differs');
    for (const name of names) { const stat = await lstat(join(directory, name)); if (!stat.isFile() || stat.isSymbolicLink() || !(await readFile(join(directory, name))).equals(await readFile(join(fresh, name)))) fail('existing receipt differs'); }
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
export async function main(mode, env = process.env, deps = {}) {
  if (!['consume', 'publish'].includes(mode)) fail('expected consume or publish');
  const command = env.HUB_COMMAND;
  if (!['gate', 'preflight-ios', 'plan', 'android', 'release', 'play', 'ios-export', 'ios', 'deliver', 'announce', 'play-listing', 'play-readback', 'handoff-publish'].includes(command)) return;
  const job = jobFor(env), needs = needsOf(env);
  const producing = mode === 'publish' && (command === 'handoff-publish' ? 'android' : ['gate', 'plan', 'ios-export', 'ios', 'deliver', 'announce', 'play-listing', 'play-readback'].includes(command) ? job : null);
  const consuming = mode === 'consume' ? consumption(command, job, needs) : [];
  if (!producing && !consuming.length && !(mode === 'consume' && job === 'announce')) return;
  if (env.GITHUB_ACTIONS !== 'true' || !env.RUNNER_TEMP || (!env.GITHUB_OUTPUT && producing)) fail('Actions context required');
  const out = join(env.RUNNER_TEMP, 'hub-out');
  const receiptRoot = job === 'announce' ? await mkdtemp(join(env.RUNNER_TEMP, 'handoff-announce-')) : join(out, 'receipts');
  let hubSha, store;
  try {
    hubSha = await (deps.resolveHubSha || resolveHubSha)(env.HUB_REF, env.GH_TOKEN, deps.fetchImpl);
    store = deps.store || (env.RUNNER_OS === 'macOS' ? sshStore() : env.RUNNER_OS === 'Linux' ? createPrivateHandoffStore({ credentials: await writerCredentials() }) : fail('unsupported runner OS'));
  } catch (error) {
    if (job !== 'announce' || mode === 'publish') throw error;
    console.warn('HUB_HANDOFF_UNAVAILABLE transport or hub attestation');
    await setOutputs({ handoff_missing: JSON.stringify(consuming), handoff_dir: receiptRoot }, env);
    return;
  }
  const policySha = loadPolicy().sha256;
  if (producing) {
    if (['announce', 'play-listing', 'play-readback'].includes(producing)) {
      let build = env.GITHUB_SHA, version = 'nonbuild';
      if (producing === 'announce') {
        const plan = needs.plan;
        if (plan?.result === 'success') {
          build = plan.outputs?.build_sha;
          version = plan.outputs?.version;
          if (!build || !version || build !== env.HUB_BUILD_SHA || version !== env.HUB_VERSION) fail('trusted plan output required');
        } else if (['failure', 'skipped', 'cancelled'].includes(plan?.result)) version = 'preplan-failure';
        else fail('plan status required');
      }
      const identity = handoffIdentity({ repo: env.GITHUB_REPOSITORY, run: env.GITHUB_RUN_ID, attempt: Number(env.GITHUB_RUN_ATTEMPT),
        handoff: producing === 'announce' ? 'completion-out' : producing, dispatch_sha: env.GITHUB_SHA, build_sha: build,
        hub_ref: env.HUB_REF, hub_sha: hubSha, policy_sha256: policySha, lane: producing, version });
      const { ticket, markers } = await publishExternal({ identity, directory: join(out, producing === 'announce' ? 'completion' : producing), scratch: env.RUNNER_TEMP, store });
      await setOutputs({ ...Object.fromEntries(markers.map((value, i) => [`evidence_${String(i + 1).padStart(2, '0')}`, value])), handoff: JSON.stringify(ticket) }, env);
      return;
    }
    const spec = specs[producing]; if (!spec) fail('unsupported producer');
    const identity = identityFor(spec, env, needs, hubSha, policySha, true), dir = join(out, spec.source);
    let entries; try { entries = await readdir(dir); } catch { fail(`missing ${producing} receipt directory`); }
    let names;
    if (producing === 'android') {
      // App receipts share this directory but are not part of the hub handoff.
      const allowed = androidReceiptNames(identity.repo);
      const unknown = entries.find(name => name.startsWith('hub-receipt-') && !allowed.has(name));
      if (unknown) fail(`unexpected android file: ${unknown}`);
      names = entries.filter(name => allowed.has(name));
    } else names = entries.filter(name => name.endsWith('.json') && (!spec.only || spec.only.includes(name)));
    if (!names.includes(spec.required)) fail(`missing ${producing} receipt`);
    const ticket = await publishReceipts({ identity, files: names.map(name => join(dir, name)), store, validate: (files, id) => typedFiles(producing, files, id, env, { publish: true }) });
    if (producing === 'plan' || producing === 'android') await setOutputs(Object.fromEntries(markerChunks(ticket).map((value, i) => [`evidence_${String(i + 1).padStart(2, '0')}`, value])), env);
    await setOutputs({ handoff: JSON.stringify(ticket) }, env);
  } else {
    const missing = [];
    for (const key of consuming) {
      try {
        if (job !== 'announce' && !job.startsWith('deliver-') && needs[key]?.result !== 'success') fail(`producer not successful: ${key}`);
        const spec = specs[key], identity = identityFor(spec, env, needs, hubSha, policySha, false);
        const { attempt, ...fields } = identity;
        const directory = job === 'ios' && key === 'ios-export' ? join(out, 'ios') : join(receiptRoot, key === 'plan' && job === 'android' ? 'plan' : spec.handoff);
        await restore({ ticket: ticketOf(needs, key), expected: { ...fields, currentAttempt: attempt }, directory, store, required: [spec.required], validate: (files, id) => typedFiles(key, files, id, env) });
      } catch (error) {
        if (job !== 'announce') throw error;
        missing.push(key);
        console.warn(`HUB_HANDOFF_UNAVAILABLE ${key}: ${error.message}`);
      }
    }
    if (job === 'announce') await setOutputs({ handoff_missing: JSON.stringify(missing), handoff_dir: receiptRoot }, env);
  }
}
if (isEntry(import.meta.url)) main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
