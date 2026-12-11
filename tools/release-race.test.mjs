// MOBI-87: real local Git servers exercise atomic candidate publication and intervening writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, readFileSync, cpSync, existsSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

// Exercise the actual release CLI with a private origin and isolated success-only external gates.
function cliFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mobi87-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, 'a'); const b = join(root, 'b'); const bin = join(root, 'bin');
  mkdirSync(a); mkdirSync(bin);
  const src = resolve(fileURLToPath(new URL('..', import.meta.url)));
  for (const dir of ['tools', '.github', '.candybars', 'docs']) cpSync(join(src, dir), join(a, dir), { recursive: true });
  writeFileSync(join(a, 'tools/bucket-policy.mjs'), 'process.exit(0);\n');
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  sh(root, 'init', '-q', '--bare', 'origin.git'); sh(a, 'init', '-q', '-b', 'main');
  sh(a, 'add', '.'); sh(a, 'commit', '-qm', 'base'); sh(a, 'remote', 'add', 'origin', join(root, 'origin.git')); sh(a, 'push', '-qu', 'origin', 'main');
  sh(root, 'clone', '-q', '-b', 'main', join(root, 'origin.git'), 'b');
  const before = sh(join(root, 'origin.git'), 'rev-parse', 'refs/heads/main');
  const fake = join(bin, 'mise');
  writeFileSync(fake, `#!/bin/sh\nif [ "$*" = 'run check' ] && [ ! -f '${root}/advanced' ]; then\n  touch '${root}/advanced'\n  git -C '${b}' add . && git -C '${b}' commit -qm advance && git -C '${b}' push -q origin HEAD:main || exit 1\nfi\n`); chmodSync(fake, 0o755);
  const release = () => spawnSync(process.execPath, ['tools/release.mjs', '9.8.7', '--no-dry-runs'], { cwd: a, env: { ...env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 30000 });
  const remote = (...args) => sh(join(root, 'origin.git'), ...args);
  return { root, a, b, sh, before, release, remote };
}

test('CLI rechecks the candidate own strict-completion implementation after main advances', t => {
  const f = cliFixture(t); const policy = join(f.b, 'tools/ci/lib/policy.mjs');
  const source = readFileSync(policy, 'utf8');
  const original = "export const strictCompletion = policy => policy.completion.required.devices === 'lanes';";
  assert.ok(source.includes(original)); writeFileSync(policy, source.replace(original, 'export const strictCompletion = policy => true;'));
  const result = f.release();
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /strict completion requires release dry runs/);
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9.8.7'), '');
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9'), '');
  assert.notEqual(f.remote('rev-parse', 'refs/heads/main'), f.before);
});

test('CLI resumes with the candidate release module and deploy/manifest dependencies, under the original lock', t => {
  const f = cliFixture(t);
  const append = (path, text) => writeFileSync(path, readFileSync(path, 'utf8') + text);
  append(join(f.b, 'tools/deploy.mjs'), '\nexport const candidateDeployMarker = "deploy-from-candidate";\n');
  append(join(f.b, 'tools/ci/lib/manifest.mjs'), '\nexport const candidateManifestMarker = "manifest-from-candidate";\n');
  const release = join(f.b, 'tools/release.mjs');
  append(release, `\nimport { candidateDeployMarker } from './deploy.mjs';\nimport { candidateManifestMarker } from './ci/lib/manifest.mjs';\n`);
  let releaseText = readFileSync(release, 'utf8');
  const continuation = 'export async function candidateContinue({ version, commit, lock, dryRuns, previous, notes, rollback }) {';
  assert.ok(releaseText.includes(continuation));
  releaseText = releaseText.replace(continuation, `${continuation}\nconsole.log('CANDIDATE_POST_PUBLICATION', candidateDeployMarker, candidateManifestMarker);`);
  writeFileSync(release, releaseText);
  const result = f.release();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const output = result.stdout + result.stderr;
  assert.match(output, /CANDIDATE_POST_PUBLICATION deploy-from-candidate manifest-from-candidate/);
  assert.match(output, /RELEASE_MOVED v9 -> v9\.8\.7/);
  assert.equal(f.remote('rev-parse', 'refs/heads/main'), f.remote('rev-parse', 'refs/tags/v9.8.7^{commit}'));
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/hub/release-lock'), '');
});

