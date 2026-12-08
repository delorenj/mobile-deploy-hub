import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync, linkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { hermetic } from '../ci/test-fixtures.mjs';
import { advisory } from './adapter.mjs';
import { declarations, inventoryLane, readRegular, sha256, snapshot } from './inventory.mjs';
import { parseReport, runIsolated } from './sandbox.mjs';
hermetic();
const scratch = mkdtempSync(join(tmpdir(), 'compliance-repair-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
function fixture(files = {}) {
  const root = join(scratch, String(++n)); mkdirSync(root);
  for (const [p, bytes] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), bytes); }
  return root;
}
const ios = { 'Info.plist': '<plist><dict/></plist>', 'Main.swift': 'import Foundation' };
const android = { 'app/src/main/AndroidManifest.xml': '<manifest/>', 'app/src/main/Main.kt': 'package fixture' };
const outsideBytes = 'DUMMY-OUTSIDE-CREDENTIAL-NOT-REAL';

// Force the directory rename/symlink race at the exact vulnerable interleaving, not a probabilistic retry.
test('SEC-1: enumerated nested directory replaced before open never reads outside', () => {
  const root = fixture({ ...ios, 'cache/config.json': '{}' });
  const outside = fixture({ 'config.json': outsideBytes });
  const destination = fixture(); let replaced = false;
  const inv = snapshot(root, destination, { onDirectory(rel) {
    if (rel === '' && !replaced) { replaced = true; renameSync(join(root, 'cache'), join(root, 'parked')); symlinkSync(outside, join(root, 'cache'), 'dir'); }
  } });
  assert.equal(replaced, true); assert.equal(inv.coverage, 'uninspected');
  assert.ok(inv.gaps.includes('unreadable_or_changed_directory'));
  assert.ok(!inv.files.some(f => f.sha256 === sha256(outsideBytes)));
  assert.equal(existsSync(join(destination, 'cache/config.json')), false);
});

test('SEC-1: root and opened nested parent replacement retain pinned inode reads', () => {
  for (const nested of [false, true]) {
    const root = fixture(nested ? { 'cache/config.json': '{}' } : { 'config.json': '{}' });
    const outside = fixture({ 'config.json': outsideBytes });
    const destination = fixture(); let replaced = false;
    const inv = snapshot(root, destination, { onDirectory(rel) {
      if (rel === (nested ? 'cache' : '') && !replaced) {
        replaced = true;
        const victim = nested ? join(root, 'cache') : root;
        renameSync(victim, `${victim}-parked`); symlinkSync(outside, victim, 'dir');
      }
    } });
    assert.equal(replaced, true);
    assert.equal(readFileSync(join(destination, nested ? 'cache/config.json' : 'config.json'), 'utf8'), '{}');
    assert.ok(!inv.files.some(f => f.sha256 === sha256(outsideBytes)));
  }
});

test('SEC-1: license-held real advisory entrypoint pins ancestors before the forced swap', async () => {
  const root = fixture({ ...android, 'app/src/main/cache/config.json': '{}' });
  const outside = fixture({ 'Main.kt': outsideBytes, 'AndroidManifest.xml': outsideBytes, 'cache/config.json': outsideBytes });
  let replaced = false;
  const r = await advisory({ repo: 'delorenj/shortwave', platform: 'android', checkout: root }, { onDirectory(rel) {
    if (!replaced && rel === '') {
      replaced = true; renameSync(join(root, 'app/src/main'), join(root, 'app/src/parked'));
      symlinkSync(outside, join(root, 'app/src/main'), 'dir');
    }
  } });
  assert.equal(replaced, true); assert.equal(r.reason, 'license_hold'); assert.equal(r.execution.exit_code, null);
  assert.ok(!r.inventory.roots.flatMap(x => x.files).some(f => f.sha256 === sha256(outsideBytes)));
  assert.equal(r.inventory.roots[0].files.find(f => f.path === 'cache/config.json').sha256, sha256('{}'));
});

