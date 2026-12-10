import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hermetic } from '../ci/test-fixtures.mjs';
import { advisory, main, upstream, verifyUpstream } from './adapter.mjs';
import { declarations, inventoryLane, sha256, snapshot } from './inventory.mjs';
import { cleanEnv, parseReport, runIsolated, sanitizedStream } from './sandbox.mjs';
hermetic();
const scratch = mkdtempSync(join(tmpdir(), 'compliance-tests-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
let seq = 0;
function fixture(files) {
  const root = join(scratch, String(++seq)); mkdirSync(root);
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); }
  return root;
}
const native = { 'Info.plist': '<plist><dict/></plist>', 'Main.swift': 'import UIKit' };
const report = (critical = 0, high = 0, medium = 0, platform = 'ios') => `${critical ? '  [CRITICAL] APPLE-CAMERA\n' : ''}${high ? ' [HIGH] APPLE-EXPORT\n' : ''}${medium ? '[MEDIUM] MANUAL-READINESS\n' : ''}Summary. critical=${critical} high=${high} medium=${medium}\nCoverage. complete ios=${platform === 'ios' ? 1 : 0} android=${platform === 'android' ? 1 : 0} web=0`;
const result = (text, exit_code = 0) => ({ stdout: text, stderr: '', exit_code, failure: null });

test('current policy defines every app/lane; mappings cannot hide future apps', () => {
  const ds = declarations();
  const policy = JSON.parse(readFileSync(new URL('../ci/policy.json', import.meta.url)));
  assert.deepEqual(ds.map(d => [d.repo, d.platform]), Object.entries(policy.apps).flatMap(([repo, a]) => a.lanes.map(p => [repo, p])));
  assert.equal(ds.length, 11);
  for (const d of ds) { assert.ok(d.source); assert.ok(d.roots.length); }
  assert.equal(declarations({ apps: { 'a/new': { lanes: ['ios'] } } }, {})[0].source, null);
});

test('positive native coverage is independent of CLEAR, web or framework metadata', () => {
  for (const files of [{ 'index.html': '<html/>' }, { 'project.godot': '[application]' }, { 'src-tauri/tauri.conf.json': '{}' }, { 'package.json': '{"expo":"*"}' }]) {
    const inv = snapshot(fixture(files));
    assert.equal(inv.coverage, 'uninspected');
    assert.equal(parseReport(result('CLEAR.\nSummary. critical=0 high=0 medium=0\nCoverage. complete ios=0 android=0 web=1'), 'ios', inv.coverage).status, 'unknown');
  }
  assert.equal(snapshot(fixture(native)).coverage, 'native_candidate');
});

test('pruned builds, missing generated/iOS paths and omitted Objective-C++ stay uninspected', () => {
  const root = fixture({ 'build/Info.plist': '<plist/>', 'build/Main.swift': 'import UIKit' });
  assert.equal(snapshot(root).coverage, 'uninspected');
  assert.ok(snapshot(root).gaps.includes('pruned_directory'));
  const android = fixture({ 'android/AndroidManifest.xml': '<manifest/>', 'android/Main.kt': 'package example' });
  const dec = { roots: ['ios'], platform: 'ios' };
  assert.equal(inventoryLane(android, dec).coverage, 'uninspected');
  assert.equal(parseReport(result(report(0, 0, 0, 'android')), 'ios', 'native_candidate').status, 'unknown');
  const objc = snapshot(fixture({ ...native, 'Camera.mm': 'AVCaptureDevice' }));
  assert.equal(objc.coverage, 'uninspected'); assert.ok(objc.gaps.includes('unsupported_source_type'));
  const emptyNative = snapshot(fixture({ 'Info.plist': '<plist/>' })); assert.equal(emptyNative.coverage, 'uninspected');
});

test('read errors, symlinks, credentials and oversized inputs cannot be positive coverage', () => {
  const root = fixture({ ...native, '.env': 'DUMMY=not-a-real-credential', 'private-key.json': '{}', 'huge.swift': 'x'.repeat(2 * 1024 * 1024 + 1) });
  chmodSync(join(root, 'Main.swift'), 0o000);
  symlinkSync('/etc/passwd', join(root, 'Escape.swift'));
  const inv = snapshot(root);
  assert.equal(inv.coverage, 'uninspected');
  assert.ok(inv.gaps.includes('unreadable_or_changed_input'));
  assert.ok(inv.gaps.includes('symlink_not_followed'));
  assert.ok(!inv.files.some(f => /env|private-key/.test(f.path)));
});

test('native critical/advisory findings remain advisory, with readiness always unknown', () => {
  assert.equal(parseReport(result(report(1), 2), 'ios', 'native_candidate').status, 'findings');
  const advisory = parseReport(result(report(0, 1, 1)), 'ios', 'native_candidate');
  assert.equal(advisory.status, 'findings'); assert.equal(advisory.findings.length, 2);
  assert.equal(advisory.readiness, 'unknown'); assert.equal(advisory.store_applicability, 'unknown');
  assert.equal(parseReport(result(report()), 'ios', 'native_candidate').status, 'no_findings');
});

