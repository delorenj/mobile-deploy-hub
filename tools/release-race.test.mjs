// MOBI-87: real local Git servers exercise atomic candidate publication and intervening writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitIn, publishReleaseCandidate } from './release.mjs';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid', GIT_TERMINAL_PROMPT: '0' };
const quiet = () => {};
const tag = 'v1.2.99';
function fixture(t, pin = 'v1.2.0') {
  const root = mkdtempSync(join(tmpdir(), 'mobi87-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  sh(root, 'init', '-q', '--bare', 'origin.git');
  sh(root, 'clone', '-q', join(root, 'origin.git'), 'a');
  const a = join(root, 'a');
  sh(a, 'checkout', '-qb', 'main');
  mkdirSync(join(a, '.github/workflows'), { recursive: true });
  writeFileSync(join(a, '.github/workflows/mobile-deploy.yml'), `uses: delorenj/mobile-deploy-hub/actions/hub@${pin}\n`);
  writeFileSync(join(a, 'common'), 'initial\n');
  sh(a, 'add', '.'); sh(a, 'commit', '-qm', 'base'); sh(a, 'push', '-qu', 'origin', 'main');
  sh(root, 'clone', '-q', '-b', 'main', join(root, 'origin.git'), 'b');
  const b = join(root, 'b');
  const run = gitIn(a, env);
  const remote = (...args) => sh(join(root, 'origin.git'), ...args);
  const base = remote('rev-parse', 'refs/heads/main');
  let n = 0;
  const advance = (conflict = false) => {
    sh(b, 'fetch', '-q', 'origin', 'main'); sh(b, 'merge', '-q', '--ff-only', 'origin/main');
    if (conflict) writeFileSync(join(b, '.github/workflows/mobile-deploy.yml'), 'uses: delorenj/mobile-deploy-hub/actions/hub@v1.7.0\n');
    else writeFileSync(join(b, `advance-${++n}`), `change ${n}\n`);
    sh(b, 'add', '.'); sh(b, 'commit', '-qm', 'advance'); sh(b, 'push', '-q', 'origin', 'HEAD:main');
    return remote('rev-parse', 'refs/heads/main');
  };
  const ref = name => remote('for-each-ref', '--format=%(objectname)', name);
  const candidate = options => publishReleaseCandidate({ tag, run, root: a, log: quiet, check: async () => {}, ...options });
  const verify = commit => {
    assert.equal(ref('refs/heads/main'), commit);
    assert.equal(remote('rev-parse', `${tag}^{commit}`), commit);
  };
  return { root, a, b, sh, remote, run, ref, base, advance, candidate, verify };
}

test('unchanged main publishes the checked commit and tag atomically', async t => {
  const f = fixture(t); const checked = [];
  const result = await f.candidate({ check: async sha => checked.push(sha) });
  assert.deepEqual(checked, [result.commit]); f.verify(result.commit);
});

test('already-pinned workflow still performs a paired main update', async t => {
  const f = fixture(t, tag); const checked = [];
  const result = await f.candidate({ check: async sha => checked.push(sha) });
  assert.notEqual(result.commit, f.base); assert.deepEqual(checked, [result.commit]); f.verify(result.commit);
});

test('main advancing inside the gate is merged and every check repeats on the tagged commit', async t => {
  const f = fixture(t); const checked = []; let advanced;
  const result = await f.candidate({ check: async sha => { checked.push(sha); if (checked.length === 1) advanced = f.advance(); } });
  assert.equal(checked.length, 2); assert.notEqual(checked[0], checked[1]); assert.equal(checked[1], result.commit);
  f.run(['merge-base', '--is-ancestor', advanced, result.commit]); f.verify(result.commit);
});

test('main advancing at the atomic push is retried and rechecked', async t => {
  const f = fixture(t); const checked = []; let advanced; let pushes = 0;
  const run = (args, options) => { if (args[0] === 'push' && args.includes('--atomic') && ++pushes === 1) advanced = f.advance(); return f.run(args, options); };
  const result = await f.candidate({ run, check: async sha => checked.push(sha) });
  assert.equal(pushes, 2); assert.equal(checked.length, 2); assert.equal(checked[1], result.commit);
  f.run(['merge-base', '--is-ancestor', advanced, result.commit]); f.verify(result.commit);
});

test('repeated push-time races exhaust the bound without a tag', async t => {
  const f = fixture(t); const checked = []; let pushes = 0; let last;
  const run = (args, options) => { if (args[0] === 'push' && args.includes('--atomic')) { pushes++; last = f.advance(); } return f.run(args, options); };
  await assert.rejects(f.candidate({ run, check: async sha => checked.push(sha) }), /all 3 release attempts.*rerun/);
  assert.equal(pushes, 3); assert.equal(checked.length, 3); assert.equal(f.ref('refs/heads/main'), last); assert.equal(f.ref(`refs/tags/${tag}`), '');
});

test('merge conflict stops with recovery guidance without publishing', async t => {
  const f = fixture(t); let advanced;
  await assert.rejects(f.candidate({ check: async () => { advanced = f.advance(true); } }), /cannot merge.*git merge --abort/s);
  assert.equal(f.ref('refs/heads/main'), advanced); assert.equal(f.ref(`refs/tags/${tag}`), '');
});

test('failed recheck prevents publication', async t => {
  const f = fixture(t); let checks = 0; let advanced;
  await assert.rejects(f.candidate({ check: async () => { if (++checks === 1) advanced = f.advance(); else throw new Error('check red; fix and rerun'); } }), /check red/);
  assert.equal(checks, 2); assert.equal(f.ref('refs/heads/main'), advanced); assert.equal(f.ref(`refs/tags/${tag}`), '');
});

test('a tag created during the check is never overwritten', async t => {
  const f = fixture(t); let object;
  await assert.rejects(f.candidate({ check: async () => { f.sh(f.b, 'tag', '-a', tag, '-m', 'other release'); f.sh(f.b, 'push', '-q', 'origin', `refs/tags/${tag}`); object = f.ref(`refs/tags/${tag}`); } }), /appeared on origin/);
  assert.equal(f.ref('refs/heads/main'), f.base); assert.equal(f.ref(`refs/tags/${tag}`), object);
});

test('a conflicting tag created immediately before atomic push is not overwritten and main stays put', async t => {
  const f = fixture(t); let object;
  const run = (args, options) => {
    if (args[0] === 'push' && args.includes('--atomic')) {
      f.sh(f.b, 'tag', '-a', tag, '-m', 'other release');
      f.sh(f.b, 'push', '-q', 'origin', `refs/tags/${tag}`);
      object = f.ref(`refs/tags/${tag}`);
    }
    return f.run(args, options);
  };
  await assert.rejects(f.candidate({ run }), /outcome is unknown.*exists on origin/);
  assert.equal(f.ref('refs/heads/main'), f.base); assert.equal(f.ref(`refs/tags/${tag}`), object);
});

test('checks that dirty the candidate stop before any publication', async t => {
  const f = fixture(t);
  await assert.rejects(f.candidate({ check: async () => writeFileSync(join(f.a, 'common'), 'modified') }), /checks changed HEAD or the work tree/);
  assert.equal(f.ref('refs/heads/main'), f.base); assert.equal(f.ref(`refs/tags/${tag}`), '');
});

for (const mode of ['unsupported', 'rejected']) test(`atomic ${mode} publishes neither branch nor tag`, async t => {
  const f = fixture(t);
  if (mode === 'unsupported') f.remote('config', 'receive.advertiseAtomic', 'false');
  else { const hook = join(f.root, 'origin.git/hooks/pre-receive'); writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755); }
  await assert.rejects(f.candidate(), /atomic publication rejected or unsupported/);
  assert.equal(f.ref('refs/heads/main'), f.base); assert.equal(f.ref(`refs/tags/${tag}`), '');
});

test('remote rewrite is refused even when it would be a fast-forward from rewritten main', async t => {
  const f = fixture(t); let rewritten;
  await assert.rejects(f.candidate({ check: async () => {
    f.sh(f.b, 'checkout', '--orphan', 'other'); f.sh(f.b, 'rm', '-q', '-r', '-f', '.');
    writeFileSync(join(f.b, 'other'), 'unrelated'); f.sh(f.b, 'add', '.'); f.sh(f.b, 'commit', '-qm', 'rewrite');
    f.sh(f.b, 'push', '-q', '--force', 'origin', 'HEAD:main'); rewritten = f.ref('refs/heads/main');
  } }), /rewritten or diverged/);
  assert.equal(f.ref('refs/heads/main'), rewritten); assert.equal(f.ref(`refs/tags/${tag}`), '');
});
