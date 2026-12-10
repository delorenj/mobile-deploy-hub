// isEntry: a hub program started through a symlink still runs. Candybar starts autoship and the
// health probe through ~/.local/share/mobile-deploy-hub/current (a symlink to releases/<ref>), and
// v1.2.86's autoship compared argv[1] as typed with its resolved path, so every Candybar fire exited
// 0 having done nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isEntry } from './lib/entry.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('isEntry follows symlinks on both sides and is false when imported', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = join(dir, 'releases', 'v9');
  const helper = pathToFileURL(join(ROOT, 'tools/ci/lib/entry.mjs')).href;
  spawnSync('mkdir', ['-p', real]);
  writeFileSync(join(real, 'prog.mjs'), `import { isEntry } from '${helper}';\nconsole.log(isEntry(import.meta.url) ? 'MAIN' : 'IMPORTED');\n`);
  writeFileSync(join(real, 'importer.mjs'), `import './prog.mjs';\n`);
  symlinkSync(real, join(dir, 'current'));
  const run = path => spawnSync(process.execPath, [path], { cwd: dir, encoding: 'utf8' }).stdout.trim();
  assert.equal(run(join(real, 'prog.mjs')), 'MAIN');
  assert.equal(run(join(dir, 'current', 'prog.mjs')), 'MAIN');
  assert.equal(run('current/prog.mjs'), 'MAIN');
  assert.equal(run(join(dir, 'current', 'importer.mjs')), 'IMPORTED');
  assert.equal(isEntry(import.meta.url, ''), false);
  assert.equal(isEntry(import.meta.url, join(dir, 'missing.mjs')), false);
});

test('autoship started through a symlinked release tree runs its main', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(ROOT, join(dir, 'current'));
  const result = spawnSync(process.execPath, [join(dir, 'current', 'tools', 'autoship.mjs'), '--no-such-flag'], { encoding: 'utf8' });
  assert.equal(result.status, 1, 'a silent exit 0 means main never ran');
  assert.match(result.stderr, /unknown option --no-such-flag/);
});

// Every program in the hub decides "am I the entry point" one way: isEntry, or the older
// realpath form (`pathToFileURL(realpathSync(process.argv[1]))`) that already follows symlinks, or, in
// deploy.mjs (fetched alone by every app, so it imports nothing from the hub), the same test inline.
test('no hub program compares process.argv[1] without following symlinks', () => {
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(path); }
      else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) files.push(path);
    }
  };
  walk(join(ROOT, 'tools'));
  walk(join(ROOT, '.candybars'));
  const offenders = files.filter(path => {
    const source = readFileSync(path, 'utf8');
    const guards = source.split('\n').filter(line => line.includes('process.argv[1]') && !line.includes("'-e'") && !line.includes('"-e"'));
    return guards.some(line => !line.includes('realpathSync(process.argv[1])') && !line.includes('realOrNull(process.argv[1])'));
  }).map(path => relative(ROOT, path)).filter(path => path !== 'tools/ci/lib/entry.mjs');
  assert.deepEqual(offenders, [], `use isEntry(import.meta.url) from tools/ci/lib/entry.mjs in: ${offenders.join(', ')}`);
});

test('deploy.mjs stays self-contained and runs through a symlink', t => {
  const source = readFileSync(join(ROOT, 'tools/deploy.mjs'), 'utf8');
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map(match => match[1]);
  assert.deepEqual(imports.filter(spec => !spec.startsWith('node:')), [], 'apps fetch tools/deploy.mjs alone');
  const dir = mkdtempSync(join(tmpdir(), 'hub-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(ROOT, join(dir, 'current'));
  const result = spawnSync(process.execPath, [join(dir, 'current', 'tools', 'deploy.mjs'), 'no-such-command'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0, 'a silent exit 0 means main never ran');
  assert.notEqual(`${result.stdout}${result.stderr}`.trim(), '');
});
