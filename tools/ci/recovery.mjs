// Assignment-only TestFlight recovery. App adapters interpret evidence offline;
// only the hub-owned Apple strategy can make the single relationship write.
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePolicy } from './lib/policy.mjs';
import { callerHash, checkCallerRef } from './lib/caller.mjs';
import { parseManifest } from './lib/manifest.mjs';
import { lockDir, withLock } from './lib/lock.mjs';
import { keyRefs, opRead, token } from './lib/asc.mjs';
import { storeProfileProblems } from './lib/apple.mjs';

const HUB = 'delorenj/mobile-deploy-hub';
const root = fileURLToPath(new URL('../../', import.meta.url));
const sha = /^[0-9a-f]{40}$/;
const hex = /^[0-9a-f]{64}$/;
const release = /^v\d+\.\d+\.\d+$/;
const hash = data => createHash('sha256').update(data).digest('hex');
const blobHash = data => createHash('sha1').update(`blob ${Buffer.byteLength(data)}\0`).update(data).digest('hex');
const need = (ok, why) => { if (!ok) throw new Error(why); };
const parse = (data, label) => { try { return JSON.parse(data); } catch { throw new Error(`${label} is not JSON`); } };
const validPath = path => typeof path === 'string' && /^(?:[\w.-]+\/)*[\w.-]+$/.test(path) && !path.split('/').some(p => p === '.' || p === '..');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const run = (bin, args, options = {}) => {
  const answer = spawnSync(bin, args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024, ...options });
  need(!answer.error && answer.status === 0, `${bin} failed (exit ${answer.status ?? 'unknown'})`);
  return answer.stdout;
};
// Never open the app's repository as a Git repository: even cat-file can lazy
// fetch missing promisor objects through a config-selected transport. Locate its
// object directory as data, then read through an empty private bare repository.
const gitRead = appDir => {
  let objects;
  return args => {
    need(args.length === 3 && args[0] === 'cat-file' && ['commit', 'tree', 'blob'].includes(args[1]) && sha.test(args[2]), 'unsupported local object operation');
    if (!objects) {
      need(isAbsolute(appDir ?? ''), 'absolute app object store required');
      const dot = join(appDir, '.git');
      let dir = appDir;
      if (existsSync(dot)) {
        if (lstatSync(dot).isDirectory()) dir = dot;
        else {
          const pointer = /^gitdir: ([^\r\n]+)\n?$/.exec(readFileSync(dot, 'utf8'));
          need(pointer, 'invalid app Git directory pointer');
          dir = resolve(appDir, pointer[1]);
        }
      }
      const common = join(dir, 'commondir');
      if (existsSync(common)) {
        const pointer = readFileSync(common, 'utf8').trim();
        need(pointer && !/[\r\n\0]/.test(pointer), 'invalid common object directory pointer');
        dir = resolve(dir, pointer);
      }
      objects = realpathSync(join(dir, 'objects'));
      need(lstatSync(objects).isDirectory(), 'missing local app object directory');
    }
    const bare = mkdtempSync(join(tmpdir(), 'hub-recovery-objects-'));
    try {
      mkdirSync(join(bare, 'objects')); mkdirSync(join(bare, 'refs'));
      writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/unused\n');
      // Do not inherit GIT_CONFIG_*, GIT_EXEC_PATH, GIT_SSH*, loader variables,
      // HOME, PATH or repository discovery settings from the invoking process.
      const env = { PATH: '/usr/bin:/bin', HOME: bare, XDG_CONFIG_HOME: bare,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_OBJECT_DIRECTORY: objects, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
        GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ATTR_NOSYSTEM: '1' };
      return run('/usr/bin/git', ['--no-pager', '--no-replace-objects', `--git-dir=${bare}`, '-c', 'protocol.allow=never', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd: bare, env, encoding: null });
    } finally { rmSync(bare, { recursive: true, force: true }); }
  };
};
const object = (git, type, oid) => {
  need(sha.test(oid ?? ''), 'unbounded Git object identity');
  const bytes = Buffer.from(git(['cat-file', type, oid]));
  const actual = createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
  need(actual === oid, `corrupt source object ${type} ${oid}`);
  return bytes;
};
const commitTree = (git, revision) => {
  const bytes = object(git, 'commit', revision);
  const header = bytes.subarray(0, bytes.indexOf(0x0a)).toString('ascii');
  need(/^tree [0-9a-f]{40}$/.test(header), 'invalid source commit tree');
  return header.slice(5);
};
const treeEntries = (git, oid) => {
  const bytes = object(git, 'tree', oid), entries = [];
  const names = new Set();
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at), nul = bytes.indexOf(0, space + 1);
    need(space > at && nul > space + 1 && nul + 21 <= bytes.length, 'invalid source tree entry');
    const mode = bytes.subarray(at, space).toString('ascii');
    const nameBytes = bytes.subarray(space + 1, nul), name = nameBytes.toString('utf8');
    need(['40000', '100644', '100755', '120000', '160000'].includes(mode) && validPath(name) && !name.includes('/') && Buffer.from(name).equals(nameBytes) && !names.has(name), 'unsafe or duplicate source tree entry');
    names.add(name);
    entries.push({ name, mode, oid: bytes.subarray(nul + 1, nul + 21).toString('hex') });
    at = nul + 21;
  }
  return entries;
};
// Authenticate the full commit -> root tree -> subtree -> leaf path. A blob
// hash alone cannot authenticate a tree that was overwritten under its old OID.
const source = (git, revision, path) => {
  need(sha.test(revision ?? '') && validPath(path), 'unbounded source revision/path');
  let tree = commitTree(git, revision);
  const parts = path.split('/');
  for (let i = 0; i < parts.length; i++) {
    const entry = treeEntries(git, tree).find(e => e.name === parts[i]);
    need(entry, `absent source dependency ${path}`);
    if (i < parts.length - 1) { need(entry.mode === '40000', `nonregular source dependency ${path}`); tree = entry.oid; }
    else {
      need(['100644', '100755'].includes(entry.mode), `nonregular source dependency ${path}`);
      return { bytes: object(git, 'blob', entry.oid), mode: entry.mode };
    }
  }
};
const sourceTree = (git, revision) => {
  const files = [];
  let count = 0;
  const walk = (tree, prefix, depth) => {
    need(depth <= 64, 'unbounded source tree depth');
    for (const entry of treeEntries(git, tree)) {
      need(++count <= 100_000, 'unbounded source tree');
      const path = prefix + entry.name;
      if (entry.mode === '40000') walk(entry.oid, `${path}/`, depth + 1);
      else files.push({ path, ...entry });
    }
  };
  walk(commitTree(git, revision), '', 0);
  return files;
};
const apiReader = gh => path => parse(gh(['api', path]), path);
const ghDefault = args => run('gh', args);

