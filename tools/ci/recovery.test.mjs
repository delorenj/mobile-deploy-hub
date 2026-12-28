import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appleAssignment, appleTransport, bindRecovery, recoverTestflight } from './recovery.mjs';
import { testflightMain } from '../testflight.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { callerHash, templateFile } from './lib/caller.mjs';
import { testflightStep } from './commands/ios.mjs';
import { buildReceipt } from './lib/receipt.mjs';
import { deflateSync } from 'node:zlib';
import { hermetic, zipOf } from './test-fixtures.mjs';

hermetic();
const hash = data => createHash('sha256').update(data).digest('hex');
const blob = data => createHash('sha1').update(`blob ${Buffer.byteLength(data)}\0`).update(data).digest('hex');
const repo = 'delorenj/tower-of-lost-things';
const hub = 'delorenj/mobile-deploy-hub';
const historical = 'c'.repeat(40), executing = 'd'.repeat(40);
const policyBytes = readFileSync(fileURLToPath(new URL('./policy.json', import.meta.url)));
const { policy } = loadPolicy();
const bundle = policy.apps[repo].ios.bundle;
const caller = readFileSync(templateFile, 'utf8');
const artifactHash = 'e'.repeat(64);
const goodClaim = { schema: 1, bundle, version: '1.2.3', build: '55', artifact_sha256: artifactHash, groups: ['Owner Testing'] };
const goodAdapter = `import {readFileSync} from 'node:fs';
const x=JSON.parse(readFileSync(process.env.HUB_OUT+'/ios/store-export.json','utf8'));
if(x.version!=='1.2.3'||process.env.GH_TOKEN||process.env.HOME)throw Error('layout/env');
console.log(JSON.stringify(${JSON.stringify(goodClaim)}));\n`;
const manifest = JSON.stringify({ schema: 2, project: { slug: 'tower-of-lost-things', name: 'Tower' }, version: { read: 'false', bump: 'false' }, ios: { bundle, export: 'false', archive: 'device.tgz', receipt: 'device.json', device: 'false', device_artifact: 'device.xcarchive', store: { archive: 'store.tgz', receipt: 'store-export.json', upload: 'node tools/store.mjs upload', assign: 'node tools/store.mjs assign' } } });

