// Every hub candybar manifest (.candybars/*.candybar.toml) keeps the shared shape (AD-19, AD-68): an exec job whose argv
// starts with the mise Node 24, a positive timeout_s, a 5-field schedule, created paused, and a desk directory
// `<stem>/README.md`. The health probe's manifest adds: it runs the installed release tree with absolute paths, every 2
// minutes. The checks are exported and proven on synthetic samples, so a detector that stops matching fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hubRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const NODE = '/home/delorenj/.local/share/mise/installs/node/24/bin/node';
const INSTALLED = '/home/delorenj/.local/share/mobile-deploy-hub/current/';
const TEXTFILE_DIR = '/home/delorenj/.local/state/node-exporter-textfile';
const SUFFIX = '.candybar.toml';

// A flat scan of the manifest's scalar keys and its argv array; the manifests use only these shapes.
export function parseManifest(text) {
  const out = { argv: null };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('[')) continue;
    const argv = /^argv\s*=\s*\[(.*)\]\s*(?:#.*)?$/.exec(line);
    if (argv) { out.argv = [...argv[1].matchAll(/"([^"]*)"/g)].map(m => m[1]); continue; }
    const kv = /^([a-z_]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!kv) continue;
    const quoted = /^"([^"]*)"/.exec(kv[2]);
    const value = quoted ? null : kv[2].replace(/\s+#.*$/, '');
    out[kv[1]] = quoted ? quoted[1] : value === 'true' ? true : value === 'false' ? false : /^\d+$/.test(value) ? Number(value) : value;
  }
  return out;
}

// Problems of one manifest under the shared shape; each names the field. `hasDesk` says whether `<stem>/README.md` exists.
export function sharedProblems(name, manifest, hasDesk) {
  const problems = [];
  if (typeof manifest.schedule !== 'string' || manifest.schedule.trim().split(/\s+/).length !== 5) problems.push(`${name}: schedule is not 5 fields`);
  if (manifest.kind !== 'exec') problems.push(`${name}: kind is not "exec"`);
  if (!Array.isArray(manifest.argv) || manifest.argv[0] !== NODE) problems.push(`${name}: argv[0] is not the mise node/24 path`);
  if (!Number.isInteger(manifest.timeout_s) || manifest.timeout_s <= 0) problems.push(`${name}: timeout_s is not a positive integer`);
  if (manifest.enabled !== false) problems.push(`${name}: enabled is not false (created paused)`);
  if (!hasDesk) problems.push(`${name}: no desk ${name.slice(0, -SUFFIX.length)}/README.md`);
  return problems;
}

// Problems specific to the health probe's manifest.
export function healthProblems(manifest, probeExists) {
  const problems = [];
  const argv = manifest.argv ?? [];
  if (argv.length !== 3) problems.push('argv does not have exactly 3 entries');
  if (argv[1] !== `${INSTALLED}tools/probe/health-probe.mjs`) problems.push(`argv[1] is not ${INSTALLED}tools/probe/health-probe.mjs`);
  if (argv[2] !== TEXTFILE_DIR) problems.push(`argv[2] is not ${TEXTFILE_DIR}`);
  if (manifest.workdir !== INSTALLED.slice(0, -1)) problems.push(`workdir is not ${INSTALLED.slice(0, -1)}`);
  argv.forEach((arg, index) => { if (typeof arg !== 'string' || !arg.startsWith('/')) problems.push(`argv[${index}] is a relative path`); });
  if (manifest.schedule !== '*/2 * * * *') problems.push('schedule is not */2 * * * *');
  if (!(manifest.timeout_s < 120)) problems.push('timeout_s is not below the 120 s period');
  if (!probeExists) problems.push('tools/probe/health-probe.mjs does not exist in the repo');
  return problems;
}

const dir = join(hubRoot, '.candybars');
const manifests = readdirSync(dir).filter(name => name.endsWith(SUFFIX));
const load = name => parseManifest(readFileSync(join(dir, name), 'utf8'));
const desk = name => existsSync(join(dir, name.slice(0, -SUFFIX.length), 'README.md'));