function releaseCommit(api, ref) {
  need(release.test(ref ?? ''), 'a released hub version is required');
  let object = api(`repos/${HUB}/git/ref/tags/${ref}`).object;
  for (let depth = 0; object?.type === 'tag' && depth < 4; depth++) object = api(`repos/${HUB}/git/tags/${object.sha}`).object;
  need(object?.type === 'commit' && sha.test(object.sha ?? ''), 'released tag does not resolve to an immutable commit');
  return object.sha;
}
function remoteFile(api, revision, path) {
  const answer = api(`repos/${HUB}/contents/${path}?ref=${revision}`);
  need(answer.type === 'file' && answer.encoding === 'base64' && typeof answer.content === 'string', `missing released ${path}`);
  const bytes = Buffer.from(answer.content, 'base64');
  need(answer.sha === blobHash(bytes), `released ${path} object hash mismatch`);
  return bytes;
}

// Compare the actual executable installation, not HUB_REF or a policy string.
// All hub ESM (including transitive imports) and policy must match the release.
export function authenticateExecutor({ api, executorRelease, hubRoot = root }) {
  const commit = releaseCommit(api, executorRelease);
  const tree = api(`repos/${HUB}/git/trees/${commit}?recursive=1`);
  need(tree.truncated === false && Array.isArray(tree.tree), 'incomplete released executable tree');
  const selected = tree.tree.filter(e => e.path.startsWith('tools/') && (e.path.endsWith('.mjs') || e.path === 'tools/ci/policy.json'));
  need(selected.some(e => e.path === 'tools/ci/recovery.mjs') && selected.some(e => e.path === 'tools/testflight.mjs'), 'release has no recovery executable');
  for (const item of selected) {
    need(validPath(item.path) && item.type === 'blob' && ['100644', '100755'].includes(item.mode), 'unsafe released executable entry');
    const path = join(hubRoot, item.path);
    need(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), `nonregular installed executable ${item.path}`);
    need(blobHash(readFileSync(path)) === item.sha && ((lstatSync(path).mode & 0o111) !== 0) === (item.mode === '100755'), `unreleased executing bytes/mode: ${item.path}`);
  }
  const installed = [];
  const walk = dir => { for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.mjs')) installed.push(relative(hubRoot, path));
  } };
  walk(join(hubRoot, 'tools'));
  need(installed.every(path => selected.some(e => e.path === path)), 'unreleased module in executable installation');
  const policyBytes = remoteFile(api, commit, 'tools/ci/policy.json');
  need(readFileSync(join(hubRoot, 'tools/ci/policy.json')).equals(policyBytes), 'installed policy differs from recovery release');
  return { ref: executorRelease, commit, policy: parsePolicy(policyBytes), policy_sha256: hash(policyBytes) };
}