function fixture({ modern = true, adapter = goodAdapter, extra = {}, originalDeps = {}, appManifest = manifest, deployVersion = '1.2.3' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hub-recovery-test-'));
  const appDir = join(root, 'app'), hubRoot = join(root, 'hub');
  mkdirSync(appDir); mkdirSync(join(hubRoot, 'tools/ci'), { recursive: true });
  const put = (path, body) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };
  // A fake remote release tree, not a release created on GitHub.
  put(join(hubRoot, 'tools/ci/policy.json'), policyBytes);
  put(join(hubRoot, 'tools/ci/recovery.mjs'), 'fixture release recovery');
  put(join(hubRoot, 'tools/testflight.mjs'), 'fixture release front door');
  const tree = ['tools/ci/policy.json', 'tools/ci/recovery.mjs', 'tools/testflight.mjs'].map(path => ({ path, type: 'blob', mode: '100644', sha: blob(readFileSync(join(hubRoot, path))) }));
  const git = args => execFileSync('git', ['--no-replace-objects', '-C', appDir, ...args], { encoding: args[0] === 'cat-file' ? null : 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']); git(['config', 'user.name', 'Recovery Fixture']); git(['config', 'user.email', 'fixture@example.invalid']); git(['config', 'core.hooksPath', join(root, 'no-hooks')]);
  put(join(appDir, policy.callers.workflow), caller); put(join(appDir, policy.callers.manifest), appManifest);
  put(join(appDir, 'tools/store.mjs'), "throw Error('original hooks must never execute');\n");
  put(join(appDir, 'tools/recovery.mjs'), "throw Error('unrepaired adapter');\n");
  for (const [path, body] of Object.entries(originalDeps)) put(join(appDir, path), body);
  git(['add', '--', '.']); git(['commit', '-qm', 'original dispatch fixture']);
  const dispatchSha = git(['rev-parse', 'HEAD']).trim();
  put(join(appDir, 'version.json'), JSON.stringify({ version: deployVersion, build: '55' }));
  git(['add', '--', 'version.json']); git(['commit', '-qm', 'post-bump original build fixture']);
  const originalSha = git(['rev-parse', 'HEAD']).trim();
  put(join(appDir, 'tools/recovery.mjs'), adapter);
  for (const [path, body] of Object.entries(extra)) put(join(appDir, path), body);
  put(join(appDir, 'tools/recovery.test.mjs'), 'throw Error("tests not executable overlay");');
  git(['add', '--', '.']); git(['commit', '-qm', 'reviewed repair and excluded tests']);
  const reviewedSha = git(['rev-parse', 'HEAD']).trim();
  put(join(appDir, 'tools/recovery.mjs'), 'dirty local file must not execute');
  const receiptEnv = { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: dispatchSha, HUB_REF: 'v1.2.48' };
  const config = { dryRun: false, buildSha: originalSha };
  const base = buildReceipt({ lane: 'fixture', config, env: receiptEnv, version: deployVersion });
  const ios = { ...base, lane: 'ios', outcome: 'failure', stage: 'deliver', reason: 'hook ios.store.assign failed (exit 1)', store: { status: 'failed', reason: 'hook ios.store.assign failed (exit 1)', uploaded: 'run', version: '1.2.3', build: '55', groups: ['Owner Testing'] } };
  const upload = { bundle, version: '1.2.3', build: '55', artifact_sha256: artifactHash };
  if (modern) ios.store.receipt_sha256 = hash(JSON.stringify(upload));
  const exported = { ...base, lane: 'ios-export', build: '55', artifacts: [{ name: 'store.tgz', sha256: artifactHash }, { name: 'store-export.json', sha256: hash(JSON.stringify({ version: deployVersion })) }] };
  const entries = {
    'ios-out': { 'hub-receipt-ios.json': ios, ...(modern ? { 'testflight-upload.json': upload } : {}) },
    'gate-out': { 'hub-receipt-gate.json': buildReceipt({ lane: 'gate', config: { dryRun: false }, env: receiptEnv, gate: { caller: callerHash(caller) } }) },
    'plan-out': { 'hub-receipt-plan.json': { ...base, lane: 'plan', build: '55', ios_version: '1.2.3', testflight: { groups: ['Owner Testing'] } } },
    'ios-receipt': { 'hub-receipt-ios-export.json': exported, 'store-export.json': { version: deployVersion } },
  };
  const remotes = new Map();
  const artifacts = {};
  const refresh = (name, custom) => {
    const id = 456 + Object.keys(entries).indexOf(name);
    const archive = join(root, `${name}.zip`);
    const bytes = zipOf(custom ?? Object.entries(entries[name]).map(([name, value]) => ({ name, data: JSON.stringify(value) })));
    writeFileSync(archive, bytes);
    artifacts[name] = { id, archive };
    remotes.set(id, { id, name, workflow_run: { id: 123 }, expired: false, digest: `sha256:${hash(bytes)}` });
  };
  Object.keys(entries).forEach(name => refresh(name));
  const originalRun = { id: 123, repository: { full_name: repo }, status: 'completed', conclusion: 'failure', run_attempt: 1, event: 'workflow_dispatch', path: '.github/workflows/deploy.yml', head_branch: 'main', head_sha: dispatchSha, referenced_workflows: [{ path: `${hub}/.github/workflows/mobile-deploy.yml@refs/tags/v1`, sha: historical }] };
  const calls = [];
  const legacyWorkflow = Buffer.from(['gate-out', 'plan-out', 'ios-out', 'ios-receipt'].map(name => `      - uses: actions/upload-artifact@v4\n        if: always()\n        with:\n          name: ${name}\n`).join(''));
  const responses = new Map([
    [`repos/${hub}/contents/.github/workflows/mobile-deploy.yml?ref=${historical}`, { type: 'file', encoding: 'base64', sha: blob(legacyWorkflow), content: legacyWorkflow.toString('base64') }],
    [`repos/${repo}/actions/runs/123/attempts/1`, originalRun],
    [`repos/${hub}/git/ref/tags/v1.2.48`, { object: { type: 'commit', sha: historical } }],
    [`repos/${hub}/git/ref/tags/v9.0.0`, { object: { type: 'commit', sha: executing } }],
    [`repos/${hub}/git/trees/${executing}?recursive=1`, { truncated: false, tree }],
    ...[historical, executing].map(rev => [`repos/${hub}/contents/tools/ci/policy.json?ref=${rev}`, { type: 'file', encoding: 'base64', sha: blob(policyBytes), content: policyBytes.toString('base64') }]),
  ]);
  const gh = args => {
    calls.push(args);
    assert.equal(args[0], 'api', 'no gh mutations');
    const match = /\/actions\/artifacts\/(\d+)$/.exec(args[1]);
    const answer = match ? remotes.get(Number(match[1])) : responses.get(args[1]);
    assert.ok(answer, `unexpected authenticated read ${args}`);
    return JSON.stringify(answer);
  };
  const request = { repo, runId: '123', attempt: 1, reviewedSha, adapter: 'tools/recovery.mjs', files: ['tools/recovery.mjs'], executorRelease: 'v9.0.0', appDir, artifacts, receiptDir: join(root, 'exports') };
  const env = { PATH: process.env.PATH, HUB_LOCK_DIR: join(root, 'locks') };
  const options = { gh, git, hubRoot, env, log: () => {} };
  return { root, appDir, originalSha, reviewedSha, entries, ios, exported, remotes, request, options, refresh, originalRun, calls, responses, git,
    cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
test('TestFlight binding rejects private and unknown producer workflows before archives', () => {
  for (const [source, message] of [
    ['jobs:\n  plan:\n    name: ${{ steps.hub.outputs.evidence_01 }}\n', /blocked_private_evidence/],
    ['jobs:\n  unrelated:\n    steps: []\n', /blocked_legacy_evidence/],
  ]) {
    const f = fixture();
    try {
      const bytes = Buffer.from(source);
      f.responses.set(`repos/${hub}/contents/.github/workflows/mobile-deploy.yml?ref=${historical}`, { type: 'file', encoding: 'base64', sha: blob(bytes), content: bytes.toString('base64') });
      if (message.source === 'blocked_private_evidence') delete f.request.artifacts;
      assert.throws(() => bindRecovery(f.request, f.options), message);
      assert.equal(f.calls.some(args => args[1].includes('/actions/artifacts/')), false);
    } finally { f.cleanup(); }
  }
});

function appleFake({ present = false, edit = () => {}, onPost = null } = {}) {
  const calls = [];
  let assigned = present;
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === 'POST') {
      assert.equal(path, '/v1/betaGroups/group-1/relationships/builds');
      assert.deepEqual(body, { data: [{ type: 'builds', id: 'build-1' }] });
      assigned = true;
      return onPost?.();
    }
    let response;
    if (path.startsWith('/v1/apps?')) response = { data: [{ id: 'app-1', type: 'apps', attributes: { bundleId: bundle } }] };
    else if (path.startsWith('/v1/builds?')) response = { data: [{ id: 'build-1', type: 'builds', attributes: { version: '55', processingState: 'VALID', expired: false }, relationships: { app: { data: { type: 'apps', id: 'app-1' } }, preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'train-1' } } } }], included: [{ id: 'train-1', type: 'preReleaseVersions', attributes: { version: '1.2.3', platform: 'IOS' } }] };
    else if (path === '/v1/apps/app-1/betaGroups?include=app&limit=200') response = { data: [{ id: 'group-1', type: 'betaGroups', attributes: { name: 'Owner Testing', isInternalGroup: true }, relationships: { app: { data: { type: 'apps', id: 'app-1' } } } }] };
    else if (path === '/v1/betaGroups/group-1/relationships/builds?limit=200') response = { data: assigned ? [{ type: 'builds', id: 'build-1' }] : [] };
    else throw Error(`unexpected provider operation ${path}`);
    edit(response, path, calls);
    return response;
  };
  return { provider: appleAssignment({ request }), request, calls, posts: () => calls.filter(c => c.method === 'POST'), setAssigned: value => { assigned = value; } };
}
const macManifest = JSON.parse(manifest);
delete macManifest.ios.export; delete macManifest.ios.archive; delete macManifest.ios.receipt;
macManifest.ios.store = { build: 'false', artifact: 'Store.ipa', signer_sha1: 'A'.repeat(40), upload: 'node tools/store.mjs upload', assign: 'node tools/store.mjs assign' };
function macFixture(options = {}) {
  const f = fixture({ ...options, appManifest: JSON.stringify(options.appManifest ?? macManifest), adapter: options.adapter ?? `console.log(JSON.stringify(${JSON.stringify(goodClaim)}));` });
  f.ios.store_ipa = { name: 'Store.ipa', sha256: artifactHash, bytes: 12, bundle, version: '1.2.3', build: '55', signer: 'A'.repeat(40), profile: { name: 'Store', team: ['TEAM'], certificate_sha1s: ['A'.repeat(40)], devices: [], provisions_all: false, get_task_allow: false, application_identifier: `TEAM.${bundle}`, expires_at: '2099-01-01T00:00:00Z' } };
  f.refresh('ios-out'); delete f.request.artifacts['ios-receipt'];
  return f;
}

