// op-forward (tools/hosts/mac/op-forward, MOBI-104): the Mac runners' `op`, forwarded to op-router on big-chungus.
// A fake ssh runs the remote command locally against a fake op, so these tests need neither a Mac nor a network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const shim = join(here, 'mac', 'op-forward');

function rig() {
  const root = mkdtempSync(join(tmpdir(), 'opfwd-'));
  const fakeOp = join(root, 'fake-op');
  // Records argv (one per line, NUL-free) and answers like op-router would.
  writeFileSync(fakeOp, `#!/bin/bash
printf '%s\\n' "$@" > "${root}/argv"
case "$1" in
  read) case "$*" in *missing*) echo "[ERROR] no such item" >&2; exit 1 ;; esac
    case "$*" in *multi*) printf 'line1\nline2\n' ;; *) printf 'SECRET:%s' "\${@: -1}" ;; esac
    case " $* " in *" -n "*|*" --no-newline "*) ;; *) printf '\n' ;; esac ;;
  inject) printf 'INJECTED:'; cat ;;
  whoami) echo "op-router" ;;
  *) echo "other:$*" ;;
esac
`);
  chmodSync(fakeOp, 0o755);
  const fakeSsh = join(root, 'fake-ssh');
  // ssh <opts...> host cmd: the last argument is the remote command line, run by a POSIX shell like sshd would.
  writeFileSync(fakeSsh, `#!/bin/bash
printf '%s\\n' "$@" > "${root}/ssh-argv"
[ -f "${root}/unreachable" ] && exit 255
exec bash -c "\${@: -1}"
`);
  chmodSync(fakeSsh, 0o755);
  const env = { ...process.env, OP_FORWARD_SSH: fakeSsh, OP_FORWARD_OP: fakeOp, OP_FORWARD_HOST: 'testhost' };
  const run = (args, opts = {}) => spawnSync('bash', [shim, ...args], { env: { ...env, ...(opts.env ?? {}) }, input: opts.input ?? '', encoding: 'utf8', cwd: root });
  const argv = () => readFileSync(join(root, 'argv'), 'utf8').split('\n').slice(0, -1);
  return { root, run, argv };
}

test('read to stdout forwards the exact argv, quotes and spaces included', () => {
  const { run, argv } = rig();
  const ref = "op://DeLoSecrets/App Store Connect API Key/it's $HOME `x`";
  const r = run(['read', '--no-newline', ref]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `SECRET:${ref}`);
  assert.deepEqual(argv(), ['read', '--no-newline', ref]);
  assert.equal(run(['read', ref]).stdout, `SECRET:${ref}\n`);
});

test('read --out-file writes the value here at 0600, prints the path, and never forwards the local flags', () => {
  const { root, run, argv } = rig();
  const out = join(root, 'sub', 'key.p8');
  const r = run(['read', '-n', '--out-file', out, 'op://V/i/f']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), out);
  assert.equal(readFileSync(out, 'utf8'), 'SECRET:op://V/i/f');
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.deepEqual(argv(), ['read', '-n', 'op://V/i/f']);
});

test('read --out-file without -n still writes the exact bytes (no appended newline)', () => {
  const { root, run, argv } = rig();
  const out = join(root, 'cert');
  const r = run(['read', '--out-file', out, 'op://V/i/multi']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(out, 'utf8'), 'line1\nline2\n');
  assert.deepEqual(argv(), ['read', '--no-newline', 'op://V/i/multi']);
});

test('read --out-file refuses an existing file without --force, replaces it with --force and honours --file-mode', () => {
  const { root, run } = rig();
  const out = join(root, 'existing');
  writeFileSync(out, 'old');
  const refused = run(['read', '-o', out, 'op://V/i/f']);
  assert.notEqual(refused.status, 0);
  assert.equal(readFileSync(out, 'utf8'), 'old');
  const forced = run(['read', '-o', out, '--force', '--file-mode', '0640', 'op://V/i/f']);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(readFileSync(out, 'utf8'), 'SECRET:op://V/i/f');
  assert.equal(statSync(out).mode & 0o777, 0o640);
});

test('a failed remote read leaves no file and keeps the status and the error', () => {
  const { root, run } = rig();
  const out = join(root, 'never');
  const r = run(['read', '-o', out, 'op://V/missing/f']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no such item/);
  assert.equal(existsSync(out), false);
});

test('inject reads --in-file here and sends it as stdin', () => {
  const { root, run, argv } = rig();
  const tpl = join(root, 'tpl');
  writeFileSync(tpl, 'key={{ op://V/i/f }}');
  const r = run(['inject', '-i', tpl]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'INJECTED:key={{ op://V/i/f }}');
  assert.deepEqual(argv(), ['inject']);
});

test('run resolves op:// values from the environment and --env-file remotely, then runs the command here', () => {
  const { root, run } = rig();
  const envFile = join(root, '.env.op');
  writeFileSync(envFile, '# c\nexport FROM_FILE="op://V/file/f"\nPLAIN=plain\n');
  const r = run(['run', '--env-file', envFile, '--no-masking', '--', 'bash', '-c', 'printf "%s|%s|%s|%s" "$FROM_ENV" "$FROM_FILE" "$PLAIN" "$LEFT"'], { env: { FROM_ENV: 'op://V/env/f', LEFT: 'as-is' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'SECRET:op://V/env/f|SECRET:op://V/file/f|plain|as-is');
});

test('run keeps trailing newlines and masks resolved values in stdout and stderr unless --no-masking', () => {
  const { run } = rig();
  const cmd = ['bash', '-c', 'printf "[%s]" "$K"; echo "err $K" >&2'];
  const masked = run(['run', '--', ...cmd], { env: { K: 'op://V/i/multi' } });
  assert.equal(masked.status, 0, masked.stderr);
  assert.doesNotMatch(masked.stdout + masked.stderr, /line1|line2/);
  assert.match(masked.stdout, /concealed/);
  assert.match(masked.stderr, /^err .*concealed/);
  const plain = run(['run', '--no-masking', '--', ...cmd], { env: { K: 'op://V/i/multi' } });
  assert.equal(plain.stdout, '[line1\nline2\n]');
  const failing = run(['run', '--', 'bash', '-c', 'exit 7'], { env: { K: 'op://V/i/f' } });
  assert.equal(failing.status, 7);
});

test('other commands are forwarded verbatim with stdin, to the configured host with BatchMode', () => {
  const { root, run, argv } = rig();
  const r = run(['item', 'get', 'App Store Connect', '--format', 'json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'other:item get App Store Connect --format json');
  assert.deepEqual(argv(), ['item', 'get', 'App Store Connect', '--format', 'json']);
  const sshArgv = readFileSync(join(root, 'ssh-argv'), 'utf8');
  assert.match(sshArgv, /BatchMode=yes/);
  assert.match(sshArgv, /\ntesthost\n/);
});

test('an unreachable host fails with 255 and says where DeLoSecrets lives; there is no 1Password fallback', () => {
  const { root, run } = rig();
  writeFileSync(join(root, 'unreachable'), '');
  assert.equal(run(['read', 'op://V/i/f']).status, 255);
  const r = run(['read', '-o', join(root, 'x'), 'op://V/i/f']);
  assert.equal(r.status, 255);
  assert.match(r.stderr, /could not reach op-router on testhost/);
  assert.doesNotMatch(readFileSync(shim, 'utf8'), /^[^#]*\/usr\/local\/bin\/op/m);
});