// ZIPs are never extracted. unzip -p produces regular bytes, so archive symlinks
// cannot escape. Duplicate, traversal and oversized entries are refused first.
function authenticatedArchive(api, repo, runId, descriptor, name) {
  need(Number.isSafeInteger(descriptor?.id) && descriptor.id > 0 && isAbsolute(descriptor.archive ?? ''), `missing ${name} archive identity`);
  const remote = api(`repos/${repo}/actions/artifacts/${descriptor.id}`);
  need(remote.id === descriptor.id && remote.name === name && remote.workflow_run?.id === Number(runId) && remote.expired === false, `${name} artifact identity mismatch`);
  need(/^sha256:[0-9a-f]{64}$/.test(remote.digest ?? ''), `${name} authenticated archive digest is required`);
  // Copy authenticated bytes before invoking unzip, avoiding mutable input TOCTOU.
  const bytes = readFileSync(descriptor.archive);
  need(hash(bytes) === remote.digest.slice(7), `${name} archive digest mismatch`);
  const scratch = mkdtempSync(join(tmpdir(), 'hub-recovery-zip-'));
  const path = join(scratch, 'evidence.zip');
  try {
    writeFileSync(path, bytes, { mode: 0o400 });
    const entries = run('unzip', ['-Z1', path]).trim().split('\n').filter(Boolean);
    need(entries.length > 0 && entries.length <= 1000 && new Set(entries).size === entries.length && entries.every(validPath), `${name} unsafe or duplicate archive entries`);
    const files = new Map(entries.map(entry => [entry, Buffer.from(run('unzip', ['-p', path, entry], { encoding: null }))]));
    return { id: remote.id, sha256: hash(bytes), files };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// Two evidence strategies, one binding: new upload intent + original receipts,
// or authenticated legacy ios/export receipts. Neither claims Apple acceptance.
function uploadBinding({ original, exported, spec, files, bundle, version, build }) {
  const store = spec.store;
  need(typeof store.upload === 'string' && store.upload.trim() && original.store.uploaded === 'run' && /^hook ios\.store\.assign failed(?: \(exit \d+\))?$/.test(original.reason ?? ''), 'blocked_legacy_evidence: successful original upload hook followed by failed assignment required');
  need(original.store.reason == null || original.store.reason === original.reason, 'blocked_legacy_evidence: conflicting original store failure reason');
  const metadata = (item, label, expectedVersion = version) => {
    need((item.bundle === undefined || item.bundle === bundle) && (item.version === undefined || item.version === expectedVersion) && (item.build === undefined || String(item.build) === build) && (item.distribution === undefined || item.distribution === 'store') && (item.verified === undefined || item.verified === true), `${label} identity/verification conflict`);
  };
  let artifact = original.store_ipa;
  if (store.receipt) {
    need(validPath(store.receipt) && validPath(store.archive), 'unsafe original store evidence paths');
    need(exported.version === original.version && (exported.build == null || String(exported.build) === build), 'original hub export version/build conflict');
    need(Array.isArray(exported.artifacts) && exported.artifacts.every(a => validPath(a.name) && hex.test(a.sha256 ?? '')) && new Set(exported.artifacts.map(a => a.name)).size === exported.artifacts.length, 'ambiguous or invalid export artifact identities');
    const bytes = files.get(store.receipt);
    need(bytes && exported.artifacts.some(a => a.name === store.receipt && a.sha256 === hash(bytes)), 'blocked_legacy_evidence: original export receipt bytes/digest missing');
    const exportRecord = parse(bytes, 'original store export receipt');
    need(exportRecord.version === original.version, 'blocked_legacy_evidence: export version conflict');
    // checkAppReceipt authenticates this producer's deploy version, not the
    // TestFlight marketing train. IPA/upload/provider metadata use the train.
    metadata(exportRecord, 'original store export', original.version);
    artifact = exported.artifacts.find(a => a.name === store.archive);
    need(artifact, 'blocked_legacy_evidence: original store export artifact missing');
    metadata(artifact, 'original export artifact');
    if (exportRecord.tarball_sha256 !== undefined) need(exportRecord.tarball_sha256 === artifact.sha256, 'original store export digest conflict');
    if (exportRecord.artifact !== undefined) need(exportRecord.artifact === artifact.name, 'original store export artifact name conflict');
    const device = exported.artifacts.find(a => a.name === spec.archive);
    need(!device || device.sha256 !== artifact.sha256, 'store export equals device artifact');
  } else {
    need(store.build && artifact && artifact.bundle === bundle && artifact.version === version && String(artifact.build) === build && artifact.signer === store.signer_sha1 && Number.isSafeInteger(artifact.bytes) && artifact.bytes > 0, 'original store IPA identity/verification conflict');
    metadata(artifact, 'original store IPA');
    // receiptStoreIpa has no verified flag. The authenticated producer records
    // inspection facts only after inspectStoreIpa succeeds; validate those facts,
    // without inventing a mandatory historical field or re-signing/re-inspecting.
    const p = artifact.profile;
    need(p && Array.isArray(p.team) && p.team.length === 1 && Array.isArray(p.certificate_sha1s) && Array.isArray(p.devices) && typeof p.get_task_allow === 'boolean' && typeof p.provisions_all === 'boolean' && Number.isFinite(Date.parse(original.created_at ?? '')) && storeProfileProblems(p, { team: p.team[0], signer: store.signer_sha1, bundle, now: Date.parse(original.created_at) }).length === 0, 'original store IPA profile verification conflict');
  }
  need(artifact && hex.test(artifact.sha256 ?? '') && artifact.name === (store.archive ?? store.artifact), 'blocked_legacy_evidence: original store artifact identity/digest missing');
  need(artifact.name !== spec.device_artifact && artifact.name !== spec.archive && artifact.name !== spec.receipt && (!original.ipa || original.ipa.sha256 !== artifact.sha256), 'store artifact must differ from device artifact');
  const modern = files.get('testflight-upload.json');
  if (modern) {
    need(original.store.receipt_sha256 === hash(modern), 'original upload evidence digest mismatch');
    const upload = parse(modern, 'upload evidence');
    need(upload.version === version && String(upload.build) === build && upload.bundle === bundle && upload.artifact_sha256 === artifact.sha256, 'upload artifact/version/build/bundle mismatch');
    return { strategy: 'upload-intent-v1', artifact, upload_sha256: hash(modern), hook_result: 'success' };
  }
  need(!original.store.receipt_sha256, 'blocked_legacy_evidence: referenced upload evidence missing');
  return { strategy: 'legacy-receipts-v1', artifact, upload_sha256: null, hook_result: 'success' };
}

export function bindRecovery(request, { gh = ghDefault, git = gitRead(request.appDir), hubRoot = root, env = process.env } = {}) {
  const { repo, runId, attempt, reviewedSha, files, adapter, executorRelease, appDir } = request;
  need(/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') && /^[1-9]\d{0,19}$/.test(String(runId)) && Number.isSafeInteger(attempt) && attempt > 0, 'invalid original run/attempt');
  need(isAbsolute(appDir ?? '') && sha.test(reviewedSha ?? '') && validPath(adapter), 'explicit app path, full reviewed revision and offline adapter required');
  need(request.artifacts === undefined || (request.artifacts && typeof request.artifacts === 'object' && !Array.isArray(request.artifacts) && Object.keys(request.artifacts).every(k => ['ios-out', 'gate-out', 'plan-out', 'ios-receipt'].includes(k))), 'unsupported recovery evidence archive');
  need(Array.isArray(files) && files.length > 0 && files.length <= 32 && new Set(files).size === files.length && files.every(p => validPath(p) && /^(tools|scripts)\/.+\.mjs$/.test(p)) && files.includes(adapter), 'bounded reviewed ESM dependencies required');
  // Policy overrides are not an alternate authority, even in a local shell.
  need(!Object.keys(env).some(k => /^HUB_.*POLICY/.test(k)), 'policy environment override refused');
  const api = apiReader(gh);
  const executing = authenticateExecutor({ api, executorRelease, hubRoot });
  need(env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY === repo, 'active caller repository differs from original delivery');
  checkCallerRef({ policy: executing.policy, env });
  const originalRun = api(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}`);
  need(String(originalRun.id) === String(runId) && originalRun.repository?.full_name === repo && originalRun.status === 'completed' && originalRun.conclusion === 'failure' && originalRun.run_attempt === attempt, 'original attempt must be exact completed failure');
  need(originalRun.event === 'workflow_dispatch' && originalRun.path === '.github/workflows/deploy.yml' && originalRun.head_branch === 'main' && sha.test(originalRun.head_sha ?? ''), 'foreign original workflow/event/source');
  const workflowRefs = originalRun.referenced_workflows;
  need(Array.isArray(workflowRefs) && workflowRefs.length === 1 &&
    [`${HUB}/.github/workflows/mobile-deploy.yml@refs/tags/v1`, `${HUB}/.github/workflows/mobile-deploy.yml@v1`].includes(workflowRefs[0]?.path) && sha.test(workflowRefs[0]?.sha ?? ''),
  'blocked_legacy_evidence: original workflow identity missing; preserve evidence');
  const workflow = remoteFile(api, workflowRefs[0].sha, '.github/workflows/mobile-deploy.yml').toString('utf8');
  need(Buffer.byteLength(workflow) <= 1024 * 1024, 'blocked_legacy_evidence: workflow source too large');
  need(!/steps\.(?:hub|handoff)\.outputs\.evidence_01/.test(workflow), 'blocked_private_evidence: private TestFlight recovery is not supported; preserve original handoffs and seek reviewed recovery');
  const uploads = [...workflow.matchAll(/^\s*- uses: actions\/upload-artifact@v4\s*\n(?:(?!\s*- (?:uses|name):)[^\n]*\n){0,12}?\s+name: (gate-out|plan-out|ios-out|ios-receipt)\s*$/gm)].map(match => match[1]);
  need(['gate-out', 'plan-out', 'ios-out'].every(name => uploads.filter(item => item === name).length === 1) && uploads.filter(name => name === 'ios-receipt').length <= 1,
    'blocked_legacy_evidence: original workflow is not a supported artifact producer; preserve custody');
  if (request.artifacts?.['ios-receipt']) need(uploads.includes('ios-receipt'), 'blocked_legacy_evidence: original workflow did not produce ios-receipt');
  const archives = {};
  for (const name of ['ios-out', 'gate-out', 'plan-out', ...(request.artifacts?.['ios-receipt'] ? ['ios-receipt'] : [])]) archives[name] = authenticatedArchive(api, repo, runId, request.artifacts?.[name], name);
  const get = (archive, name) => { const bytes = archives[archive]?.files.get(name); need(bytes, `blocked_legacy_evidence: ${archive}/${name} missing`); return parse(bytes, name); };
  const original = get('ios-out', 'hub-receipt-ios.json');
  const gate = get('gate-out', 'hub-receipt-gate.json');
  const plan = get('plan-out', 'hub-receipt-plan.json');
  need(release.test(original.hub_ref ?? '') && hex.test(original.policy ?? ''), 'original released hub/policy missing');
  const originalHub = releaseCommit(api, original.hub_ref);
  const references = originalRun.referenced_workflows?.filter(w => [`${HUB}/.github/workflows/mobile-deploy.yml@refs/tags/v1`, `${HUB}/.github/workflows/mobile-deploy.yml@refs/tags/${original.hub_ref}`].includes(w.path));
  need(references?.length === 1 && references[0].sha === originalHub, 'original run does not authenticate the original hub release');
  const policyBytes = remoteFile(api, originalHub, 'tools/ci/policy.json');
  need(hash(policyBytes) === original.policy, 'original pinned policy digest mismatch');
  const historicalPolicy = parse(policyBytes, 'original policy');
  // Older released schemas predate operational-only sections. Validate their
  // unchanged app/caller/deploy rules with today's strict parser, supplying only
  // those unrelated parser-required sections from the authenticated executor.
  // These defaults never become original policy bytes or an effect authority.
  need(['schema', 'bump', 'event', 'manifest_schema', 'apps', 'callers', 'runners', 'devices', 'delivery', 'mac', 'catch_up', 'queue'].every(k => k in historicalPolicy), 'incomplete historical deploy policy');
  const parserOnly = Object.fromEntries(['registry', 'signals', 'capacity', 'api'].filter(k => !(k in historicalPolicy)).map(k => [k, executing.policy[k]]));
  const policy = parsePolicy(JSON.stringify({ ...historicalPolicy, ...parserOnly }));
  const exactAttempt = receipt => receipt.repo === repo && String(receipt.run_id) === String(runId) && Number(receipt.run_attempt) === attempt && receipt.dry_run === false && receipt.hub_ref === original.hub_ref && receipt.policy === original.policy && receipt.dispatch_sha === originalRun.head_sha;
  need([original, gate, plan].every(exactAttempt) && [original.lane, gate.lane, plan.lane].join() === 'ios,gate,plan', 'original receipt attempt/source/policy conflict');
  // gate runs before plan spends the bump: buildReceipt uses GITHUB_SHA there,
  // and config.buildSha for plan and the downstream build lanes.
  need(gate.sha === originalRun.head_sha && sha.test(original.sha ?? '') && original.sha === plan.sha && plan.version === original.version && plan.outcome === 'success' && gate.outcome === 'success', 'blocked_legacy_evidence: original gate/plan/build source missing or conflicting');
  need(original.outcome === 'failure' && original.stage === 'deliver' && original.store?.status === 'failed' && /^hook ios\.store\.(upload|assign) failed/.test(original.reason ?? ''), 'original failure was not TestFlight upload/assignment');
  const app = policy.apps[repo];
  const currentApp = executing.policy.apps[repo];
  need(app?.ios && currentApp?.ios && app.slug === currentApp.slug && same(app.ios, currentApp.ios) && same(app.testflight ?? {}, currentApp.testflight ?? {}), 'original/current recovery policy target conflict');
  need(policy.callers.workflow === originalRun.path && executing.policy.callers.workflow === originalRun.path && policy.callers.manifest === executing.policy.callers.manifest, 'caller policy contract conflict');
  const callerSource = source(git, originalRun.head_sha, policy.callers.workflow);
  const caller = callerSource.bytes;
  const callerDigest = callerHash(caller.toString());
  need(policy.callers.accept.includes(callerDigest) && executing.policy.callers.accept.includes(callerDigest) && gate.gate?.caller === callerDigest, 'unaccepted original caller');
  const buildCaller = source(git, original.sha, policy.callers.workflow);
  need(buildCaller.bytes.equals(caller) && buildCaller.mode === callerSource.mode, 'caller changed between dispatch and original build');
  const manifestBytes = source(git, original.sha, policy.callers.manifest).bytes;
  const manifest = parseManifest(manifestBytes.toString());
  const store = manifest.ios?.store;
  need(store?.assign && manifest.project.slug === app.slug, 'original app store contract missing');
  const bundle = store.bundle ?? manifest.ios.bundle;
  const version = original.store.version;
  const build = String(original.store.build ?? '');
  const groups = app.testflight?.groups ?? ['Owner Testing'];
  need(bundle === (app.ios.store_bundle ?? app.ios.bundle) && /^\d+\.\d+\.\d+$/.test(version ?? '') && /^[1-9]\d*$/.test(build) && String(plan.build) === build && plan.ios_version === version, 'original store bundle/version/build conflict');
  need(!store.archive || store.archive !== manifest.ios.archive, 'store artifact must differ from device artifact');
  need(!files.includes('tools/ci/policy.json'), 'app policy cannot supply recovery authority');
  need(groups.length === 1 && same(original.store.groups, groups) && same(plan.testflight?.groups, groups), 'recovery supports exactly one original policy group');
  const exported = store.receipt ? get('ios-receipt', 'hub-receipt-ios-export.json') : null;
  if (exported) need(exactAttempt(exported) && exported.lane === 'ios-export' && exported.sha === original.sha && exported.outcome === 'success', 'mixed attempt/source store export');
  const evidence = new Map(archives['ios-out'].files);
  for (const [path, bytes] of archives['ios-receipt']?.files ?? []) { need(!evidence.has(path), 'ambiguous evidence path'); evidence.set(path, bytes); }
  const upload = uploadBinding({ original, exported, spec: manifest.ios, files: evidence, bundle, version, build });
  // Archives are authenticated evidence, not reviewed code. Expose only the
  // validated JSON receipt protocol, never arbitrary archive entries/modules.
  const inputEvidence = new Map();
  for (const path of ['hub-receipt-ios.json', ...(exported ? ['hub-receipt-ios-export.json', store.receipt] : []), ...(evidence.has('testflight-upload.json') ? ['testflight-upload.json'] : [])]) {
    need(validPath(path) && path.endsWith('.json'), 'adapter evidence must be JSON data');
    const bytes = evidence.get(path);
    const value = parse(bytes, path);
    need(value && typeof value === 'object' && !Array.isArray(value), 'adapter evidence must be a JSON object');
    inputEvidence.set(path, bytes);
  }
  // Reviewed revisions may carry tests, but never overlay them or product inputs.
  for (const path of [policy.callers.manifest, policy.callers.workflow]) need(source(git, reviewedSha, path).bytes.equals(source(git, original.sha, path).bytes), 'reviewed revision changes manifest/caller contract');
  const beforeFiles = new Map(sourceTree(git, original.sha).map(e => [e.path, e]));
  const afterFiles = new Map(sourceTree(git, reviewedSha).map(e => [e.path, e]));
  const changed = [...new Set([...beforeFiles.keys(), ...afterFiles.keys()])].filter(path => beforeFiles.get(path)?.oid !== afterFiles.get(path)?.oid || beforeFiles.get(path)?.mode !== afterFiles.get(path)?.mode);
  need(changed.every(p => files.includes(p) || /(?:\.test\.mjs|(?:^|\/)test(?:s|fixtures)?\/)/.test(p)), 'reviewed revision changes undeclared product/dependency inputs');
  need(!files.some(p => /\.test\.mjs$|(?:^|\/)tests?\//.test(p) || p === policy.callers.manifest), 'test/product inputs cannot be executable overlay');
  const dependencies = files.map(path => {
    const repaired = source(git, reviewedSha, path);
    let before = null;
    try { before = source(git, original.sha, path); } catch (error) { need(error.message === `absent source dependency ${path}` && changed.includes(path), 'unbound or nonregular original dependency'); }
    return { path, original_sha256: before ? hash(before.bytes) : null, original_mode: before?.mode ?? null, reviewed_sha256: hash(repaired.bytes), reviewed_mode: repaired.mode };
  });
  need(dependencies.some(d => d.original_sha256 !== d.reviewed_sha256 || d.original_mode !== d.reviewed_mode), 'no reviewed repair delta');
  need(source(git, original.sha, policy.callers.manifest).mode === source(git, reviewedSha, policy.callers.manifest).mode && source(git, originalRun.head_sha, policy.callers.workflow).mode === source(git, reviewedSha, policy.callers.workflow).mode, 'reviewed revision changes manifest/caller mode');
  const identity = { repo, run_id: String(runId), attempt, dispatch_sha: originalRun.head_sha, build_sha: original.sha, original_hub: { ref: original.hub_ref, commit: originalHub, policy_sha256: original.policy }, executing_hub: { ref: executing.ref, commit: executing.commit, policy_sha256: executing.policy_sha256 }, caller_sha256: callerDigest, manifest_sha256: hash(manifestBytes), tools_sha: reviewedSha, adapter, dependencies, hooks: { upload: store.upload, assign: store.assign, state: store.state ?? null }, version, build, bundle, groups, upload, archives: Object.fromEntries(Object.entries(archives).map(([name, a]) => [name, { id: a.id, sha256: a.sha256 }])), original_receipt_sha256: hash(archives['ios-out'].files.get('hub-receipt-ios.json')) };
  return { identity, evidence: inputEvidence, appDir, originalSha: original.sha, reviewedSha, files, adapter, git };
}

// Secretless Strategy adapter: emits only an evidence claim, never performs a
// provider call. No shell hooks, host HOME, credentials, network or subprocesses.
// The restricted /app view is original source + ONLY the reviewed ESM closure.
export function reviewedExecutor(binding) {
  const { originalSha, reviewedSha, files, adapter, evidence, identity, git = gitRead(binding.appDir) } = binding;
  const folder = mkdtempSync(join(tmpdir(), 'hub-tf-adapter-'));
  try {
    const code = join(folder, 'app');
    const input = join(folder, 'input');
    const listing = sourceTree(git, originalSha);
    need(listing.length > 0, 'empty original source tree');
    mkdirSync(code);
    for (const entry of listing) {
      need(['100644', '100755'].includes(entry.mode), 'original tree contains unsafe path/symlink/submodule escape');
      const path = entry.path;
      const bytes = object(git, 'blob', entry.oid);
      mkdirSync(dirname(join(code, path)), { recursive: true });
      writeFileSync(join(code, path), bytes, { mode: entry.mode === '100755' ? 0o500 : 0o400 });
    }
    mkdirSync(join(input, 'ios'), { recursive: true });
    for (const path of files) {
      const item = source(git, reviewedSha, path);
      const declared = identity.dependencies.find(d => d.path === path);
      need(hash(item.bytes) === declared.reviewed_sha256 && item.mode === declared.reviewed_mode, 'reviewed executable bytes changed after binding');
      // Read the original too: a replaced/missing original cannot be ignored.
      if (declared.original_sha256) need(hash(source(git, originalSha, path).bytes) === declared.original_sha256, 'original dependency changed');
      mkdirSync(dirname(join(code, path)), { recursive: true });
      rmSync(join(code, path), { force: true });
      writeFileSync(join(code, path), item.bytes, { mode: item.mode === '100755' ? 0o500 : 0o400 });
    }
    for (const [path, bytes] of evidence) {
      need(validPath(path), 'unsafe evidence path');
      mkdirSync(dirname(join(input, 'ios', path)), { recursive: true });
      writeFileSync(join(input, 'ios', path), bytes, { mode: 0o400 });
    }
    const node = realpathSync(process.execPath);
    const args = ['--die-with-parent', '--unshare-all', '--new-session', '--clearenv'];
    // Runtime libraries only. No /home, /run, host /tmp, sockets or credentials.
    for (const path of ['/usr', '/lib', '/lib64']) if (existsSync(path)) args.push('--ro-bind', path, path);
    if (!node.startsWith('/usr/')) args.push('--ro-bind', dirname(node), dirname(node));
    args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/app', '--ro-bind', code, '/app', '--dir', '/evidence', '--ro-bind', input, '/evidence', '--chdir', '/app');
    for (const [key, value] of Object.entries({ HUB_OUT: '/evidence', HUB_VERSION: identity.version, HUB_IOS_VERSION: identity.version, HUB_IOS_BUILD: identity.build, HUB_TESTFLIGHT_GROUPS: identity.groups.join(','), HUB_RECOVERY_ARTIFACT_SHA256: identity.upload.artifact.sha256 })) args.push('--setenv', key, value);
    const guard = join(folder, 'module-guard.mjs');
    // This is a narrow reviewed-adapter protocol, not a general JavaScript
    // security sandbox. Only data reads and pure path/URL helpers are needed.
    // Resolution hooks alone cannot fence builtins: process.getBuiltinModule,
    // binding and VM contexts bypass them (and VM ignores V8's string flag).
    writeFileSync(guard, `import {registerHooks} from 'node:module';
const allowed=new Set(${JSON.stringify(files.map(path => `file:///app/${path}`))});
const builtins=new Set(['node:fs','node:path','node:url']);
const check=url=>{if(!allowed.has(url)&&!builtins.has(url))throw Error('undeclared adapter module or builtin');};
const env=Object.freeze({...process.env});
const view=Object.freeze(Object.assign(Object.create(null),{env}));
Object.defineProperty(globalThis,'process',{value:view,writable:false,configurable:false});
const log=console.log.bind(console);
Object.defineProperty(globalThis,'console',{value:Object.freeze({log}),writable:false,configurable:false});
Object.defineProperty(globalThis,'WebAssembly',{value:undefined,writable:false,configurable:false});
registerHooks({resolve(specifier,context,next){const result=next(specifier,context);check(result.url);return result;},load(url,context,next){check(url);return next(url,context);}});`, { mode: 0o400 });
    args.push('--ro-bind', guard, '/module-guard.mjs');
    const permissions = files.map(path => `--allow-fs-read=/app/${path}`);
    args.push('--', node, '--permission', '--disallow-code-generation-from-strings', '--allow-fs-read=/module-guard.mjs', '--import=/module-guard.mjs', ...permissions, ...[...evidence.keys()].map(path => `--allow-fs-read=/evidence/ios/${path}`), `/app/${adapter}`);
    const claim = parse(run('bwrap', args, { timeout: 30_000, maxBuffer: 1024 * 1024 }), 'offline recovery adapter');
    const expected = { schema: 1, bundle: identity.bundle, version: identity.version, build: identity.build, artifact_sha256: identity.upload.artifact.sha256, groups: identity.groups };
    need(same(Object.keys(claim).sort(), Object.keys(expected).sort()) && Object.keys(expected).every(k => same(claim[k], expected[k])), 'reviewed adapter conflicts with original evidence');
    return claim;
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

// This transport deliberately has no retry: a POST error may have applied.
export function appleTransport({ fetchImpl = fetch, read = opRead } = {}) {
  let credentials;
  return async (method, path, body) => {
    need(['GET', 'POST'].includes(method) && path.startsWith('/v1/'), 'unexpected Apple operation');
    credentials ??= Object.fromEntries(Object.entries(keyRefs.manager).map(([k, ref]) => [k, read(ref).trim()]));
    const response = await fetchImpl(`https://api.appstoreconnect.apple.com${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token(credentials)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    need(response.ok, `Apple ${method} failed (${response.status})`);
    return response.status === 204 ? null : response.json();
  };
}
const providerId = id => typeof id === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(id);
const resourceId = (data, type, id = data?.id) => data && !Array.isArray(data) && data.type === type && providerId(data.id) && data.id === id;
export function appleAssignment({ request = appleTransport() } = {}) {
  const list = async path => {
    const response = await request('GET', path);
    need(Array.isArray(response?.data) && !response.links?.next && response.data.length <= 200, 'unknown: incomplete Apple collection');
    return response;
  };
  const one = (array, label) => { need(array.length === 1 && providerId(array[0]?.id), `unknown: missing/ambiguous Apple ${label}`); return array[0]; };
  return {
    async read(target) {
      const apps = await list(`/v1/apps?filter[bundleId]=${encodeURIComponent(target.bundle)}&limit=200`);
      const app = one(apps.data, 'app');
      need(app.type === 'apps' && app.attributes?.bundleId === target.bundle, 'unknown: Apple app bundle conflict');
      const builds = await list(`/v1/builds?filter[app]=${app.id}&filter[version]=${target.build}&include=preReleaseVersion,app&limit=200`);
      need(builds.data.every(b => resourceId(b, 'builds') && resourceId(b.relationships?.app?.data, 'apps', app.id) && resourceId(b.relationships?.preReleaseVersion?.data, 'preReleaseVersions')), 'unknown: conflicting Apple build relationship identity');
      const matches = builds.data.filter(b => b.attributes?.version === target.build && (builds.included ?? []).some(t => resourceId(t, 'preReleaseVersions', b.relationships.preReleaseVersion.data.id) && t.attributes?.version === target.version && t.attributes.platform === 'IOS'));
      const build = one(matches, 'exact app/build/marketing version');
      const trainId = build.relationships.preReleaseVersion.data.id;
      const train = one((builds.included ?? []).filter(t => t.id === trainId && t.type === 'preReleaseVersions'), 'marketing version');
      need(build.attributes?.version === target.build && build.attributes.processingState === 'VALID' && build.attributes.expired === false && train.attributes?.version === target.version && train.attributes.platform === 'IOS', 'unknown: Apple build identity/eligibility conflict');
      const groups = await list(`/v1/apps/${app.id}/betaGroups?include=app&limit=200`);
      const group = one(groups.data.filter(g => g.attributes?.name === target.groups[0]), 'group');
      need(group.type === 'betaGroups' && group.attributes.isInternalGroup === true && resourceId(group.relationships?.app?.data, 'apps', app.id), 'unknown: Apple group is not internal to this app');
      const members = await list(`/v1/betaGroups/${group.id}/relationships/builds?limit=200`);
      need(members.data.every(m => m.type === 'builds' && providerId(m.id)) && new Set(members.data.map(m => m.id)).size === members.data.length, 'unknown: malformed Apple membership');
      return { app_id: app.id, bundle: target.bundle, build_id: build.id, version: target.version, build: target.build, group_id: group.id, group: target.groups[0], internal: true, assigned: members.data.some(m => m.id === build.id) };
    },
    async assign(before) {
      need(providerId(before?.group_id) && providerId(before?.build_id) && before.internal === true && before.assigned === false, 'invalid assignment identity');
      return request('POST', `/v1/betaGroups/${before.group_id}/relationships/builds`, { data: [{ type: 'builds', id: before.build_id }] });
    },
  };
}

function durableRecord(path, value) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
  const dir = openSync(dirname(path), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
function history(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entries = readdirSync(dir).sort();
  const records = [];
  let previous = null;
  for (const name of entries) {
    need(/^\d{6}-[0-9a-f-]+\.json$/.test(name) && lstatSync(join(dir, name)).isFile() && !lstatSync(join(dir, name)).isSymbolicLink(), 'unreadable recovery history');
    const bytes = readFileSync(join(dir, name));
    const record = parse(bytes, 'recovery history');
    need(record.sequence === records.length + 1 && record.previous_sha256 === previous, 'broken recovery receipt chain');
    records.push(record); previous = hash(bytes);
  }
  return { records, previous };
}
const targetOf = read => { const { assigned: _, ...target } = read; return target; };
const validateRead = (answer, identity) => {
  need(answer && providerId(answer.app_id) && providerId(answer.build_id) && providerId(answer.group_id) && answer.bundle === identity.bundle && answer.version === identity.version && answer.build === identity.build && answer.group === identity.groups[0] && answer.internal === true && typeof answer.assigned === 'boolean', 'unknown: invalid exact provider read');
  return answer;
};

export async function recoverTestflight(request, { gh, git, hubRoot, env = process.env, adapterExecutor = reviewedExecutor, provider = appleAssignment(), checkpoint = () => {}, log = console.log } = {}) {
  const bound = bindRecovery(request, { gh, git, hubRoot, env });
  const { identity } = bound;
  adapterExecutor(bound); // Offline validation happens before any provider read.
  // Fixed shared authority, independent of receipt export directory, artifact ID,
  // app repair SHA, HOME and provider answer. Deploy identity is never replaced.
  const delivery = hash(`${identity.repo}\0${identity.run_id}\0${identity.attempt}`);
  const canonical = join(lockDir(env), 'testflight-recovery', delivery);
  if (request.receiptDir) {
    need(isAbsolute(request.receiptDir), 'receipt export path must be absolute');
    mkdirSync(request.receiptDir, { recursive: true });
    const path = realpathSync(request.receiptDir);
    need(!path.startsWith(realpathSync(request.appDir) + '/') && path !== realpathSync(request.appDir), 'receipt export cannot modify app source');
    need(Object.values(request.artifacts).every(a => { const original = realpathSync(a.archive); return original !== path && !original.startsWith(path + '/'); }), 'receipt export must be separate from original archive storage');
  }
  return withLock(`tf-recovery-${delivery}`, async () => {
    const chain = history(canonical);
    const operation = randomUUID();
    const append = (phase, fields = {}) => {
      const record = { schema: 2, sequence: chain.records.length + 1, operation_id: operation, previous_sha256: chain.previous, original_outcome: 'failure', phase, binding: identity, ...fields };
      const name = `${String(record.sequence).padStart(6, '0')}-${randomUUID()}.json`;
      const path = join(canonical, name);
      durableRecord(path, record);
      chain.records.push(record); chain.previous = hash(readFileSync(path));
      if (request.receiptDir) {
        // Export copies are not replay authority. Never overwrite, even there.
        durableRecord(join(request.receiptDir, `${delivery}-${name}`), record);
      }
      return path;
    };
    const originalBinding = chain.records[0]?.binding;
    if (originalBinding) need(originalBinding.build_sha === identity.build_sha && originalBinding.original_receipt_sha256 === identity.original_receipt_sha256 && originalBinding.bundle === identity.bundle && originalBinding.version === identity.version && originalBinding.build === identity.build && same(originalBinding.groups, identity.groups) && originalBinding.upload.artifact.sha256 === identity.upload.artifact.sha256, 'replay conflicts with immutable original delivery');
    let before;
    try { before = validateRead(await provider.read(identity), identity); }
    catch { return { outcome: 'unknown', receipt: append('unknown', { reason: 'provider precheck unreadable or conflicting; zero writes' }) }; }
    const priorTarget = chain.records.find(r => r.before)?.before;
    if (priorTarget) need(same(targetOf(priorTarget), targetOf(before)), 'provider target changed since original recovery observation');
    const pastIntent = chain.records.find(r => r.phase === 'intent');
    if (before.assigned) return { outcome: 'already_assigned', receipt: append(pastIntent ? 'reconciled_assigned' : 'already_assigned', { before }) };
    // At-most-once even when the process died before the call. An absent read
    // cannot prove an earlier request will not complete later. No blind retry.
    if (pastIntent || chain.records.some(r => r.before?.assigned)) return { outcome: 'unknown', receipt: append('reconciled_absent', { before, reason: 'prior intent or verified assignment; no automatic second write' }) };
    append('intent', { before });
    checkpoint('after_intent');
    try { await provider.assign(before); }
    catch { return { outcome: 'unknown', receipt: append('unknown', { before, reason: 'assignment response uncertain; reconcile on restart' }) }; }
    checkpoint('after_effect');
    let after;
    try {
      after = validateRead(await provider.read(identity), identity);
      need(same(targetOf(before), targetOf(after)) && after.assigned, 'unconfirmed assignment');
    } catch { return { outcome: 'unknown', receipt: append('unknown', { before, reason: 'postreadback unconfirmed; reconcile on restart' }) }; }
    const receipt = append('assigned', { before, after });
    log(`HUB_TESTFLIGHT_RECOVERED ${identity.repo} ${identity.run_id}/${identity.attempt} ${identity.version} (${identity.build})`);
    return { outcome: 'assigned', receipt };
  }, { env, log, timeoutMs: 30_000, pollMs: 20, staleMs: Infinity });
}