// Exercise the actual command process with real Git, ZIP parser, release byte
// authentication and sandbox. Only gh/op/Apple are fixture transports.
async function executable(f, apple = appleFake(), extraEnv = {}) {
  const installation = join(f.root, 'installed');
  cpSync(fileURLToPath(new URL('../../tools', import.meta.url)), join(installation, 'tools'), { recursive: true });
  const tree = [];
  const walk = dir => { for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) walk(path);
    else if (e.name.endsWith('.mjs') || path.endsWith('/tools/ci/policy.json')) tree.push({ path: path.slice(installation.length + 1), type: 'blob', mode: spawnSync('test', ['-x', path]).status === 0 ? '100755' : '100644', sha: blob(readFileSync(path)) });
  } };
  walk(join(installation, 'tools'));
  f.responses.set(`repos/${hub}/git/trees/${executing}?recursive=1`, { truncated: false, tree });
  const routes = Object.fromEntries(f.responses);
  for (const [id, remote] of f.remotes) routes[`repos/${repo}/actions/artifacts/${id}`] = remote;
  const providerRoutes = [];
  for (const assigned of [false, true]) {
    apple.setAssigned(assigned);
    const phase = {};
    for (const path of [`/v1/apps?filter[bundleId]=${encodeURIComponent(bundle)}&limit=200`, '/v1/builds?filter[app]=app-1&filter[version]=55&include=preReleaseVersion,app&limit=200', '/v1/apps/app-1/betaGroups?include=app&limit=200', '/v1/betaGroups/group-1/relationships/builds?limit=200']) phase[path] = await apple.request('GET', path);
    providerRoutes.push(phase);
  }
  const routesFile = join(f.root, 'routes.json'); writeFileSync(routesFile, JSON.stringify({ routes, providerRoutes }));
  const bin = join(f.root, 'bin'); mkdirSync(bin);
  const gh = join(bin, 'gh');
  writeFileSync(gh, `#!${process.execPath}\nimport{readFileSync}from'node:fs';const a=process.argv.slice(2);if(a[0]!=='api')process.exit(99);const x=JSON.parse(readFileSync(${JSON.stringify(routesFile)})).routes[a[1]];if(!x)process.exit(98);console.log(JSON.stringify(x));`); chmodSync(gh, 0o700);
  const callsFile = join(f.root, 'provider.jsonl');
  const preload = join(f.root, 'private-provider.mjs');
  writeFileSync(preload, `import{generateKeyPairSync}from'node:crypto';import{syncBuiltinESMExports}from'node:module';import cp from'node:child_process';import{appendFileSync,readFileSync}from'node:fs';
const key=generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({type:'pkcs8',format:'pem'});const spawn=cp.spawnSync;cp.spawnSync=(bin,args,...rest)=>bin==='op'?{status:0,stdout:args.at(-1).endsWith('/credential')?key:'fixture'}:spawn(bin,args,...rest);syncBuiltinESMExports();let assigned=false;
const routes=JSON.parse(readFileSync(${JSON.stringify(routesFile)})).providerRoutes;
globalThis.fetch=async(url,options)=>{const u=new URL(url);appendFileSync(${JSON.stringify(callsFile)},JSON.stringify({method:options.method,url,body:options.body})+'\\n');
if(options.method==='POST'){if(u.pathname!=='/v1/betaGroups/group-1/relationships/builds'||options.body!==JSON.stringify({data:[{type:'builds',id:'build-1'}]}))throw Error('forbidden mutation');assigned=true;return{ok:true,status:204};}
if(options.method!=='GET')throw Error('forbidden method');const data=routes[assigned?1:0][u.pathname+u.search];if(!data)throw Error('unhandled private route');return{ok:true,status:200,json:async()=>data};};`);
  const path = join(f.root, 'request.json'); writeFileSync(path, JSON.stringify(f.request));
  const result = spawnSync(process.execPath, ['--import', preload, join(installation, 'tools/testflight.mjs'), 'recover', path], { cwd: f.appDir, encoding: 'utf8', timeout: 30_000, env: { PATH: `${bin}:${process.env.PATH}`, HUB_LOCK_DIR: f.options.env.HUB_LOCK_DIR, TMPDIR: process.env.TMPDIR, ...extraEnv } });
  const calls = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { ...result, calls, posts: calls.filter(c => c.method === 'POST') };
}

const quiet = { log: () => {}, error: () => {} };
const invoke = (f, apple, more = {}) => recoverTestflight(f.request, { ...f.options, provider: apple.provider, ...more });

for (const modern of [true, false]) test(`AC-02/03/05/08 actual offline executor and Apple strategy, ${modern ? 'modern' : 'legacy without state/upload JSON'}`, async () => {
  const f = fixture({ modern }); const apple = appleFake();
  try {
    const originalArchive = readFileSync(f.request.artifacts['ios-out'].archive);
    const result = await invoke(f, apple);
    assert.equal(result.outcome, 'assigned'); assert.equal(apple.posts().length, 1);
    assert.equal(apple.calls.filter(c => c.path.includes('/relationships/builds') && c.method === 'GET').length, 2);
    const receipt = JSON.parse(readFileSync(result.receipt));
    assert.equal(receipt.original_outcome, 'failure'); assert.equal(receipt.binding.upload.strategy, modern ? 'upload-intent-v1' : 'legacy-receipts-v1');
    assert.notEqual(receipt.binding.original_hub.commit, receipt.binding.executing_hub.commit);
    assert.ok(readFileSync(f.request.artifacts['ios-out'].archive).equals(originalArchive));
    assert.deepEqual(receipt.binding.hooks, { upload: 'node tools/store.mjs upload', assign: 'node tools/store.mjs assign', state: null });
    const again = await invoke(f, apple); assert.equal(again.outcome, 'already_assigned'); assert.equal(apple.posts().length, 1);
  } finally { f.cleanup(); }
});

test('AC-02 historical pre-operational policy authenticates independently without inventing new policy evidence', async () => {
  const f = fixture({ modern: false }), apple = appleFake({ present: true });
  try {
    const older = JSON.parse(policyBytes);
    for (const key of ['registry', 'signals', 'capacity', 'api']) delete older[key];
    const bytes = Buffer.from(JSON.stringify(older));
    f.responses.set(`repos/${hub}/contents/tools/ci/policy.json?ref=${historical}`, { type: 'file', encoding: 'base64', sha: blob(bytes), content: bytes.toString('base64') });
    for (const [name, entries] of Object.entries(f.entries)) {
      for (const [path, value] of Object.entries(entries)) if (path.startsWith('hub-receipt-')) value.policy = hash(bytes);
      f.refresh(name);
    }
    const result = await invoke(f, apple);
    assert.equal(result.outcome, 'already_assigned'); assert.equal(apple.posts().length, 0);
    const receipt = JSON.parse(readFileSync(result.receipt));
    assert.equal(receipt.binding.original_hub.policy_sha256, hash(bytes));
    assert.equal(receipt.binding.executing_hub.policy_sha256, hash(policyBytes));
  } finally { f.cleanup(); }
});

test('AC-07 restart with unreadable provider or corrupted canonical history never authorizes another write', async () => {
  const f = fixture(), apple = appleFake({ onPost: () => { throw Error('timeout'); } });
  try {
    const first = await invoke(f, apple, { adapterExecutor: () => {} });
    assert.equal(first.outcome, 'unknown');
    assert.equal((await invoke(f, { provider: { read: () => { throw Error('offline'); }, assign: () => assert.fail('unexpected second write') } }, { adapterExecutor: () => {} })).outcome, 'unknown');
    writeFileSync(first.receipt, '{torn');
    await assert.rejects(invoke(f, apple, { adapterExecutor: () => {} }), /not JSON/);
    assert.equal(apple.posts().length, 1);
  } finally { f.cleanup(); }
});