test('SEC-1: initial ancestor symlink and hardlinked input are refused', () => {
  const outside = fixture({ ...ios }); const root = fixture(); symlinkSync(outside, join(root, 'linked'), 'dir');
  assert.equal(snapshot(join(root, 'linked')).coverage, 'uninspected');
  assert.throws(() => readRegular(join(root, 'linked', 'Main.swift')));
  linkSync(join(outside, 'Main.swift'), join(root, 'Main.swift'));
  assert.throws(() => readRegular(join(root, 'Main.swift')));
  assert.ok(snapshot(root).gaps.includes('unreadable_or_changed_input'));
});

test('SPEC-1: Android captures explicit Gradle module/root/catalog config with original layout', async () => {
  const build = 'android { defaultConfig { targetSdk = 28 } }\ndependencies { implementation("com.android.billingclient:billing:5.0.0") }';
  const root = fixture({ ...android, 'app/build.gradle.kts': build, 'build.gradle.kts': '// plugins', 'settings.gradle.kts': 'include(":app")', 'gradle/libs.versions.toml': '[versions]\nbilling = "5.0.0"' });
  const d = declarations().find(d => d.repo === 'delorenj/shortwave');
  const destination = fixture();
  const inv = inventoryLane(root, d, destination);
  assert.equal(inv.coverage, 'native_candidate');
  assert.equal(readFileSync(join(destination, 'app/build.gradle.kts'), 'utf8'), build);
  assert.equal(readFileSync(join(destination, 'app/src/main/Main.kt'), 'utf8'), 'package fixture');
  assert.deepEqual(inv.configuration.flatMap(c => c.files.map(f => f.path)), ['app/build.gradle.kts', 'build.gradle.kts', 'settings.gradle.kts', 'gradle/libs.versions.toml']);
  const r = await advisory({ repo: d.repo, platform: d.platform, checkout: root });
  assert.equal(r.reason, 'license_hold');
  const absent = inventoryLane(fixture(android), d);
  assert.equal(absent.coverage, 'uninspected'); assert.ok(absent.gaps.includes('missing_configuration'));
  writeFileSync(join(root, 'gradle.properties'), 'fixture.password=NOT-REAL');
  const properties = inventoryLane(root, d);
  assert.equal(properties.coverage, 'uninspected'); assert.ok(properties.gaps.includes('excluded_build_properties'));
});

test('SPEC-2: direct Podfile/Expo inputs preserved, uppercase omitted source remains a gap', () => {
  const root = fixture({ ...ios, 'Podfile': 'platform :ios, "12.0"', 'app.config.mjs': 'export default { name: "fixture" }', 'app.config.cjs': 'module.exports = {}' });
  const dest = fixture(); const inv = snapshot(root, dest);
  assert.equal(inv.coverage, 'native_candidate');
  for (const file of ['Podfile', 'app.config.mjs', 'app.config.cjs']) assert.equal(readFileSync(join(dest, file), 'utf8'), readFileSync(join(root, file), 'utf8'));
  writeFileSync(join(root, 'Camera.MM'), 'fixture');
  assert.ok(snapshot(root).gaps.includes('unsupported_source_type'));
});

test('SPEC-3: each platform requires nonempty platform-specific implementation, not headers/shared code', () => {
  for (const [platform, files] of [
    ['ios', { 'Info.plist': '<plist/>', 'Main.kt': 'package fixture' }],
    ['ios', { 'Info.plist': '<plist/>', 'Main.h': 'void f();', 'main.rs': 'fn main() {}' }],
    ['android', { 'AndroidManifest.xml': '<manifest/>', 'Main.swift': 'import Foundation' }],
    ['ios', { 'Info.plist': '', 'Main.swift': '' }]
  ]) assert.equal(inventoryLane(fixture(files), { roots: ['.'], platform }).coverage, 'uninspected');
  assert.equal(inventoryLane(fixture(ios), { roots: ['.'], platform: 'ios' }).coverage, 'native_candidate');
});

