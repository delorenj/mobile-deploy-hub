import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { releasedProvenance } from './recovery-provenance.mjs';

const names = ['tools/catchup/catchup.mjs', 'tools/catchup/recovery-provenance.mjs', ...['launch-smoke', 'adb', 'android', 'android-target', 'latest', 'lock', 'policy', 'devices', 'exec', 'pause', 'target-refusal'].map(name => `tools/ci/lib/${name}.mjs`), 'tools/catchup/unknown-assessment.mjs'];
const commit = 'a'.repeat(40);
test('provenance checks the remote tag, fixed ancestry and every installed module byte', t => {
  const home = mkdtempSync(join(tmpdir(), 'hub-provenance-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const share = join(home, '.local/share/mobile-deploy-hub');
  const root = join(share, 'releases/v1.2.98');
  const records = names.map(name => {
    const file = join(root, name), bytes = name.startsWith('tools/ci/lib/') ? readFileSync(new URL(`../ci/lib/${name.split('/').at(-1)}`, import.meta.url)) : name.endsWith('/unknown-assessment.mjs') ? readFileSync(new URL('./unknown-assessment.mjs', import.meta.url)) : Buffer.from(`fixture ${name}`);
    mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    return `100644 blob ${blob}\t${name}`;
  });
  symlinkSync(root, join(share, 'current'));
  let ancestor = true;
  const git = (_bin, args) => {
    if (args[0] === 'ls-remote') return `${commit}\trefs/tags/v1.2.98\n`;
    if (args.includes('rev-parse')) return `${commit}\n`;
    if (args.includes('merge-base')) { if (!ancestor) throw new Error('no'); return ''; }
    if (args.includes('ls-tree')) return `${records.join('\n')}\n`;
    throw new Error(`unexpected ${args}`);
  };
  assert.equal(releasedProvenance({ home, root, git, processEnv: {} }).commit, commit);
  ancestor = false;
  assert.throws(() => releasedProvenance({ home, root, git, processEnv: {} }), /reviewed parser fix/);
  ancestor = true;
  const adb = join(root, names[3]);
  const reverted = Buffer.from('pre-fix parser');
  writeFileSync(adb, reverted);
  const revertedBlob = createHash('sha1').update(`blob ${reverted.length}\0`).update(reverted).digest('hex');
  records[3] = `100644 blob ${revertedBlob}\t${names[3]}`;
  assert.throws(() => releasedProvenance({ home, root, git, processEnv: {} }), /not the reviewed parser/);
  writeFileSync(join(root, names[2]), 'old parser');
  assert.throws(() => releasedProvenance({ home, root, git, processEnv: {} }), /differs from release/);
});

test('MOBI-101 real Git descendant with reverted parser is refused by installed validator', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'hub-provenance-git-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = join(scratch, 'repo'), home = join(scratch, 'home');
  mkdirSync(repo, { recursive: true });
  const run = args => execFileSync('/usr/bin/git', ['-C', repo, ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  run(['init', '-q']); run(['config', 'user.name', 'Fixture']); run(['config', 'user.email', 'fixture@example.test']);
  const source = fileURLToPath(new URL('../../', import.meta.url));
  const fixed = '73762096b4e195817bf3275c025ac4663e3a532b';
  run(['fetch', '-q', source, fixed]); run(['checkout', '-q', '--detach', fixed]);
  cpSync(join(source, 'tools'), join(repo, 'tools'), { recursive: true });
  const oldParser = execFileSync('/usr/bin/git', ['-C', source, 'show', '40ed69ca263dc5ef9d93e1ab856acc96e597d1e7:tools/ci/lib/adb.mjs']);
  writeFileSync(join(repo, 'tools/ci/lib/adb.mjs'), oldParser);
  run(['add', '--', 'tools']); run(['commit', '-qm', 'fixture reverted parser descendant']);
  const commit = run(['rev-parse', 'HEAD']);
  const release = join(home, '.local/share/mobile-deploy-hub/releases/v1.2.98');
  mkdirSync(release, { recursive: true }); cpSync(join(repo, 'tools'), join(release, 'tools'), { recursive: true });
  symlinkSync(release, join(home, '.local/share/mobile-deploy-hub/current'));
  const validator = await import(pathToFileURL(join(release, 'tools/catchup/recovery-provenance.mjs')).href);
  const git = (bin, args, options) => args[0] === 'ls-remote' ? `${commit}\trefs/tags/v1.2.98\n` : execFileSync(bin, args, options);
  assert.throws(() => validator.releasedProvenance({ home, repo, root: release, git, processEnv: {} }), /adb.mjs is not the reviewed parser/);
});