test('AC-01/02/03/08 R1 all binding failures refuse before adapter/provider', async () => {
  const cases = [
    ['absent digest', f => { delete f.remotes.get(456).digest; }],
    ['absent extra digest', f => { delete f.remotes.get(459).digest; }],
    ['tampered archive', f => writeFileSync(f.request.artifacts['ios-out'].archive, 'replacement')],
    ['duplicate entry', f => f.refresh('ios-out', [{ name: 'hub-receipt-ios.json', data: '{}' }, { name: 'hub-receipt-ios.json', data: '{}' }])],
    ['traversal entry', f => f.refresh('ios-out', [{ name: '../escape', data: '{}' }])],
    ['run conflict', f => { f.originalRun.id = 99; }],
    ['attempt conflict', f => { f.entries['plan-out']['hub-receipt-plan.json'].run_attempt = 2; f.refresh('plan-out'); }],
    ['workflow conflict', f => { f.originalRun.path = '.github/workflows/foreign.yml'; }],
    ['manifest conflict', f => { const git = f.options.git, oid = git(['rev-parse', `${f.reviewedSha}:${policy.callers.manifest}`]).trim(); f.options.git = args => args[0] === 'cat-file' && args[1] === 'blob' && args[2] === oid ? Buffer.from('{}') : git(args); }],
    ['caller conflict', f => { f.entries['gate-out']['hub-receipt-gate.json'].gate.caller = '0'.repeat(64); f.refresh('gate-out'); }],
    ['policy conflict', f => { f.ios.policy = '0'.repeat(64); f.refresh('ios-out'); }],
    ['release conflict', f => { f.originalRun.referenced_workflows[0].sha = 'f'.repeat(40); }],
    ['unreleased executor', f => { f.request.executorRelease = 'main'; }],
    ['modified executable', f => writeFileSync(join(f.options.hubRoot, 'tools/ci/recovery.mjs'), 'replacement')],
    ['env string not release proof', f => { f.options.env.HUB_REF = 'v9.0.0'; f.request.executorRelease = 'main'; }],
    ['policy env override', f => { f.options.env.HUB_POLICY_FILE = 'anything'; }],
    ['foreign active workflow', f => Object.assign(f.options.env, { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repo, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/other.yml@main` })],
    ['omitted adapter', f => { f.request.files = ['tools/store.mjs']; }],
    ['bad store digest', f => { f.exported.artifacts[0].sha256 = 'bad'; f.refresh('ios-receipt'); }],
    ['unbound upload', f => { f.ios.store.uploaded = 'earlier'; delete f.ios.store.receipt_sha256; delete f.entries['ios-out']['testflight-upload.json']; f.refresh('ios-out'); }],
    // MOBI-67/DW-39: a historical run with no retained archives is refused before any adapter or provider touch.
    ['absent historical archives', f => { f.request.artifacts = {}; }],
    ['absent ios-out archive', f => { delete f.request.artifacts['ios-out']; }],
  ];
  for (const [name, mutate] of cases) {
    const f = fixture(); let touches = 0;
    try {
      mutate(f);
      await assert.rejects(invoke(f, { provider: { read: () => { touches++; }, assign: () => touches++ } }, { adapterExecutor: () => { touches++; } }), undefined, name);
      assert.equal(touches, 0, name);
    } finally { f.cleanup(); }
  }
});

test('AC-04 R2 exact Apple identities and complete internal membership required', async () => {
  for (const [name, edit] of [
    ['wrong bundle', (r, p) => { if (p.startsWith('/v1/apps?')) r.data[0].attributes.bundleId = 'wrong.bundle'; }],
    ['wrong build id', (r, p) => { if (p.startsWith('/v1/builds?')) r.data[0].id = ''; }],
    ['wrong app', (r, p) => { if (p.startsWith('/v1/builds?')) r.data[0].relationships.app.data.id = 'other'; }],
    ['wrong version', (r, p) => { if (p.startsWith('/v1/builds?')) r.included[0].attributes.version = '1.2.4'; }],
    ['processing', (r, p) => { if (p.startsWith('/v1/builds?')) r.data[0].attributes.processingState = 'PROCESSING'; }],
    ['expired', (r, p) => { if (p.startsWith('/v1/builds?')) r.data[0].attributes.expired = true; }],
    ['noninternal', (r, p) => { if (p.includes('/betaGroups?')) r.data[0].attributes.isInternalGroup = false; }],
    ['foreign group', (r, p) => { if (p.includes('/betaGroups?')) r.data[0].relationships.app.data.id = 'other'; }],
    ['ambiguous group', (r, p) => { if (p.includes('/betaGroups?')) r.data.push({ ...r.data[0], id: 'other' }); }],
    ['malformed membership', (r, p) => { if (p.includes('/relationships/builds')) r.data = [{ type: 'apps', id: 'x' }]; }],
    ['unreadable membership', (_r, p) => { if (p.includes('/relationships/builds')) throw Error('disconnect'); }],
    ['incomplete membership', (r, p) => { if (p.includes('/relationships/builds')) r.links = { next: 'more' }; }],
  ]) {
    const f = fixture(), apple = appleFake({ edit });
    try { assert.equal((await invoke(f, apple, { adapterExecutor: () => {} })).outcome, 'unknown', name); assert.equal(apple.posts().length, 0, name); }
    finally { f.cleanup(); }
  }
});

test('AC-05 already assigned is read only; exit zero without exact postreadback stays unknown', async () => {
  for (const mode of ['present', 'absent-after', 'unreadable-after', 'id-changed-after']) {
    const f = fixture();
    const apple = appleFake({ present: mode === 'present', edit: (r, p, calls) => {
      if (!calls.some(c => c.method === 'POST')) return;
      if (p.includes('/relationships/builds') && mode === 'absent-after') r.data = [];
      if (p.includes('/relationships/builds') && mode === 'unreadable-after') throw Error('read failed');
      if (p.startsWith('/v1/builds?') && mode === 'id-changed-after') r.data[0].id = 'replacement';
    } });
    try {
      assert.equal((await invoke(f, apple, { adapterExecutor: () => {} })).outcome, mode === 'present' ? 'already_assigned' : 'unknown');
      assert.equal(apple.posts().length, mode === 'present' ? 0 : 1);
    } finally { f.cleanup(); }
  }
});

test('AC-06/07 R3 uncertain effect, restart, changed receiptDir/repair revision and concurrency cannot duplicate', async () => {
  for (const failure of ['timeout', 'after_intent', 'after_effect']) {
    const f = fixture();
    const apple = appleFake({ onPost: failure === 'timeout' ? () => { throw Error('response lost'); } : null });
    try {
      if (failure === 'timeout') assert.equal((await invoke(f, apple, { adapterExecutor: () => {} })).outcome, 'unknown');
      else await assert.rejects(invoke(f, apple, { adapterExecutor: () => {}, checkpoint: point => { if (point === failure) throw Error('simulated process death'); } }), /process death/);
      const firstFiles = readdirSync(join(f.options.env.HUB_LOCK_DIR, 'testflight-recovery')).flatMap(d => readdirSync(join(f.options.env.HUB_LOCK_DIR, 'testflight-recovery', d)).map(n => join(f.options.env.HUB_LOCK_DIR, 'testflight-recovery', d, n)));
      const hashes = firstFiles.map(p => hash(readFileSync(p)));
      f.request.receiptDir = join(f.root, 'other-receipts');
      // A second reviewed revision is still the same original delivery.
      writeFileSync(join(f.appDir, 'tools/recovery.mjs'), goodAdapter + '// second reviewed repair\n');
      f.git(['add', '--', 'tools/recovery.mjs']); f.git(['commit', '-qm', 'second reviewed fixture']); f.request.reviewedSha = f.git(['rev-parse', 'HEAD']).trim();
      const result = await invoke(f, apple, { adapterExecutor: () => {} });
      assert.equal(result.outcome, failure === 'after_intent' ? 'unknown' : 'already_assigned');
      assert.equal(apple.posts().length, failure === 'after_intent' ? 0 : 1);
      assert.deepEqual(firstFiles.map(p => hash(readFileSync(p))), hashes);
      apple.setAssigned(false);
      const later = await invoke(f, apple, { adapterExecutor: () => {} });
      assert.equal(later.outcome, 'unknown');
      assert.equal(apple.posts().length, failure === 'after_intent' ? 0 : 1);
    } finally { f.cleanup(); }
  }
  const f = fixture(), apple = appleFake();
  try {
    const results = await Promise.all([invoke(f, apple, { adapterExecutor: () => {} }), invoke(f, apple, { adapterExecutor: () => {} })]);
    assert.deepEqual(results.map(r => r.outcome).sort(), ['already_assigned', 'assigned']); assert.equal(apple.posts().length, 1);
  } finally { f.cleanup(); }
});

test('AC-03/09 R6 real executor blocks omitted imports, source writes, subprocess/upload, network and evidence mutation', async () => {
  for (const adapter of [
    `import './omitted.mjs';\n${goodAdapter}`,
    `import {writeFileSync} from 'node:fs';writeFileSync(process.env.HUB_OUT+'/ios/store-export.json','changed');\n${goodAdapter}`,
    `import {writeFileSync} from 'node:fs';writeFileSync('/app/tools/store.mjs','changed');\n${goodAdapter}`,
    `import {execFileSync} from 'node:child_process';execFileSync('gh',['run','rerun','123']);\n${goodAdapter}`,
    `import net from 'node:net';await new Promise((yes,no)=>net.connect(9012,'127.0.0.1').on('connect',yes).on('error',no));\n${goodAdapter}`,
    `console.log(JSON.stringify({...${JSON.stringify(goodClaim)},build:'99'}));`,
  ]) {
    const f = fixture({ adapter, originalDeps: { 'tools/omitted.mjs': 'throw Error("undeclared dependency executed")' } }); const apple = appleFake();
    try {
      const before = hash(readFileSync(f.request.artifacts['ios-receipt'].archive));
      await assert.rejects(invoke(f, apple)); assert.equal(apple.calls.length, 0);
      assert.equal(hash(readFileSync(f.request.artifacts['ios-receipt'].archive)), before);
    } finally { f.cleanup(); }
  }
});

test('actual front-door parser invokes real bind/executor/strategy and rejects unknown keys; symlink entrypoint gives usage exit 2', async () => {
  const f = fixture(), apple = appleFake();
  try {
    const path = join(f.root, 'request.json'); writeFileSync(path, JSON.stringify(f.request));
    assert.equal(await testflightMain(['recover', path], { ...quiet, options: { ...f.options, provider: apple.provider } }), 0);
    assert.equal(apple.posts().length, 1);
    writeFileSync(path, JSON.stringify({ ...f.request, policy: {} }));
    assert.equal(await testflightMain(['recover', path], quiet), 1);
    const entry = join(f.root, 'testflight.mjs'); symlinkSync(fileURLToPath(new URL('../testflight.mjs', import.meta.url)), entry);
    const result = spawnSync(process.execPath, [entry], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(result.status, 2); assert.match(result.stderr, /usage:/);
  } finally { f.cleanup(); }
});

test('future normal-lane upload intent is durable before a failed hook and does not claim Apple acceptance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-upload-intent-test-'));
  try {
    const path = join(dir, 'testflight-upload.json');
    const store = { version: '1.2.3', build: '55', status: 'checked', uploaded: null };
    const calls = [];
    assert.throws(() => testflightStep({ spec: { store: { upload: 'upload-fixture', assign: 'assign-fixture' } }, config: { cwd: dir, dryRun: false, recoveryEvidence: { path, bundle, sha256: artifactHash } }, store, hooks: {}, log: () => {}, runHook: name => {
      calls.push(name);
      assert.equal(store.receipt_sha256, hash(readFileSync(path)));
      throw Error('hook ios.store.upload failed (exit 1)');
    } }), /upload failed/);
    assert.deepEqual(calls, ['ios.store.upload']);
    assert.equal(store.status, 'failed'); assert.equal(store.uploaded, null);
    assert.deepEqual(JSON.parse(readFileSync(path)), { version: '1.2.3', build: '55', bundle, artifact_sha256: artifactHash });
    const { main } = await import('./workflow-handoff-cli.mjs');
    const { buildReceipt } = await import('./lib/receipt.mjs');
    const objects = new Map(), privateStore = { async create(key, bytes) { objects.set(key, Buffer.from(bytes)); }, async read(key) { return objects.get(key); } };
    const output = join(dir, 'output'); writeFileSync(output, '');
    const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'a'.repeat(40), GITHUB_JOB: 'ios', HUB_EXPECTED_JOB: 'ios', HUB_COMMAND: 'ios', HUB_REF: 'v1.2.3', HUB_NEEDS: '{}', HUB_BUILD_SHA: 'b'.repeat(40), HUB_VERSION: '1.2.3', RUNNER_TEMP: dir, GITHUB_OUTPUT: output };
    const iosDir = join(dir, 'hub-out/ios'); mkdirSync(iosDir, { recursive: true });
    const upload = readFileSync(path); writeFileSync(join(iosDir, 'testflight-upload.json'), upload);
    writeFileSync(join(iosDir, 'hub-receipt-ios.json'), JSON.stringify(buildReceipt({ lane: 'ios', config: { dryRun: false, buildSha: env.HUB_BUILD_SHA }, env, version: env.HUB_VERSION, outcome: 'failure' })));
    await main('publish', env, { store: privateStore, resolveHubSha: async () => 'c'.repeat(40) });
    const ticket = JSON.parse(readFileSync(output, 'utf8').trim().slice('handoff='.length));
    const { readPrivateHandoff } = await import('./lib/private-handoff.mjs');
    const packed = JSON.parse(await readPrivateHandoff({ identity: ticket.identity, expectedDigest: ticket.sha256, store: privateStore }));
    assert.deepEqual(Buffer.from(packed.files.find(file => file.name === 'testflight-upload.json').data, 'base64'), upload);
    assert.equal(JSON.parse(Buffer.from(packed.files.find(file => file.name === 'hub-receipt-ios.json').data, 'base64')).outcome, 'failure');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('transport never retries uncertain POST and never follows redirects', async () => {
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  let fetches = 0;
  const transport = appleTransport({ read: ref => ref.endsWith('/credential') ? key : 'fixture', fetchImpl: async (_url, options) => {
    fetches++;
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    throw Error('response lost');
  } });
  await assert.rejects(transport('POST', '/v1/betaGroups/x/relationships/builds', {}), /response lost/);
  assert.equal(fetches, 1);
});

test('actual executable CLI with fake gh, real release byte gate and real offline executor reaches only injected Apple reads', () => {
  const f = fixture();
  try {
    const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
    const installation = join(f.root, 'installed');
    cpSync(join(sourceRoot, 'tools'), join(installation, 'tools'), { recursive: true });
    chmodSync(join(installation, 'tools/testflight.mjs'), 0o755);
    const tree = [];
    const walk = dir => { for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name);
      if (name.isDirectory()) walk(path);
      else if (name.name.endsWith('.mjs') || path.endsWith('/tools/ci/policy.json')) tree.push({ path: path.slice(installation.length + 1), type: 'blob', mode: (name.name === 'testflight.mjs' || (spawnSync('test', ['-x', path]).status === 0)) ? '100755' : '100644', sha: blob(readFileSync(path)) });
    } };
    walk(join(installation, 'tools'));
    f.responses.set(`repos/${hub}/git/trees/${executing}?recursive=1`, { truncated: false, tree });
    const routes = Object.fromEntries(f.responses);
    for (const [id, remote] of f.remotes) routes[`repos/${repo}/actions/artifacts/${id}`] = remote;
    const routesFile = join(f.root, 'routes.json'); writeFileSync(routesFile, JSON.stringify(routes));
    const bin = join(f.root, 'bin'); mkdirSync(bin);
    const gh = join(bin, 'gh');
    writeFileSync(gh, `#!${process.execPath}\nimport {readFileSync} from 'node:fs';const args=process.argv.slice(2);if(args[0]!=='api')process.exit(99);const x=JSON.parse(readFileSync(${JSON.stringify(routesFile)},'utf8'))[args[1]];if(!x)process.exit(98);console.log(JSON.stringify(x));`);
    chmodSync(gh, 0o700);
    const preload = join(f.root, 'offline.mjs');
    writeFileSync(preload, `import {generateKeyPairSync} from 'node:crypto';import {syncBuiltinESMExports} from 'node:module';import cp from 'node:child_process';import {appendFileSync} from 'node:fs';
const key=generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({type:'pkcs8',format:'pem'});const spawn=cp.spawnSync;cp.spawnSync=(bin,args,...rest)=>bin==='op'?{status:0,stdout:args.at(-1).endsWith('/credential')?key:args.at(-1).endsWith('/key_id')?'FAKEKEY':'fake-issuer'}:spawn(bin,args,...rest);syncBuiltinESMExports();
globalThis.fetch=async(url,options)=>{appendFileSync(${JSON.stringify(join(f.root, 'fetch.jsonl'))},JSON.stringify({url,method:options.method})+'\\n');if(options.method!=='GET')throw Error('forbidden mutation');return {ok:true,status:200,json:async()=>({data:[]})};};`);
    const request = join(f.root, 'request.json'); writeFileSync(request, JSON.stringify(f.request));
    const result = spawnSync(process.execPath, ['--import', preload, join(installation, 'tools/testflight.mjs'), 'recover', request], { cwd: f.appDir, encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HUB_LOCK_DIR: f.options.env.HUB_LOCK_DIR, TMPDIR: process.env.TMPDIR } });
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.match(result.stdout, /"outcome":"unknown"/);
    assert.deepEqual(readFileSync(join(f.root, 'fetch.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).map(r => r.method), ['GET']);
  } finally { f.cleanup(); }
});

test('independent review: actual CLI accepts producer dispatch/build semantics and both store layouts', async () => {
  for (const make of [fixture, macFixture]) {
    const f = make();
    try {
      assert.equal(f.entries['gate-out']['hub-receipt-gate.json'].sha, f.originalRun.head_sha);
      assert.notEqual(f.originalRun.head_sha, f.originalSha);
      const result = await executable(f);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.equal(result.posts.length, 1);
    } finally { f.cleanup(); }
  }
});

for (const [name, make, mutate, why] of [
  ['gate SHA unrelated', fixture, f => { f.entries['gate-out']['hub-receipt-gate.json'].sha = 'f'.repeat(40); f.refresh('gate-out'); }, /gate\/plan\/build source/],
  ['gate SHA incorrectly post-bump', fixture, f => { f.entries['gate-out']['hub-receipt-gate.json'].sha = f.originalSha; f.refresh('gate-out'); }, /gate\/plan\/build source/],
  ['hub export build', fixture, f => { f.exported.build = '999'; f.refresh('ios-receipt'); }, /export version\/build/],
  ['hub export version', fixture, f => { f.exported.version = '9.9.9'; f.refresh('ios-receipt'); }, /export version\/build/],
  ['export artifact metadata', fixture, f => { f.exported.artifacts[0].build = '999'; f.refresh('ios-receipt'); }, /artifact identity/],
  ['duplicate artifact identity', fixture, f => { f.exported.artifacts.push({ ...f.exported.artifacts[0] }); f.refresh('ios-receipt'); }, /ambiguous/],
  ['device/store export digest', fixture, f => { f.exported.artifacts.push({ name: 'device.tgz', sha256: artifactHash }); f.refresh('ios-receipt'); }, /equals device/],
  ['device/store IPA digest', macFixture, f => { f.ios.ipa = { verified: true, sha256: artifactHash }; f.refresh('ios-out'); }, /differ from device/],
  ['IPA bundle', macFixture, f => { f.ios.store_ipa.bundle = 'wrong.bundle'; f.refresh('ios-out'); }, /IPA identity/],
  ['IPA version', macFixture, f => { f.ios.store_ipa.version = '9.9.9'; f.refresh('ios-out'); }, /IPA identity/],
  ['IPA build', macFixture, f => { f.ios.store_ipa.build = '999'; f.refresh('ios-out'); }, /IPA identity/],
  ['IPA unverified', macFixture, f => { f.ios.store_ipa.verified = false; f.refresh('ios-out'); }, /verification/],
  ['IPA signer', macFixture, f => { f.ios.store_ipa.signer = 'B'.repeat(40); f.refresh('ios-out'); }, /verification/],
  ['IPA private profile', macFixture, f => { f.ios.store_ipa.profile.devices = ['ipad']; f.refresh('ios-out'); }, /profile verification/],
  ['IPA missing profile', macFixture, f => { delete f.ios.store_ipa.profile; f.refresh('ios-out'); }, /profile verification/],
  ['modern failed upload', fixture, f => { f.ios.reason = 'hook ios.store.upload failed (exit 1)'; f.ios.store.uploaded = null; f.refresh('ios-out'); }, /successful original upload/],
  ['modern absent upload result', fixture, f => { delete f.ios.store.uploaded; f.refresh('ios-out'); }, /successful original upload/],
  ['legacy failed upload', () => fixture({ modern: false }), f => { f.ios.store.uploaded = null; f.refresh('ios-out'); }, /successful original upload/],
]) test(`independent review actual CLI refuses ${name} before provider`, async () => {
  const f = make();
  try {
    mutate(f);
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, why);
    assert.deepEqual(result.calls, []);
  } finally { f.cleanup(); }
});

for (const layout of ['export', 'mac']) test(`independent review actual CLI rejects ${layout} store/device same pathname`, async () => {
  const m = structuredClone(layout === 'mac' ? macManifest : JSON.parse(manifest));
  if (layout === 'mac') m.ios.device_artifact = 'Store.ipa';
  else m.ios.archive = 'store.tgz';
  const f = layout === 'mac' ? macFixture({ appManifest: m }) : fixture({ appManifest: JSON.stringify(m) });
  try {
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /differ from device|must differ from ios.archive/); assert.equal(result.calls.length, 0);
  } finally { f.cleanup(); }
});

test('independent review actual CLI refuses missing original upload hook, not a fabricated hook result', async () => {
  const m = JSON.parse(manifest); delete m.ios.store.upload;
  const f = fixture({ appManifest: JSON.stringify(m) });
  try {
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /ios.store.upload is required|successful original upload/); assert.equal(result.calls.length, 0);
  } finally { f.cleanup(); }
});

for (const [name, adapter, extra] of [
  ['archive ESM', `import {claim} from '/evidence/ios/not-reviewed.mjs'; console.log(JSON.stringify(claim));`, [{ name: 'not-reviewed.mjs', data: `export const claim=${JSON.stringify(goodClaim)};` }]],
  ['validated JSON import', `import x from '/evidence/ios/store-export.json' with {type:'json'};console.log(JSON.stringify(${JSON.stringify(goodClaim)}));`, []],
  ['data URL module', `await import('data:text/javascript,export default 1');console.log(JSON.stringify(${JSON.stringify(goodClaim)}));`, []],
]) test(`independent review actual CLI blocks undeclared ${name}`, async () => {
  const f = fixture({ adapter });
  try {
    f.refresh('ios-out', [...Object.entries(f.entries['ios-out']).map(([name, value]) => ({ name, data: JSON.stringify(value) })), ...extra]);
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /bwrap failed/); assert.equal(result.calls.length, 0);
  } finally { f.cleanup(); }
});

test('independent review actual CLI refuses corrupted local Git object bytes', async () => {
  const f = fixture();
  try {
    const oid = f.git(['rev-parse', `${f.originalSha}:${policy.callers.manifest}`]).trim();
    const path = join(f.appDir, '.git/objects', oid.slice(0, 2), oid.slice(2));
    const m = JSON.parse(manifest); m.ios.store.assign = 'changed historical hook';
    const bytes = Buffer.from(JSON.stringify(m)); chmodSync(path, 0o600);
    writeFileSync(path, deflateSync(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])));
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /corrupt source object/); assert.equal(result.calls.length, 0);
  } finally { f.cleanup(); }
});