async function sandbox(t, files) {
  const tool = fixture(files), sources = fixture(ios);
  const available = await runIsolated({ tool, sources, command: ['/bin/true'] });
  if (available.exit_code !== 0) { t.skip('separate minimal OS sandbox prerequisite unavailable'); return null; }
  return command => runIsolated({ tool, sources, command: ['/bin/bash', `/tool/${command}`] });
}
const complete = 'Summary. critical=0 high=0 medium=0\nCoverage. complete ios=1 android=0 web=0\n';
const shellPrint = text => `printf '%s' '${text.replaceAll("'", "'\\''")}'`;

test('QUALITY-2: actual pinned dotted finding IDs survive real process capture', async t => {
  const run = await sandbox(t, {
    'critical.sh': shellPrint('[CRITICAL] APPLE-5.1.1-MISSING-USAGE-DESCRIPTION dummy prose\n' + complete.replace('critical=0', 'critical=1')) + '; exit 2',
    'medium.sh': shellPrint('[MEDIUM] APPLE-2.3-AGE-RATING-2026 dummy prose\n' + complete.replace('medium=0', 'medium=1'))
  });
  if (!run) return;
  for (const [file, id] of [['critical.sh', 'APPLE-5.1.1-MISSING-USAGE-DESCRIPTION'], ['medium.sh', 'APPLE-2.3-AGE-RATING-2026']]) {
    const r = await run(file), parsed = parseReport(r, 'ios', 'native_candidate');
    assert.equal(parsed.status, 'findings'); assert.equal(parsed.findings[0].id, id);
    assert.ok(!JSON.stringify(r).includes('dummy prose'));
  }
});

test('QUALITY-3: malformed raw duplicates/findings cannot vanish into no_findings after redaction', async t => {
  const invalid = [complete + 'Summary. critical=0000000 high=0 medium=0\n', complete + 'Coverage. complete ios=2 android=0 web=0\n', '[CRITICAL] apple-camera DUMMY-DO-NOT-RETAIN\n' + complete, complete + 'Summary. secret=DUMMY-DO-NOT-RETAIN\n'];
  const files = Object.fromEntries(invalid.map((text, i) => [`p${i}.sh`, shellPrint(text)]));
  const run = await sandbox(t, files); if (!run) return;
  for (let i = 0; i < invalid.length; i++) {
    const r = await run(`p${i}.sh`);
    assert.equal(r.exit_code, 0); assert.equal(r.protocol_invalid, true);
    assert.equal(parseReport(r, 'ios', 'native_candidate').status, 'unknown');
    assert.ok(!JSON.stringify(r).includes('DUMMY-DO-NOT-RETAIN'));
  }
});

test('QUALITY-5: raw binary hashes are distinct; UTF-8 split across writes is decoded after byte capture', async t => {
  const text = '[MEDIUM] APPLE-2.3-AGE-RATING-2026 café\n' + complete.replace('medium=0', 'medium=1');
  const run = await sandbox(t, {
    'ff.sh': "printf '\\377'; printf '\\376' >&2",
    'fe.sh': "printf '\\376'; printf '\\377' >&2",
    'utf8.sh': "printf '[MEDIUM] APPLE-2.3-AGE-RATING-2026 caf\\303'; sleep 0.02; printf '\\251\\n'; " + shellPrint(complete.replace('medium=0', 'medium=1'))
  });
  if (!run) return;
  const a = await run('ff.sh'), b = await run('fe.sh');
  assert.equal(a.stdout_sha256, sha256(Buffer.from([255]))); assert.equal(b.stdout_sha256, sha256(Buffer.from([254])));
  assert.equal(a.stderr_sha256, sha256(Buffer.from([254]))); assert.equal(b.stderr_sha256, sha256(Buffer.from([255])));
  assert.notEqual(a.stdout_sha256, b.stdout_sha256); assert.equal(a.protocol_invalid, true);
  const utf8 = await run('utf8.sh');
  assert.equal(utf8.stdout_sha256, sha256(Buffer.from(text))); assert.equal(utf8.protocol_invalid, false);
  assert.equal(parseReport(utf8, 'ios', 'native_candidate').status, 'findings');
});