test('dead supervisor cannot publish after a blocked synchronous git call, and custody stays held', async t => {
  const f = cliFixture(t); const bin = join(f.root, 'bin');
  writeFileSync(join(bin, 'mise'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'mise'), 0o755);
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nif [ "$1" = ls-remote ] && [ "$3" = refs/hub/release-lock ]; then\n n=0; [ ! -f '${f.root}/count' ] || n=$(cat '${f.root}/count'); n=$((n+1)); printf '%s' "$n" > '${f.root}/count';\n if [ "$n" -eq 5 ]; then touch '${f.root}/blocked'; while [ ! -f '${f.root}/resume' ]; do sleep 0.05; done; fi\nfi\nexec '${git}' "$@"\n`); chmodSync(join(bin, 'git'), 0o755);
  const child = spawn(process.execPath, ['tools/release.mjs', '9.8.7', '--no-dry-runs'], { cwd: f.a, env: { ...env, PATH: `${bin}:${process.env.PATH}` }, stdio: 'ignore' });
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })));
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  for (let i = 0; i < 300 && !existsSync(join(f.root, 'blocked')); i++) await new Promise(done => setTimeout(done, 20));
  assert.ok(existsSync(join(f.root, 'blocked')), 'candidate reached synchronous lock lookup');
  child.kill('SIGKILL'); assert.equal((await exited).signal, 'SIGKILL');
  writeFileSync(join(f.root, 'resume'), '');
  await new Promise(done => setTimeout(done, 800));
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9.8.7'), '');
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9'), '');
  assert.notEqual(f.remote('for-each-ref', '--format=%(objectname)', 'refs/hub/release-lock'), '');
  const again = f.release();
  assert.notEqual(again.status, 0); assert.match(again.stdout + again.stderr, /another hub release is running/);
});

test('SIGTERM keeps custody until a TERM-resistant nested gate is killed', async t => {
  const f = cliFixture(t); const fake = join(f.root, 'bin/mise');
  writeFileSync(fake, `#!/bin/sh\ntrap '' TERM\ntouch '${f.root}/started'\nsleep 3\ntouch '${f.root}/late'\n`); chmodSync(fake, 0o755);
  const child = spawn(process.execPath, ['tools/release.mjs', '9.8.7', '--no-dry-runs'], { cwd: f.a, env: { ...env, PATH: `${f.root}/bin:${process.env.PATH}` }, stdio: 'ignore' });
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })));
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  for (let i = 0; i < 300 && !existsSync(join(f.root, 'started')); i++) await new Promise(done => setTimeout(done, 20));
  assert.ok(existsSync(join(f.root, 'started'))); child.kill('SIGTERM');
  await new Promise(done => setTimeout(done, 200));
  assert.notEqual(f.remote('for-each-ref', '--format=%(objectname)', 'refs/hub/release-lock'), '', 'lock held during cleanup');
  assert.equal((await exited).code, 143);
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/hub/release-lock'), '');
  await new Promise(done => setTimeout(done, 2400));
  assert.equal(existsSync(join(f.root, 'late')), false);
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9.8.7'), '');
});