for (const duplicate of [false, true]) test(`independent review actual CLI selects exact marketing train; duplicate exact=${duplicate}`, async () => {
  const f = fixture(), apple = appleFake({ edit: (r, p) => {
    if (!p.startsWith('/v1/builds?')) return;
    r.data.push({ ...r.data[0], id: 'older-build', relationships: { ...r.data[0].relationships, preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'older-train' } } } });
    r.included.push({ id: 'older-train', type: 'preReleaseVersions', attributes: { version: duplicate ? '1.2.3' : '1.2.2', platform: 'IOS' } });
  } });
  try {
    const result = await executable(f, apple);
    assert.equal(result.status, duplicate ? 3 : 0, result.stderr + result.stdout);
    assert.equal(result.posts.length, duplicate ? 0 : 1);
  } finally { f.cleanup(); }
});

test('normal lane same-outdir retry requires reconciliation, preserves exact/conflicting intent, and state-present skips upload', () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-intent-retry-'));
  try {
    const path = join(root, 'intent.json'), calls = [];
    const spec = { store: { upload: 'upload', assign: 'assign' } };
    const config = { cwd: root, dryRun: false, recoveryEvidence: { path, bundle, sha256: artifactHash } };
    const runHook = name => { calls.push(name); if (name.endsWith('upload')) throw Error('hook ios.store.upload failed (exit 1)'); };
    const step = (extra = {}) => testflightStep({ spec, config, store: { version: '1.2.3', build: '55' }, hooks: {}, log: () => {}, runHook, ...extra });
    assert.throws(() => step(), /upload failed/);
    const before = readFileSync(path);
    assert.throws(() => step(), /HUB_TESTFLIGHT_UPLOAD_RECONCILE/);
    assert.deepEqual(calls, ['ios.store.upload']); assert.ok(readFileSync(path).equals(before));
    assert.throws(() => step({ store: { version: '1.2.4', build: '56' } }), /HUB_TESTFLIGHT_UPLOAD_INTENT_CONFLICT/);
    assert.ok(readFileSync(path).equals(before)); assert.equal(calls.length, 1);
    const store = { version: '1.2.3', build: '55' };
    step({ store, spec: { store: { ...spec.store, state: 'state' } }, runOutput: () => JSON.stringify({ present: true, version: '1.2.3', build: '55' }) });
    assert.deepEqual(calls, ['ios.store.upload', 'ios.store.assign']); assert.equal(store.uploaded, 'earlier');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const [name, adapter, code] of [
  ['VM context', `import vm from 'node:vm';vm.runInNewContext(data.code,{console});`, `console.log(JSON.stringify(${JSON.stringify(goodClaim)}));`],
  ['VM compileFunction', `import vm from 'node:vm';console.log(JSON.stringify(vm.compileFunction(data.code)()));`, `return ${JSON.stringify(goodClaim)};`],
  ['process.getBuiltinModule VM', `const vm=process.getBuiltinModule('vm');console.log(JSON.stringify(vm.runInNewContext(data.code)));`, `(${JSON.stringify(goodClaim)})`],
]) test(`F1 actual CLI cannot execute evidence code via ${name}`, async () => {
  const f = fixture({ adapter: `import {readFileSync} from 'node:fs';const data=JSON.parse(readFileSync(process.env.HUB_OUT+'/ios/store-export.json','utf8'));${adapter}` });
  try {
    const record = f.entries['ios-receipt']['store-export.json'];
    record.code = code;
    f.exported.artifacts.find(a => a.name === 'store-export.json').sha256 = hash(JSON.stringify(record));
    f.refresh('ios-receipt');
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /bwrap failed/); assert.deepEqual(result.calls, []);
  } finally { f.cleanup(); }
});