test('both hub candybars are present', () => {
  assert.ok(manifests.includes('mobile-deploy-hub-health.candybar.toml'));
  assert.ok(manifests.includes('mobile-deploy-hub-ios-catchup.candybar.toml'));
});

for (const name of manifests) {
  test(`${name} keeps the shared shape`, () => {
    assert.deepEqual(sharedProblems(name, load(name), desk(name)), []);
  });
}

test('the health manifest runs the installed release every 2 minutes with absolute paths', () => {
  const name = 'mobile-deploy-hub-health.candybar.toml';
  const manifest = load(name);
  assert.deepEqual(healthProblems(manifest, existsSync(join(hubRoot, 'tools/probe/health-probe.mjs'))), []);
});

const good = { schedule: '*/2 * * * *', kind: 'exec', argv: [NODE, `${INSTALLED}tools/probe/health-probe.mjs`, TEXTFILE_DIR], workdir: INSTALLED.slice(0, -1), timeout_s: 90, enabled: false };

test('the detectors pass a good sample and fail each bad one, naming the field', () => {
  assert.deepEqual(sharedProblems('a.candybar.toml', good, true), []);
  assert.deepEqual(healthProblems(good, true), []);
  const bad = (patch, hasDesk = true) => sharedProblems('a.candybar.toml', { ...good, ...patch }, hasDesk).join('\n');
  assert.match(bad({ schedule: '* * * *' }), /schedule/);
  assert.match(bad({ kind: 'http' }), /kind/);
  assert.match(bad({ argv: ['node', 'x'] }), /argv\[0\]/);
  assert.match(bad({ timeout_s: 0 }), /timeout_s/);
  assert.match(bad({ timeout_s: undefined }), /timeout_s/);
  assert.match(bad({ enabled: true }), /enabled/);
  assert.match(bad({}, false), /a\.candybar\.toml: no desk a\/README\.md/);
  const health = patch => healthProblems({ ...good, ...patch }, true).join('\n');
  assert.match(health({ argv: [NODE, 'tools/probe/health-probe.mjs', TEXTFILE_DIR] }), /argv\[1\]/);
  assert.match(health({ argv: [NODE, 'tools/probe/health-probe.mjs', TEXTFILE_DIR] }), /relative/);
  assert.match(health({ argv: [NODE, '/home/delorenj/code/x/tools/probe/health-probe.mjs', TEXTFILE_DIR] }), /argv\[1\]/);
  assert.match(health({ argv: [NODE, `${INSTALLED}../x/tools/probe/health-probe.mjs`, TEXTFILE_DIR] }), /argv\[1\]/);
  assert.match(health({ argv: [NODE, `${INSTALLED}tools/probe/health-probe.mjs`, '/x'] }), /argv\[2\]/);
  assert.match(health({ argv: [NODE, `${INSTALLED}tools/probe/health-probe.mjs`] }), /exactly 3/);
  assert.match(health({ workdir: '.' }), /workdir/);
  assert.match(health({ workdir: `${INSTALLED}tools` }), /workdir/);
  assert.match(health({ timeout_s: 120 }), /timeout_s/);
  assert.match(health({ schedule: '*/5 * * * *' }), /schedule/);
  assert.match(healthProblems(good, false).join('\n'), /does not exist/);
});

test('parseManifest reads the keys the checks need', () => {
  const parsed = parseManifest('[candybar]\nschedule = "*/2 * * * *"\nenabled = false # x\n[candybar.runner]\nkind = "exec"\nargv = ["a", "b"] # x\ntimeout_s = 90 # c\n');
  assert.equal(parsed.schedule, '*/2 * * * *');
  assert.equal(parsed.enabled, false);
  assert.deepEqual(parsed.argv, ['a', 'b']);
  assert.equal(parsed.timeout_s, 90);
  assert.equal(parsed.kind, 'exec');
});
