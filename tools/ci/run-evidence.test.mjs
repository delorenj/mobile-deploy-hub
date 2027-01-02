import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prune, restore, retain } from './lib/run-evidence.mjs';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'run-evidence-'));
  const android = join(root, 'out/android');
  await mkdir(join(android, 'editions/free'), { recursive: true });
  await writeFile(join(android, 'hub-receipt-android.json'), '{"a":1}');
  await writeFile(join(android, 'app.apk'), 'apk');
  await writeFile(join(android, 'app.aab'), 'aab');
  await writeFile(join(android, 'app.aab.sha256'), 'x  app.aab\n');
  await writeFile(join(android, 'editions/free/app.apk'), 'free');
  await writeFile(join(android, 'build.log'), 'log');
  const env = { HUB_RUN_EVIDENCE_ROOT: join(root, 'store'), GITHUB_REPOSITORY: 'delorenj/app', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1' };
  return { root, android, env };
}

test('retained evidence comes back on a rerun in the layout the recovery readers expect', async () => {
  const { root, android, env } = await fixture();
  retain({ env, kind: 'release-recovery', from: android });
  retain({ env, kind: 'play-recovery', from: android });
  retain({ env, kind: 'play-bundle:app.aab', from: android });
  const into = join(root, 'out/recovery-42-2');
  assert.deepEqual(restore({ env: { ...env, GITHUB_RUN_ATTEMPT: '2' }, into }), ['play-bundle', 'play-recovery-1', 'release-recovery-1']);
  assert.equal(await readFile(join(into, 'release-recovery-1/editions/free/app.apk'), 'utf8'), 'free');
  assert.ok(!existsSync(join(into, 'release-recovery-1/build.log')), 'release evidence is receipts and APKs only');
  assert.ok(existsSync(join(into, 'play-recovery-1/build.log')), 'play evidence is the whole android directory');
  assert.ok(existsSync(join(into, 'play-bundle/app.aab.sha256')));
  assert.ok(!existsSync(join(into, 'play-bundle/app.apk')));
});

test('a per-attempt name is never overwritten, the bundle is, and nothing to keep fails', async () => {
  const { root, android, env } = await fixture();
  retain({ env, kind: 'release-recovery', from: android });
  assert.throws(() => retain({ env, kind: 'release-recovery', from: android }), /already retained/);
  retain({ env, kind: 'play-bundle:app.aab', from: android });
  retain({ env, kind: 'play-bundle:app.aab', from: android });
  assert.throws(() => retain({ env, kind: 'play-bundle:missing.aab', from: android }), /no files/);
  assert.throws(() => retain({ env, kind: 'play-bundle:../x', from: android }), /unknown evidence/);
  assert.throws(() => retain({ env: { ...env, GITHUB_REPOSITORY: '../x' }, kind: 'play-recovery', from: android }), /GITHUB_REPOSITORY/);
  assert.deepEqual(restore({ env: { ...env, GITHUB_RUN_ID: '43' }, into: join(root, 'empty') }), []);
});

test('only the newest release before this run keeps its builds; receipts and newer runs are never touched', async () => {
  const { android, env } = await fixture();
  const as = run => ({ ...env, GITHUB_RUN_ID: run }), held = run => join(env.HUB_RUN_EVIDENCE_ROOT, 'delorenj/app', run);
  const apk = run => existsSync(join(held(run), 'release-recovery-1/editions/free/app.apk'));
  retain({ env: as('7'), kind: 'release-recovery', from: android });
  retain({ env: as('7'), kind: 'play-recovery', from: android });
  retain({ env: as('100'), kind: 'release-recovery', from: android });
  assert.ok(apk('7'), 'the release before this run is kept');
  retain({ env: as('101'), kind: 'play-recovery', from: android });   // a run that never reached its release
  assert.ok(!apk('7') && !existsSync(join(held('7'), 'play-recovery-1/app.aab')), 'two releases back is gone, numbers compared as numbers');
  assert.ok(existsSync(join(held('7'), 'release-recovery-1/hub-receipt-android.json')), 'receipts stay');
  retain({ env: as('102'), kind: 'play-recovery', from: android });
  assert.ok(apk('100') && existsSync(join(held('101'), 'play-recovery-1/app.apk')), 'an unfinished run never pushes out the last release');
  assert.deepEqual(prune(as('7')), [], 'a rerun of an old run touches nothing newer');
});