for (const [name, code] of [
  ['module require', `import {createRequire} from 'node:module';createRequire(import.meta.url)('vm');`],
  ['process import', `import process from 'node:process';process.getBuiltinModule('vm');`],
  ['builtin binding', `process.binding('contextify');`],
  ['global eval', `eval('1');`],
  ['Function constructor', `new Function('return 1')();`],
  ['async Function constructor', `await (async()=>{}).constructor('return 1')();`],
  ['WebAssembly', `new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]));`],
]) test(`F1 actual CLI excludes equivalent dynamic-code route ${name}`, async () => {
  const f = fixture({ adapter: `${code}\n${goodAdapter}` });
  try {
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /bwrap failed/); assert.deepEqual(result.calls, []);
  } finally { f.cleanup(); }
});

test('F1 actual CLI permits only declared ESM plus data-read and pure helper builtins', async () => {
  const f = fixture({ adapter: `import {join} from 'node:path';import {pathToFileURL} from 'node:url';
if(join(process.env.HUB_OUT,'ios')!=='/evidence/ios'||pathToFileURL('/app').protocol!=='file:')throw Error('helpers');
if(process.getBuiltinModule||process.binding||Object.getPrototypeOf(process)!==null||!Object.isFrozen(process.env))throw Error('broad process');
${goodAdapter}` });
  try {
    const result = await executable(f);
    assert.equal(result.status, 0, result.stderr + result.stdout); assert.equal(result.posts.length, 1);
  } finally { f.cleanup(); }
});