test('missing/fail/stale unrelated readiness cannot become an upload authorization', () => {
  for (const extra of ['', '\nManual checks. Not attested.', '\nManual checks. pass stale build=unrelated']) {
    assert.equal(parseReport(result(report() + extra), 'ios', 'native_candidate').readiness, 'unknown');
  }
  const fail = parseReport(result(report(1).replace('APPLE-CAMERA', 'MANUAL-READINESS-FAIL'), 2), 'ios', 'native_candidate');
  assert.equal(fail.status, 'findings'); assert.equal(fail.readiness, 'unknown');
});

test('malformed, duplicate, incomplete, inconsistent, timeout and tool failures are unknown', () => {
  for (const r of [result('CLEAR.'), result(report() + '\n' + report()), result(report().replace('complete', 'incomplete')), result(report(1)), result(report(), 1), { ...result(report()), failure: 'timeout' }, { ...result(report()), failure: 'output_limit' }]) {
    assert.equal(parseReport(r, 'ios', 'native_candidate').status, 'unknown');
  }
  assert.equal(parseReport(result(report(0, 0, 1).replace('MANUAL-READINESS', 'APPLE-MANIFEST-VALIDATOR-UNAVAILABLE')), 'ios', 'native_candidate').reason, 'dependency_or_input_unavailable');
});

test('helper/data missing or modified refuses the exact immutable upstream closure', () => {
  assert.equal(upstream.revision, 'ad76746e6304a7f623ecd50dbf9da91117a7d6f7');
  assert.equal(upstream.version_label, '2.5.1'); assert.equal(upstream.license_hold, true);
  assert.ok(upstream.files['scripts/validate-privacy-manifest.py']);
  assert.ok(upstream.files['data/regulatory-deadlines.json']);
  const empty = fixture({});
  assert.equal(verifyUpstream(empty).reason, 'upstream_dependency_missing');
  const changed = fixture({ 'agent-os/hooks/app-store-compliance-guard.sh': '# changed' });
  assert.equal(verifyUpstream(changed).reason, 'upstream_hash_mismatch');
});

test('license hold cannot be overridden by environment or runtime options; every receipt is non-blocking', async () => {
  process.env.APP_STORE_GUARD_OK = '1'; process.env.APP_STORE_GUARD_REQUIRE_READINESS = '0'; process.env.APP_STORE_GUARD_BLOCK_UNCHECKED = '0'; process.env.COMPLIANCE_LICENSE_ACCEPTED = '1';
  const root = fixture({ 'app/src/main/AndroidManifest.xml': '<manifest/>', 'app/src/main/Main.kt': 'package example' });
  const r = await advisory({ repo: 'delorenj/shortwave', platform: 'android', checkout: root });
  assert.equal(r.reason, 'license_hold'); assert.equal(r.status, 'unknown'); assert.equal(r.execution.exit_code, null);
  assert.deepEqual(r.effect, { blocks_build: false, uploads: false, versions: false, compliance_state_changed: false });
  assert.equal(r.inventory.coverage, 'uninspected');
  assert.ok(r.inventory.gaps.includes('missing_configuration'));
});

test('all policy lanes produce a nonblocking license-held receipt without upstream execution', async () => {
  const root = fixture({});
  for (const d of declarations()) {
    const r = await advisory({ repo: d.repo, platform: d.platform, checkout: root });
    assert.equal(r.repo, d.repo); assert.equal(r.platform, d.platform);
    assert.equal(r.status, 'unknown'); assert.equal(r.reason, 'license_hold');
    assert.equal(r.execution.exit_code, null); assert.equal(r.effect.blocks_build, false);
    assert.equal(r.inventory.roots.length, d.roots.length);
  }
});

test('CLI routes JSON only to stdout, diagnostics only to stderr and fails open', async () => {
  // The adapter is Node 24 only; the running Node is a seam, so this holds on check.yml's Node 26 leg too (MOBI-21).
  let out = '', err = ''; const streams = { stdout: { write: s => out += s }, stderr: { write: s => err += s }, node: '24.11.0' };
  assert.equal(await main(['declarations'], streams), 0); assert.equal(JSON.parse(out).length, 11); assert.equal(err, '');
  out = ''; assert.equal(await main(['--bogus'], streams), 0); assert.equal(JSON.parse(out).status, 'unknown'); assert.match(err, /unknown/);
  for (const node of ['26.1.0', '22.12.0']) {
    out = ''; err = '';
    assert.equal(await main(['declarations'], { ...streams, node }), 0, `Node ${node} fails open`);
    assert.deepEqual([JSON.parse(out).status, JSON.parse(out).reason, JSON.parse(out).effect.blocks_build], ['unknown', 'invalid_invocation_or_input', false]);
    assert.match(err, /unknown/);
  }
  // With no seam, main reads the Node it runs on: declarations on 24, the fail-open answer on any other leg.
  out = ''; err = '';
  const { node: _, ...real } = streams;
  assert.equal(await main(['declarations'], real), 0);
  if (process.versions.node.split('.')[0] === '24') assert.equal(JSON.parse(out).length, 11);
  else assert.equal(JSON.parse(out).reason, 'invalid_invocation_or_input');
  assert.equal(sanitizedStream('token=do-not-retain\n[HIGH] APPLE-EXPORT sensitive source\n' + report()), '[HIGH] APPLE-EXPORT\n' + report());
});

