import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { saveRecovery, readRecovery, snapshotRecovery } from './lib/handoff-recovery.mjs';

const env = { GITHUB_REPOSITORY: 'owner/app', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'a'.repeat(40), HUB_REF: 'v1.2.98' };
const config = { buildSha: 'b'.repeat(40), version: '1.2.3', dryRun: false, testflight: true };
const hash = value => createHash('sha256').update(value).digest('hex');
const receiptFor = (content, attempt = '1') => ({ lane: 'ios-export', outcome: 'success', repo: env.GITHUB_REPOSITORY, run_id: env.GITHUB_RUN_ID, run_attempt: attempt, dispatch_sha: env.GITHUB_SHA, sha: config.buildSha, hub_ref: env.HUB_REF, version: config.version, dry_run: false, artifacts: Object.entries(content).map(([name, value]) => ({ name, sha256: hash(value) })) });

test('prototype retains exact files only when an independent export receipt agrees', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-recovery-'));
  try {
    const out = join(root, 'out'); mkdirSync(out);
    const content = { 'device.tgz': 'device', 'store.tgz': 'store', 'device.json': '{"ok":true}' };
    for (const [name, value] of Object.entries(content)) writeFileSync(join(out, name), value);
    const files = Object.keys(content); const receipt = receiptFor(content); const recovery = join(root, 'recovery');
    const args = { root: recovery, env, config, out, files, receipt };
    const first = await saveRecovery(args);
    assert.deepEqual(first, await saveRecovery(args));
    assert.deepEqual((await readRecovery(args)).files, first.files);
    assert.equal(readFileSync(join(recovery, 'owner-app/123/1/device.tgz'), 'utf8'), 'device');
    await assert.rejects(readRecovery({ ...args, receipt: undefined }), /attempt/);
    await assert.rejects(readRecovery({ ...args, config: { ...config, buildSha: 'c'.repeat(40) } }), /identity/);
    writeFileSync(join(out, 'device.tgz'), 'different');
    await assert.rejects(saveRecovery(args), /digest mismatch/);
    writeFileSync(join(recovery, 'owner-app/123/1/device.tgz'), 'tampered');
    await assert.rejects(readRecovery(args), /digest mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a forged manifest cannot override an independent receipt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-recovery-'));
  try {
    const out = join(root, 'out'); mkdirSync(out); writeFileSync(join(out, 'device.tgz'), 'original');
    const args = { root: join(root, 'recovery'), env, config, out, files: ['device.tgz'], receipt: receiptFor({ 'device.tgz': 'original' }) };
    await saveRecovery(args);
    const dir = join(args.root, 'owner-app/123/1');
    writeFileSync(join(dir, 'device.tgz'), 'forged');
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    manifest.files[0].sha256 = hash('forged');
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    await assert.rejects(readRecovery(args), /digest mismatch/);
    await assert.rejects(saveRecovery({ ...args, files: ['../escape'] }), /name/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('prototype snapshot selects carried producer bytes and rejects tampering', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-recovery-snapshot-'));
  try {
    const out = join(root, 'out'); mkdirSync(out);
    writeFileSync(join(out, 'device.tgz'), 'exact-export');
    const receipt = receiptFor({ 'device.tgz': 'exact-export' });
    const args = { root: join(root, 'recovery'), env, config, out, files: ['device.tgz'], receipt };
    await saveRecovery(args);
    const result = await snapshotRecovery({ ...args, env: { ...env, GITHUB_RUN_ATTEMPT: '2' }, scratch: root });
    assert.equal(result.attempt, 1);
    assert.equal(readFileSync(join(result.dir, 'device.tgz'), 'utf8'), 'exact-export');
    writeFileSync(join(args.root, 'owner-app/123/1/device.tgz'), 'tampered');
    assert.equal(readFileSync(join(result.dir, 'device.tgz'), 'utf8'), 'exact-export');
    await assert.rejects(snapshotRecovery({ ...args, scratch: root }), /digest mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('producer attempts are separate and carried-forward receipts select only their own exact bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-recovery-attempt-'));
  try {
    const out = join(root, 'out'); mkdirSync(out);
    const first = receiptFor({ 'device.tgz': 'first' }, '1');
    const second = receiptFor({ 'device.tgz': 'second' }, '2');
    const args = { root: join(root, 'recovery'), env, config, out, files: ['device.tgz'], receipt: first };
    writeFileSync(join(out, 'device.tgz'), 'first');
    await saveRecovery(args);
    writeFileSync(join(out, 'device.tgz'), 'second');
    const rerun = { ...env, GITHUB_RUN_ATTEMPT: '2' };
    await saveRecovery({ ...args, env: rerun, receipt: second });
    assert.equal((await readRecovery({ ...args, env: rerun })).identity.attempt, 1);
    assert.equal((await readRecovery({ ...args, env: rerun, receipt: second })).identity.attempt, 2);
    assert.equal(readFileSync(join(args.root, 'owner-app/123/1/device.tgz'), 'utf8'), 'first');
    assert.equal(readFileSync(join(args.root, 'owner-app/123/2/device.tgz'), 'utf8'), 'second');
    await assert.rejects(readRecovery({ ...args, receipt: second }), /attempt/);
    await assert.rejects(saveRecovery({ ...args, env: rerun }), /current producer/);
    await assert.rejects(readRecovery({ ...args, env: rerun, receipt: { ...first, run_attempt: '2' } }), /digest mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