// Corrupt private fixture objects under their original filenames, not the
// repository running these tests. Git cat-file/ls-tree may return these bytes
// without checking the content-addressed path; recovery must do that itself.
const overwriteObject = (f, type, oid, bytes) => {
  const path = join(f.appDir, '.git/objects', oid.slice(0, 2), oid.slice(2));
  chmodSync(path, 0o600);
  writeFileSync(path, deflateSync(Buffer.concat([Buffer.from(`${type} ${bytes.length}\0`), bytes])));
};
for (const level of ['original commit', 'reviewed commit', 'root tree', 'referenced subtree']) test(`F2 actual CLI authenticates ${level} before adapter/provider`, async () => {
  const f = fixture(), apple = appleFake();
  try {
    if (level.endsWith('commit')) {
      const revision = level.startsWith('original') ? f.originalSha : f.reviewedSha;
      overwriteObject(f, 'commit', revision, Buffer.concat([f.git(['cat-file', 'commit', revision]), Buffer.from('\nsubstituted commit message\n')]));
    } else {
      const manifestOid = f.git(['rev-parse', `${f.originalSha}:${policy.callers.manifest}`]).trim();
      const m = JSON.parse(manifest); m.ios.store.assign = 'changed historical hook from corrupt tree';
      const replacement = execFileSync('git', ['-C', f.appDir, 'hash-object', '-w', '--stdin'], { input: JSON.stringify(m), encoding: 'utf8' }).trim();
      const subtree = f.git(['rev-parse', `${f.originalSha}:tools/ci`]).trim();
      assert.equal(subtree, f.git(['rev-parse', `${f.reviewedSha}:tools/ci`]).trim());
      const raw = f.git(['cat-file', 'tree', subtree]);
      const offset = raw.indexOf(Buffer.from(manifestOid, 'hex')); assert.ok(offset >= 0);
      Buffer.from(replacement, 'hex').copy(raw, offset);
      if (level === 'referenced subtree') overwriteObject(f, 'tree', subtree, raw);
      else {
        // Mutate a root entry to a valid different tree while retaining the
        // original commit and root object IDs.
        const root = f.git(['rev-parse', `${f.originalSha}^{tree}`]).trim();
        const oldTools = f.git(['rev-parse', `${f.originalSha}:tools`]).trim();
        const validTree = execFileSync('git', ['-C', f.appDir, 'hash-object', '-t', 'tree', '-w', '--stdin'], { input: raw, encoding: 'utf8' }).trim();
        const rootBytes = f.git(['cat-file', 'tree', root]);
        const at = rootBytes.indexOf(Buffer.from(oldTools, 'hex')); assert.ok(at >= 0);
        Buffer.from(validTree, 'hex').copy(rootBytes, at);
        overwriteObject(f, 'tree', root, rootBytes);
      }
    }
    let adapterCalls = 0;
    await assert.rejects(invoke(f, apple, { adapterExecutor: () => { adapterCalls++; } }), /corrupt source object/);
    assert.equal(adapterCalls, 0); assert.deepEqual(apple.calls, []);
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /corrupt source object/); assert.deepEqual(result.calls, []);
  } finally { f.cleanup(); }
});

