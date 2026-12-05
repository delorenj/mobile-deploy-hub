import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverTestflight } from './recovery.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { callerHash, templateFile } from './lib/caller.mjs';
import { hermetic } from './test-fixtures.mjs';

hermetic();
const hash = data => createHash('sha256').update(data).digest('hex');
const repo = 'delorenj/tower-of-lost-things';
const sourceSha = 'a'.repeat(40);
const reviewedSha = 'b'.repeat(40);
const { policy, sha256: policyHash } = loadPolicy();
const caller = readFileSync(templateFile, 'utf8');
const manifest = JSON.stringify({
  schema: 2, project: { slug: 'tower-of-lost-things', name: 'Tower of Lost Things' },
  version: { read: 'node tools/version.mjs read', bump: 'node tools/version.mjs bump' },
  ios: { bundle: policy.apps[repo].ios.bundle, device: 'true', device_artifact: 'App.xcarchive',
    store: { build: 'true', artifact: 'store.ipa', upload: 'node tools/store.mjs upload',
      assign: 'node tools/store.mjs assign', state: 'node tools/store.mjs state', signer_sha1: 'A'.repeat(40) } },
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'hub-tf-recovery-'));
  const evidenceDir = join(root, 'evidence');
  const receiptDir = join(root, 'receipts');
  const appDir = join(root, 'app');
  mkdirSync(evidenceDir);
  mkdirSync(appDir);
  const archive = join(root, 'ios-out.zip');
  const gateArchive = join(root, 'gate-out.zip');
  const planArchive = join(root, 'plan-out.zip');
  const original = {
    repo, run_id: '123', run_attempt: '1', hub_ref: 'v1.2.66', policy: policyHash,
    dry_run: false, dispatch_sha: sourceSha, sha: sourceSha,
  };
  const upload = JSON.stringify({ version: '1.2.3', build: '55', bundle: policy.apps[repo].ios.bundle, artifact_sha256: 'c'.repeat(64) });
  writeFileSync(join(evidenceDir, 'testflight-upload.json'), upload);
  const ios = { ...original, lane: 'ios', version: '1.2.3', outcome: 'failure', stage: 'deliver',
    reason: 'hook ios.store.assign failed (exit 1)',
    store: { status: 'failed', uploaded: 'run', version: '1.2.3', build: '55', groups: ['Owner Testing'], receipt_sha256: hash(upload) },
    store_ipa: { name: 'store.ipa', sha256: 'c'.repeat(64) } };
  const gate = { ...original, lane: 'gate', gate: { caller: callerHash(caller) } };
  const plan = { ...original, lane: 'plan', version: '1.2.3', testflight: { groups: ['Owner Testing'] } };
  const write = (name, data) => writeFileSync(join(evidenceDir, `hub-receipt-${name}.json`), JSON.stringify(data));
  write('ios', ios); write('gate', gate); write('plan', plan);
  execFileSync('zip', ['-q', archive, 'hub-receipt-ios.json', 'testflight-upload.json'], { cwd: evidenceDir });
  execFileSync('zip', ['-q', gateArchive, 'hub-receipt-gate.json'], { cwd: evidenceDir });
  execFileSync('zip', ['-q', planArchive, 'hub-receipt-plan.json'], { cwd: evidenceDir });
  const run = { id: 123, repository: { full_name: repo }, status: 'completed', conclusion: 'failure', run_attempt: 1, event: 'workflow_dispatch', head_sha: sourceSha };
  const artifact = { id: 456, workflow_run: { id: 123 }, name: 'ios-out', expired: false, digest: `sha256:${hash(readFileSync(archive))}` };
  const gateArtifact = { id: 457, workflow_run: { id: 123 }, name: 'gate-out', expired: false, digest: `sha256:${hash(readFileSync(gateArchive))}` };
  const planArtifact = { id: 458, workflow_run: { id: 123 }, name: 'plan-out', expired: false, digest: `sha256:${hash(readFileSync(planArchive))}` };
  const calls = [];
  const gh = args => {
    calls.push(['gh', ...args]);
    return JSON.stringify(args[1].endsWith('/artifacts/456') ? artifact : args[1].endsWith('/artifacts/457') ? gateArtifact : args[1].endsWith('/artifacts/458') ? planArtifact : run);
  };
  const git = args => {
    calls.push(['git', ...args]);
    if (args[0] === 'merge-base') return '';
    if (args[0] === 'diff') return 'tools/store.mjs\n';
    if (args[0] === 'show') {
      const path = args[1].split(':')[1];
      if (path === policy.callers.workflow) return caller;
      if (path === policy.callers.manifest) return manifest;
      if (path === 'tools/store.mjs') return args[1].startsWith(reviewedSha) ? 'reviewed state/assign' : 'old state/assign';
    }
    throw new Error(`unexpected git read ${args}`);
  };
  const arguments_ = { repo, runId: '123', attempt: 1, artifactId: 456, reviewedSha, files: ['tools/store.mjs'], appDir, evidenceDir, receiptDir, artifactArchive: archive, evidenceArtifacts: { 'gate-out': { id: 457, archive: gateArchive }, 'plan-out': { id: 458, archive: planArchive } }, gh, git, log: () => {} };
  return { root, archive, evidenceDir, receiptDir, original, ios, run, artifact, gateArtifact, planArtifact, calls, arguments_, write,
    cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('a failed assignment recovers only the exact Apple build and original internal group; failed run stays failed', async () => {
  const f = fixture();
  const calls = [];
  try {
    const state = ({ command, revision, env }) => {
      calls.push(['state', command, revision, env.HUB_TESTFLIGHT_GROUPS]);
      return JSON.stringify({ present: true, version: '1.2.3', build: '55', state: 'VALID' });
    };
    const assign = ({ command, revision }) => calls.push(['assign', command, revision]);
    const result = await recoverTestflight({ ...f.arguments_, state, assign });
    assert.equal(result.outcome, 'assigned');
    assert.deepEqual(calls, [['state', 'node tools/store.mjs state', reviewedSha, 'Owner Testing'], ['assign', 'node tools/store.mjs assign', reviewedSha]]);
    const receipt = JSON.parse(readFileSync(result.receipt, 'utf8'));
    assert.equal(receipt.original_outcome, 'failure');
    assert.equal(receipt.recovery_outcome, 'assigned');
    assert.equal(receipt.tools_sha, reviewedSha);
    assert.equal(receipt.policy_sha256, policyHash);
    assert.deepEqual(receipt.dependencies.map(d => d.path), ['tools/store.mjs']);
    assert.equal(JSON.parse(readFileSync(join(f.evidenceDir, 'hub-receipt-ios.json'), 'utf8')).outcome, 'failure');
    await assert.rejects(recoverTestflight({ ...f.arguments_, state, assign }), /EEXIST/, 'no replay of same recovery receipt');
  } finally { f.cleanup(); }
});

test('an upload that may have reached Apple fails closed without positive state; no second upload', async () => {
  const f = fixture();
  let assigned = 0;
  try {
    f.ios.reason = 'hook ios.store.upload failed (exit 1)'; f.ios.store.uploaded = null;
    f.write('ios', f.ios);
    rmSync(f.archive);
    execFileSync('zip', ['-q', f.archive, 'hub-receipt-ios.json', 'testflight-upload.json'], { cwd: f.evidenceDir });
    f.artifact.digest = `sha256:${hash(readFileSync(f.archive))}`;
    const result = await recoverTestflight({ ...f.arguments_, state: () => JSON.stringify({ present: false }), assign: () => assigned++ });
    assert.equal(result.outcome, 'failed');
    assert.equal(assigned, 0);
    const receipt = JSON.parse(readFileSync(result.receipt, 'utf8'));
    assert.equal(receipt.assignment, 'not_attempted');
    assert.match(receipt.reason, /Apple does not confirm/);
    assert.equal(JSON.parse(readFileSync(join(f.evidenceDir, 'hub-receipt-ios.json'), 'utf8')).outcome, 'failure');
  } finally { f.cleanup(); }
});

test('tampered run, caller, policy, artifact and dependency boundaries refuse before any hook', async () => {
  for (const [label, mutate, error] of [
    ['wrong attempt', f => { f.arguments_.attempt = 2; }, /attempt|receipt|original run/],
    ['wrong run', f => { f.run.id = 124; }, /original run/],
    ['green run', f => { f.run.conclusion = 'success'; }, /failed/],
    ['foreign artifact', f => { f.artifact.workflow_run.id = 999; }, /artifact/],
    ['corrupt zip', f => { writeFileSync(f.archive, 'changed'); }, /archive differs/],
    ['caller mismatch', f => { f.write('gate', { ...f.original, gate: { caller: '0'.repeat(64) } }); }, /caller|authenticated .*artifact/],
    ['policy mismatch', f => { f.write('ios', { ...f.ios, policy: '0'.repeat(64) }); }, /policy|authenticated .*artifact/],
    ['missing dependency', f => { f.arguments_.files = ['tools/unrelated.mjs']; }, /dependency/],
    ['changed manifest', f => { const git = f.arguments_.git; f.arguments_.git = args => args[1] === `${reviewedSha}:${policy.callers.manifest}` ? '{}' : git(args); }, /manifest/],
    ['wrong apple upload evidence', f => { writeFileSync(join(f.evidenceDir, 'testflight-upload.json'), '{}'); }, /upload evidence|authenticated .*artifact/],
    ['wrong internal group', f => { f.ios.store.groups = ['Client Review']; f.write('ios', f.ios); }, /groups|authenticated .*artifact/],
    ['not a released hub', f => { f.ios.hub_ref = 'main'; f.write('ios', f.ios); }, /receipt|released|authenticated .*artifact/],
  ]) {
    const f = fixture();
    let touched = 0;
    try {
      mutate(f);
      await assert.rejects(recoverTestflight({ ...f.arguments_, state: () => { touched++; return ''; }, assign: () => touched++ }), error, label);
      assert.equal(touched, 0, label);
    } finally { f.cleanup(); }
  }
});

test('assignment failures leave immutable failure receipt and do not rewrite the original attempt', async () => {
  const f = fixture();
  try {
    const result = await recoverTestflight({ ...f.arguments_, state: () => JSON.stringify({ present: true, version: '1.2.3', build: '55' }), assign: () => { throw new Error('Apple rejected assignment'); } });
    assert.equal(result.outcome, 'failed');
    const receipt = JSON.parse(readFileSync(result.receipt, 'utf8'));
    assert.equal(receipt.assignment, 'started');
    assert.equal(receipt.reason, 'Apple rejected assignment');
    assert.equal(JSON.parse(readFileSync(join(f.evidenceDir, 'hub-receipt-ios.json'))).outcome, 'failure');
  } finally { f.cleanup(); }
});