test('no hook, mise deploy, action or policy rollout has been introduced', () => {
  for (const p of ['../../mise.toml', '../../actions/hub/action.yml', '../../.github/workflows/mobile-deploy.yml']) {
    const text = readFileSync(new URL(p, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /tools\/compliance|app-store-compliance-guard|APP_STORE_GUARD/);
  }
  // This adapter is an explicit standalone call. A custom mise command/hook nontrigger cannot imply coverage.
  assert.equal(typeof advisory, 'function');
});

test('OS isolation: empty HOME, sanitized overrides, no host credentials/network/source writes', async t => {
  const host = createServer(socket => { socket.destroy(); assert.fail('sandbox reached host network'); });
  await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
  const port = host.address().port;
  const tool = fixture({ 'probe.sh': `set -eu\n[ -z "\${APP_STORE_GUARD_OK:-}" ]\n[ -z "\${GH_TOKEN:-}" ]\n[ -z "\${AWS_SECRET_ACCESS_KEY:-}" ]\n[ -z "\${NODE_OPTIONS:-}" ]\n[ "$HOME" = /home/scanner ]\n[ -z "$(/usr/bin/ls -A "$HOME")" ]\n[ ! -e /home/delorenj/.ssh ]\n[ ! -e /etc/passwd ]\nif (printf write > /source/Main.swift) 2>/dev/null; then exit 8; fi\nif (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null; then exit 9; fi\nprintf '[HIGH] ISOLATION-PROVED\\n'\nprintf '[MEDIUM] STDERR-ROUTED\\n' >&2\n` });
  const sources = fixture(native); const before = sha256(readFileSync(join(sources, 'Main.swift')));
  const available = await runIsolated({ tool, sources, command: ['/bin/true'] });
  if (available.exit_code !== 0) { await new Promise(resolve => host.close(resolve)); t.skip('OS sandbox unavailable: production result remains unknown'); return; }
  process.env.GH_TOKEN = 'dummy-fixture-not-real'; process.env.AWS_SECRET_ACCESS_KEY = 'dummy-fixture-not-real';
  const r = await runIsolated({ tool, sources, command: ['/bin/bash', '/tool/probe.sh'] });
  await new Promise(resolve => host.close(resolve));
  assert.equal(r.exit_code, 0); assert.equal(r.failure, null);
  assert.equal(r.stdout, '[HIGH] ISOLATION-PROVED'); assert.equal(r.stderr, '[MEDIUM] STDERR-ROUTED');
  assert.equal(sha256(readFileSync(join(sources, 'Main.swift'))), before);
  assert.deepEqual(Object.keys(cleanEnv()).sort(), ['HOME', 'LANG', 'LC_ALL', 'PATH', 'PYTHONDONTWRITEBYTECODE', 'PYTHONNOUSERSITE', 'TMPDIR'].sort());
});

test('unavailable dependencies remain unknown even when a tool emits an otherwise valid native report', async t => {
  const tool = fixture({ 'missing.sh': `printf '[MEDIUM] APPLE-MANIFEST-VALIDATOR-UNAVAILABLE\\nSummary. critical=0 high=0 medium=1\\nCoverage. complete ios=1 android=0 web=0\\n'` });
  const sources = fixture(native);
  const available = await runIsolated({ tool, sources, command: ['/bin/true'] });
  if (available.exit_code !== 0) { t.skip('OS sandbox unavailable'); return; }
  const r = await runIsolated({ tool, sources, command: ['/bin/bash', '/tool/missing.sh'] });
  assert.equal(r.exit_code, 0);
  assert.equal(parseReport(r, 'ios', 'native_candidate').reason, 'dependency_or_input_unavailable');
});

test('isolated execution has a real timeout and bounded output, sandbox absence is unknown', async t => {
  const tool = fixture({ 'sleep.sh': 'sleep 30', 'flood.sh': 'yes fixture' }); const sources = fixture(native);
  const absent = await runIsolated({ tool, sources, bwrap: '/not/a/sandbox' }); assert.equal(absent.failure, 'sandbox_unavailable');
  const available = await runIsolated({ tool, sources, command: ['/bin/true'] });
  if (available.exit_code !== 0) { t.skip('OS sandbox unavailable'); return; }
  const slow = await runIsolated({ tool, sources, command: ['/bin/bash', '/tool/sleep.sh'], timeoutMs: 100 });
  assert.equal(slow.failure, 'timeout'); assert.notEqual(slow.exit_code, 0);
  const flood = await runIsolated({ tool, sources, command: ['/bin/bash', '/tool/flood.sh'] });
  assert.equal(flood.failure, 'output_limit'); assert.ok(flood.stdout.length <= 32768);
});