for (const mode of ['signal', 'transport']) test(`remote in-flight ${mode} retains custody against a successor`, async t => {
  const f = cliFixture(t); const bin = join(f.root, 'bin'); const remote = join(f.root, 'origin.git');
  const pause = ms => new Promise(done => setTimeout(done, ms));
  writeFileSync(join(bin, 'mise'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'mise'), 0o755);
  const ssh = join(bin, 'ssh');
  writeFileSync(ssh, '#!/bin/sh\nfor x do last="$x"; done\nexec setsid sh -c "$last"\n'); chmodSync(ssh, 0o755);
  const hook = join(remote, 'hooks/pre-receive');
  writeFileSync(hook, `#!/bin/sh\ninput=$(cat)\ncase "$input" in *refs/heads/main*) touch '${f.root}/server-blocked'; while [ ! -f '${f.root}/server-allow' ]; do sleep .05; done;; esac\nexit 0\n`); chmodSync(hook, 0o755);
  if (mode === 'transport') {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n'${realGit}' "$@"\nrc=$?\ncase " $* " in *' push '*' --atomic '*) exit 1;; esac\nexit "$rc"\n`); chmodSync(join(bin, 'git'), 0o755);
  }
  const runEnv = { ...env, PATH: `${bin}:${process.env.PATH}`, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: 'simple' };
  f.sh(f.a, 'remote', 'set-url', 'origin', `ssh://fixture${remote}`);
  const fd = openSync(join(f.root, 'release-output'), 'w');
  const child = spawn(process.execPath, ['tools/release.mjs', '9.8.7', '--no-dry-runs'], { cwd: f.a, env: runEnv, stdio: ['ignore', fd, fd] });
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })));
  t.after(() => { if (existsSync(f.root)) writeFileSync(join(f.root, 'server-allow'), ''); try { child.kill('SIGKILL'); } catch {} closeSync(fd); });
  for (let i = 0; i < 400 && !existsSync(join(f.root, 'server-blocked')); i++) await pause(25);
  assert.ok(existsSync(join(f.root, 'server-blocked')), readFileSync(join(f.root, 'release-output'), 'utf8'));
  const before = f.remote('for-each-ref', '--format=%(objectname)', 'refs/hub/release-lock'); assert.ok(before);
  if (mode === 'signal') child.kill('SIGTERM');
  else writeFileSync(join(f.root, 'server-allow'), '');
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('release did not exit')), 12000); });
  let outcome;
  try { outcome = await Promise.race([exited, timeout]); } finally { clearTimeout(timer); }
  if (mode === 'signal') assert.equal(outcome.code, 143); else assert.notEqual(outcome.code, 0);
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/hub/release-lock'), before);
  const next = join(f.root, 'next'); f.sh(f.root, 'clone', '-q', '-b', 'main', remote, next);
  f.sh(next, 'remote', 'set-url', 'origin', `ssh://fixture${remote}`);
  const successor = spawnSync(process.execPath, ['tools/release.mjs', '9.8.8', '--no-dry-runs'], { cwd: next, env: runEnv, encoding: 'utf8', timeout: 15000 });
  assert.notEqual(successor.status, 0); assert.match(successor.stdout + successor.stderr, /another hub release is running/);
  writeFileSync(join(f.root, 'server-allow'), '');
  for (let i = 0; i < 200 && !f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9.8.7'); i++) await pause(25);
  if (mode === 'signal') assert.ok(f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9.8.7'), 'independent server completed late transaction');
  else assert.ok(f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9.8.7'), 'server accepted before client reported failure');
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/hub/release-lock'), before);
});

for (const races of [1, 3]) test(`CLI handles ${races} push-time main advance${races === 1 ? '' : 's'} with full candidate reload`, t => {
  const f = cliFixture(t); const bin = join(f.root, 'bin');
  writeFileSync(join(bin, 'mise'), `#!/bin/sh\nif [ "$*" = 'run check' ]; then git rev-parse HEAD >> '${f.root}/checked'; fi\n`); chmodSync(join(bin, 'mise'), 0o755);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const wrapper = join(bin, 'git');
  writeFileSync(wrapper, `#!/bin/sh\ncase " $* " in *' push '*' --atomic '*)\n n=0; [ ! -e '${f.root}/races' ] || n=$(cat '${f.root}/races');\n if [ "$n" -lt ${races} ]; then n=$((n+1)); printf '%s' "$n" > '${f.root}/races';\n '${realGit}' -C '${f.b}' fetch -q origin main && '${realGit}' -C '${f.b}' merge -q --ff-only origin/main || exit 1;\n printf '%s\\n' "$n" > '${f.b}/raced-file'; '${realGit}' -C '${f.b}' add raced-file && '${realGit}' -C '${f.b}' commit -qm race && '${realGit}' -C '${f.b}' push -q origin HEAD:main || exit 1;\n fi;; esac\nexec '${realGit}' "$@"\n`); chmodSync(wrapper, 0o755);
  const result = f.release(); const output = result.stdout + result.stderr;
  const checked = readFileSync(join(f.root, 'checked'), 'utf8').trim().split('\n');
  assert.equal(checked.length, races === 1 ? 2 : 3, output);
  if (races === 1) {
    assert.equal(result.status, 0, output);
    assert.equal(f.remote('rev-parse', 'refs/heads/main'), checked[1]);
    assert.equal(f.remote('rev-parse', 'refs/tags/v9.8.7^{commit}'), checked[1]);
  } else {
    assert.notEqual(result.status, 0, output); assert.match(output, /all 3 release attempts.*rerun/);
    assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9.8.7'), '');
  }
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/hub/release-lock'), '', output);
});

for (const races of [1, 3]) test(`CLI handles ${races} server-side push-time advance${races === 1 ? '' : 's'}`, t => {
  const f = cliFixture(t); const bin = join(f.root, 'bin'); const hooks = join(f.root, 'hooks'); mkdirSync(hooks);
  writeFileSync(join(bin, 'mise'), `#!/bin/sh\nif [ "$*" = 'run check' ]; then git rev-parse HEAD >> '${f.root}/checked'; fi\n`); chmodSync(join(bin, 'mise'), 0o755);
  const hook = join(hooks, 'pre-push');
  writeFileSync(hook, `#!/bin/sh\ninput=$(cat)\ncase "$input" in *refs/heads/main*) ;; *) exit 0;; esac\nn=0; [ ! -e '${f.root}/races' ] || n=$(cat '${f.root}/races');\nif [ "$n" -lt ${races} ]; then n=$((n+1)); printf '%s' "$n" > '${f.root}/races';\n git -C '${f.b}' fetch -q origin main && git -C '${f.b}' merge -q --ff-only origin/main || exit 1;\n printf '%s\\n' "$n" > '${f.b}/raced-file'; git -C '${f.b}' add raced-file && git -C '${f.b}' commit -qm race && git -C '${f.b}' -c core.hooksPath=/dev/null push -q origin HEAD:main || exit 1;\nfi\n`); chmodSync(hook, 0o755);
  f.sh(f.a, 'config', 'core.hooksPath', hooks);
  const result = f.release(); const output = result.stdout + result.stderr;
  const checked = readFileSync(join(f.root, 'checked'), 'utf8').trim().split('\n');
  assert.equal(checked.length, races === 1 ? 2 : 3, output);
  if (races === 1) {
    assert.equal(result.status, 0, output);
    assert.equal(f.remote('rev-parse', 'refs/heads/main'), checked[1]);
    assert.equal(f.remote('rev-parse', 'refs/tags/v9.8.7^{commit}'), checked[1]);
  } else {
    assert.notEqual(result.status, 0, output); assert.match(output, /all 3 release attempts.*rerun/);
    assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/tags/v9.8.7'), '');
  }
  assert.equal(f.remote('for-each-ref', '--format=%(objectname)', 'refs/hub/release-lock'), '', output);
});

test('unchanged main publishes the checked commit and tag atomically', async t => {
  const f = fixture(t); const checked = [];
  const result = await f.candidate({ check: async sha => checked.push(sha) });
  assert.deepEqual(checked, [result.commit]); f.verify(result.commit);
});

test('successful publication reaches pre-receive as one branch-and-tag transaction', async t => {
  const f = fixture(t); const ledger = join(f.root, 'received');
  const hook = join(f.root, 'origin.git/hooks/pre-receive');
  writeFileSync(hook, `#!/bin/sh\nprintf 'BEGIN\\n' >> '${ledger}'\nwhile read old new ref; do printf '%s %s %s\\n' "$old" "$new" "$ref" >> '${ledger}'; done\n`); chmodSync(hook, 0o755);
  const result = await f.candidate(); f.verify(result.commit);
  const records = readFileSync(ledger, 'utf8').trim().split('\n');
  assert.equal(records.length, 3); assert.equal(records[0], 'BEGIN');
  assert.equal(records.filter(line => line.endsWith('refs/heads/main')).length, 1);
  assert.equal(records.filter(line => line.endsWith(`refs/tags/${tag}`)).length, 1);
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

test('an identical tag injected before push cannot produce a main-only transaction', async t => {
  const f = fixture(t); const ledger = join(f.root, 'received');
  const hook = join(f.root, 'origin.git/hooks/pre-receive');
  writeFileSync(hook, `#!/bin/sh\nprintf 'BEGIN\\n' >> '${ledger}'\nwhile read old new ref; do printf '%s %s %s\\n' "$old" "$new" "$ref" >> '${ledger}'; done\n`); chmodSync(hook, 0o755);
  let injected = false;
  const run = (args, options) => {
    if (!injected && args[0] === 'push' && args.includes('--atomic')) {
      injected = true; f.sh(f.a, 'push', '-q', 'origin', `refs/tags/${tag}:refs/tags/${tag}`);
    }
    return f.run(args, options);
  };
  await assert.rejects(f.candidate({ run }), /outcome is unknown.*exists on origin/);
  assert.equal(f.ref('refs/heads/main'), f.base);
  const records = readFileSync(ledger, 'utf8').trim().split('\n');
  assert.equal(records.filter(line => line === 'BEGIN').length, 1);
  assert.equal(records.length, 2); assert.match(records[1], /refs\/tags\/v1\.2\.99$/);
});

test('tag appearing after push advertisement is rejected by server atomic compare-and-swap', async t => {
  const f = fixture(t); const ledger = join(f.root, 'received');
  const recv = join(f.root, 'origin.git/hooks/pre-receive');
  writeFileSync(recv, `#!/bin/sh\nprintf 'BEGIN\\n' >> '${ledger}'\nwhile read old new ref; do printf '%s %s %s\\n' "$old" "$new" "$ref" >> '${ledger}'; done\n`); chmodSync(recv, 0o755);
  const hooks = join(f.root, 'hooks'); mkdirSync(hooks); const hook = join(hooks, 'pre-push');
  writeFileSync(hook, `#!/bin/sh\ngit -c core.hooksPath=/dev/null push -q origin refs/tags/${tag}:refs/tags/${tag}\n`); chmodSync(hook, 0o755);
  f.sh(f.a, 'config', 'core.hooksPath', hooks);
  await assert.rejects(f.candidate(), /outcome is unknown.*exists on origin/);
  assert.equal(f.ref('refs/heads/main'), f.base);
  const records = readFileSync(ledger, 'utf8').trim().split('\n');
  assert.equal(records.filter(line => line === 'BEGIN').length, 2);
  assert.equal(records.filter(line => line.endsWith('refs/heads/main')).length, 1);
});

test('the effective pre-push hook is chained and may reject the paired update', async t => {
  const f = fixture(t); const hook = join(f.root, 'guard'); mkdirSync(hook);
  writeFileSync(join(hook, 'pre-push'), '#!/bin/sh\nexit 1\n'); chmodSync(join(hook, 'pre-push'), 0o755);
  f.sh(f.a, 'config', 'core.hooksPath', hook);
  await assert.rejects(f.candidate(), /atomic publication (?:rejected or unsupported|outcome is unknown)/);
  assert.equal(f.ref('refs/heads/main'), f.base); assert.equal(f.ref(`refs/tags/${tag}`), '');
});

test('a deliberately non-executable pre-push hook is ignored like Git', async t => {
  const f = fixture(t); const hooks = join(f.root, 'disabled-hook'); mkdirSync(hooks);
  const hook = join(hooks, 'pre-push');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o644);
  f.sh(f.a, 'config', 'core.hooksPath', hooks);
  const result = await f.candidate(); f.verify(result.commit);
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
  await assert.rejects(f.candidate(), /atomic publication (?:rejected or unsupported|outcome is unknown)/);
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