for (const missing of ['none', 'original commit', 'reviewed commit', 'root tree', 'subtree', 'blob']) test(`R4-1 actual CLI object reads ignore repository/env programs; missing=${missing}`, async () => {
  const f = fixture();
  try {
    const marker = join(f.root, 'undeclared-program-ran'), helper = join(f.root, 'fake-transport');
    writeFileSync(helper, `#!/bin/sh\nprintf 'undeclared %s\\n' "$*" >> '${marker}'\nexit 1\n`); chmodSync(helper, 0o700);
    f.git(['config', 'extensions.partialClone', 'origin']);
    f.git(['config', 'remote.origin.promisor', 'true']);
    f.git(['config', 'remote.origin.url', 'ssh://fixture.invalid/repo']);
    for (const key of ['core.sshCommand', 'core.fsmonitor', 'core.pager']) f.git(['config', key, helper]);
    const globalConfig = join(f.root, 'global-config');
    writeFileSync(globalConfig, `[core]\nsshCommand = ${helper}\n[remote "origin"]\nurl = ssh://fixture.invalid/repo\npromisor = true\n[extensions]\npartialClone = origin\n`);
    const fakeBin = join(f.root, 'untrusted-bin'); mkdirSync(fakeBin); cpSync(helper, join(fakeBin, 'git'));
    let oid;
    if (missing.endsWith('commit')) oid = missing.startsWith('original') ? f.originalSha : f.reviewedSha;
    if (missing === 'root tree') oid = f.git(['rev-parse', `${f.originalSha}^{tree}`]).trim();
    if (missing === 'subtree') oid = f.git(['rev-parse', `${f.originalSha}:tools/ci`]).trim();
    if (missing === 'blob') oid = f.git(['rev-parse', `${f.originalSha}:${policy.callers.workflow}`]).trim();
    if (oid) rmSync(join(f.appDir, '.git/objects', oid.slice(0, 2), oid.slice(2)));
    const result = await executable(f, appleFake(), {
      PATH: `${fakeBin}:${join(f.root, 'bin')}:${process.env.PATH}`,
      HOME: f.root, XDG_CONFIG_HOME: f.root, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_SYSTEM: globalConfig,
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.sshCommand', GIT_CONFIG_VALUE_0: helper,
      GIT_CONFIG_PARAMETERS: `'core.sshCommand'='${helper}'`, GIT_SSH: helper, GIT_SSH_COMMAND: helper,
      GIT_EXEC_PATH: fakeBin, GIT_PAGER: helper, GIT_DIR: '/nonexistent', GIT_WORK_TREE: '/nonexistent',
      GIT_OBJECT_DIRECTORY: '/nonexistent', GIT_ALTERNATE_OBJECT_DIRECTORIES: '/nonexistent', GIT_NO_LAZY_FETCH: '0',
    });
    assert.equal(result.status, missing === 'none' ? 0 : 1, result.stderr + result.stdout);
    if (missing !== 'none') { assert.match(result.stderr, /git failed/); assert.deepEqual(result.calls, []); }
    else assert.equal(result.posts.length, 1);
    assert.equal(existsSync(marker), false, 'no app/environment-selected helper may run before refusal');
  } finally { f.cleanup(); }
});

// MOBI-65/DW-39: a discriminating probe. Raw cat-file never runs core.fsmonitor, so the marker above cannot tell
// whether the app's config was loaded. A repository format version Git refuses to open can: if any read opened the
// app's own Git directory (its config included), Git would stop with "Expected git repo version"; the private bare
// directory never reads it.
for (const layout of ['worktree', 'bare']) test(`R4-1 actual CLI never opens the app's Git config; layout=${layout}`, async () => {
  const f = fixture();
  try {
    if (layout === 'bare') f.request.appDir = join(f.appDir, '.git');
    f.git(['config', 'core.repositoryformatversion', '99']);
    const probe = spawnSync('git', ['-C', f.appDir, 'cat-file', '-t', f.originalSha], { encoding: 'utf8' });
    assert.notEqual(probe.status, 0, 'the probe config must make the app repository unopenable to Git');
    const result = await executable(f);
    assert.equal(result.status, 0, result.stderr + result.stdout); assert.equal(result.posts.length, 1);
  } finally { f.cleanup(); }
});

for (const layout of ['worktree', 'packed', 'bare']) test(`R4-1 actual CLI reads present local ${layout} objects without app config`, async () => {
  const f = fixture();
  try {
    if (layout === 'packed') f.git(['gc', '--prune=now']);
    if (layout === 'bare') f.request.appDir = join(f.appDir, '.git');
    if (layout === 'worktree') {
      const path = join(f.root, 'linked'); f.git(['worktree', 'add', '--detach', path, f.reviewedSha]); f.request.appDir = path;
    }
    const result = await executable(f);
    assert.equal(result.status, 0, result.stderr + result.stdout); assert.equal(result.posts.length, 1);
  } finally { f.cleanup(); }
});

for (const modern of [true, false]) test(`R4-2 actual CLI accepts distinct deploy/export and store marketing versions; modern=${modern}`, async () => {
  const f = fixture({ modern, deployVersion: '1.2.4', adapter: `console.log(JSON.stringify(${JSON.stringify(goodClaim)}));` });
  try {
    const result = await executable(f);
    assert.equal(result.status, 0, result.stderr + result.stdout); assert.equal(result.posts.length, 1);
    assert.match(result.stdout, /"outcome":"assigned"/);
  } finally { f.cleanup(); }
});

for (const [name, mutate] of [
  ['export receipt bundle', f => { f.entries['ios-receipt']['store-export.json'].bundle = 'wrong.bundle'; }],
  ['export receipt build', f => { f.entries['ios-receipt']['store-export.json'].build = '999'; }],
  ['export receipt distribution', f => { f.entries['ios-receipt']['store-export.json'].distribution = 'device'; }],
  ['export artifact marketing version', f => { f.exported.artifacts[0].version = '1.2.4'; }],
]) test(`R4-2 split-version actual CLI still refuses ${name}`, async () => {
  const f = fixture({ deployVersion: '1.2.4', adapter: `console.log(JSON.stringify(${JSON.stringify(goodClaim)}));` });
  try {
    mutate(f);
    f.exported.artifacts.find(a => a.name === 'store-export.json').sha256 = hash(JSON.stringify(f.entries['ios-receipt']['store-export.json'])); f.refresh('ios-receipt');
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout); assert.deepEqual(result.calls, []);
  } finally { f.cleanup(); }
});

for (const relationship of ['build app', 'build train', 'group app']) for (const type of ['betaGroups', undefined]) test(`R4-3 actual CLI requires typed ${relationship} relationship; type=${type}`, async () => {
  const f = fixture(), apple = appleFake({ edit: (r, p) => {
    let data;
    if (p.startsWith('/v1/builds?') && relationship.startsWith('build')) data = r.data[0].relationships[relationship === 'build app' ? 'app' : 'preReleaseVersion'].data;
    if (p.includes('/betaGroups?') && relationship === 'group app') data = r.data[0].relationships.app.data;
    if (data) { if (type === undefined) delete data.type; else data.type = type; }
  } });
  try {
    const result = await executable(f, apple);
    assert.equal(result.status, 3, result.stderr + result.stdout); assert.match(result.stdout, /"outcome":"unknown"/); assert.equal(result.posts.length, 0);
  } finally { f.cleanup(); }
});

for (const modern of [true, false]) test(`R4 additional observation actual CLI refuses conflicting failed-upload subreason; modern=${modern}`, async () => {
  const f = fixture({ modern });
  try {
    f.ios.store.reason = 'hook ios.store.upload failed (exit 1)'; f.refresh('ios-out');
    const result = await executable(f);
    assert.equal(result.status, 1, result.stderr + result.stdout); assert.match(result.stderr, /conflicting original store failure reason/); assert.deepEqual(result.calls, []);
  } finally { f.cleanup(); }
});

test('historical Tower absence remains blocked, never reconstructed from metadata', () => {
  const f = fixture();
  try {
    f.request.artifacts = {};
    assert.throws(() => bindRecovery(f.request, f.options), /missing ios-out archive/);
    assert.equal(existsSync(join(f.options.env.HUB_LOCK_DIR, 'testflight-recovery')), false);
  } finally { f.cleanup(); }
});
