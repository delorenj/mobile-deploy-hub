import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliver } from './commands/deliver.mjs';
import { release } from './commands/android.mjs';
import { publishPages, pruneVersions } from './lib/s3.mjs';
import { assertPublicText, isAnonymous } from './lib/access.mjs';
import { notesKey, notesText, plannedNotes } from './lib/release-notes.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { hermetic, sampleLatest } from './test-fixtures.mjs';

hermetic();
const { policy } = loadPolicy();
const repo = 'delorenj/tower-of-lost-things', slug = policy.apps[repo].slug;
const sha = 'b'.repeat(40), prev = 'c'.repeat(40);
const note = (words = 'Original words', commit = sha, version = '0.2.2') => ({ schema: 1, version, commit, previous_version: '0.2.1', previous_commit: prev, status: 'authored', entries: [{ version, kind: 'app', whats_new: [words], try: ['Try the screen'], limitations: ['No offline mode'] }] });

// Review reproductions, inverted to assert integrity. The object transport, gh,
// Android inspectors, HOME, locks and events are private fixtures, never live I/O.
function fixture(t, { objects = new Map(), version = '0.2.2', commit = sha } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mobi9-regression-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'app'), out = join(home, 'out');
  mkdirSync(cwd); mkdirSync(join(out, 'receipts'), { recursive: true });
  writeFileSync(join(cwd, 'mobile-deploy.json'), JSON.stringify({ schema: 2, project: { slug, name: 'Tower' }, version: { read: 'true', bump: 'true' }, android: { package: policy.apps[repo].android.package, export: 'true', artifact: 'artifacts/App.apk', signer_sha256: policy.apps[repo].android.signer_sha256 }, ios: { bundle: policy.apps[repo].ios.bundle, device: 'true', device_artifact: 'App.xcarchive' } }));
  const planFile = join(out, 'receipts/hub-receipt-plan.json');
  const writePlan = value => writeFileSync(planFile, JSON.stringify({ lane: 'plan', version, sha: commit, ...(value === undefined ? {} : { release_notes: value }) }));
  writePlan(note('Original words', commit, version));
  writeFileSync(join(out, 'receipts/hub-receipt-ios.json'), JSON.stringify({ lane: 'ios', outcome: 'success', version, ipa: { verified: true, sha256: 'd'.repeat(64), bytes: 9, build: '5', sent: false, staged_name: null }, delivery: { platform: 'ios', status: 'installed' } }));
  const writes = [];
  const fetchImpl = async url => {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:9012');
    const key = String(url).split('/builds/')[1];
    return objects.has(key) ? { ok: true, status: 200, text: async () => objects.get(key) } : { ok: false, status: 404 };
  };
  const s3 = { putText(text, key) { assertPublicText(policy, key, text); objects.set(key, text); writes.push(key); }, put(file, key) { objects.set(key, readFileSync(file)); writes.push(key); }, remove(key) { objects.delete(key); writes.push(`rm ${key}`); }, list(prefix) { return [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, bytes]) => ({ key, size: Buffer.byteLength(bytes) })); } };
  const env = { PATH: process.env.PATH, HOME: home, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '777', GITHUB_SHA: commit, HUB_LOCK_DIR: join(home, 'locks'), HUB_EVENT_DIR: join(home, 'events'), HUB_NEEDS: JSON.stringify({ plan: { result: 'success' }, ios: { result: 'success' } }) };
  const config = { cwd, out, manifest: 'mobile-deploy.json', version, buildSha: commit, androidCode: '5', scope: 'ios', dryRun: false };
  const run = () => deliver(config, { env, home, fetchImpl, s3Factory: async () => s3, log: () => {} });
  function prepareRelease() {
    const bin = join(home, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/usr/bin/env node\nimport {appendFileSync} from "node:fs";const a=process.argv.slice(2);appendFileSync(process.env.GH_CAPTURE,JSON.stringify(a)+"\\n");if(a[0]==="api"){console.log("true");process.exit(0)}if(a[0]==="release"&&a[1]==="view")process.exit(1);if(a[0]==="release"&&a[1]==="create"&&process.env.GH_FAIL==="1")process.exit(1);\n');
    chmodSync(join(bin, 'gh'), 0o755);
    Object.assign(env, { PATH: `${bin}:${env.PATH}`, GH_TOKEN: 'fixture-only', GH_CAPTURE: join(home, 'gh.jsonl') });
    mkdirSync(join(out, 'android')); writeFileSync(join(out, 'android/App.apk'), 'fixture APK'); writeFileSync(join(out, 'android/hub-receipt-android.json'), '{}');
    return () => release(config, { env, fetchImpl, s3Factory: async () => s3 });
  }
  return { home, cwd, out, planFile, writePlan, objects, writes, env, config, s3, fetchImpl, run, prepareRelease };
}

for (const failed of [false, true]) test(`F1 frozen notes survive intervening delivery and prune after ${failed ? 'failed' : 'successful'} Release`, async t => {
  const objects = new Map();
  const f = fixture(t, { objects, version: '0.2.3', commit: 'f'.repeat(40) });
  const publish = f.prepareRelease();
  if (failed) { f.env.GH_FAIL = '1'; await assert.rejects(publish()); delete f.env.GH_FAIL; } else await publish();
  const key = notesKey(slug, '0.2.3'), frozen = objects.get(key);
  assert.ok(frozen);
  const old = fixture(t, { objects });
  await old.run(); // real deliver invokes real pruneVersions
  assert.equal(objects.get(key), frozen);
  assert.ok(!old.writes.includes(`rm ${key}`));
  // Notes alone must not enlarge either binary retention set.
  for (let n = 0; n < policy.delivery.s3.keep_apk + 2; n++) {
    const v = `0.1.${n}`;
    objects.set(`${slug}/${v}/${slug}-${v}-${n + 1}.apk`, 'fixture');
    objects.set(`${slug}/${v}/${slug}-${v}-${n + 1}.ipa`, 'fixture');
  }
  const oldestNotes = notesKey(slug, '0.1.0'); objects.set(oldestNotes, '{}');
  pruneVersions({ s3: f.s3, policy, slug, latest: JSON.parse(objects.get(`${slug}/latest.json`)) });
  assert.equal(objects.get(key), frozen);
  assert.ok(objects.has(oldestNotes));
  assert.ok(!objects.has(`${slug}/0.1.0/${slug}-0.1.0-1.apk`));
  assert.ok(!objects.has(`${slug}/0.1.0/${slug}-0.1.0-1.ipa`));
  rmSync(f.planFile); await publish(); await f.run();
  assert.equal(objects.get(key), frozen);
  f.writePlan({ ...note('Contradictory candidate', 'f'.repeat(40), '0.2.3'), previous_version: '0.2.0', previous_commit: '0'.repeat(40) });
  await publish(); await f.run();
  assert.equal(objects.get(key), frozen);
  assert.match(objects.get(`${slug}/index.html`), /Original words/);
  assert.doesNotMatch(readFileSync(f.env.GH_CAPTURE, 'utf8'), /Contradictory candidate/);
});

test('F2 present malformed notes refuse Release and delivery; only absent property admits legacy', async t => {
  const f = fixture(t), publish = f.prepareRelease();
  for (const value of [null, false, 0, '', [], {}, { ...note(), previous_commit: null }]) {
    f.writePlan(value);
    await assert.rejects(publish(), /release notes/);
    await assert.rejects(f.run(), /release notes/);
    assert.deepEqual(f.writes, []);
  }
  assert.doesNotMatch(readFileSync(f.env.GH_CAPTURE, 'utf8'), /"create"/);
  f.writePlan(note()); await f.run();
  const frozen = f.objects.get(notesKey(slug, '0.2.2'));
  f.writePlan(null); await assert.rejects(f.run(), /release notes/);
  assert.equal(f.objects.get(notesKey(slug, '0.2.2')), frozen);
  const old = fixture(t); old.writePlan(undefined); await old.run();
  assert.equal(JSON.parse(old.objects.get(notesKey(slug, '0.2.2'))).provenance, 'legacy');
});

test('F3 legacy saved provenance renders unknown without mutation; new plans still require exact endpoints', async t => {
  const f = fixture(t);
  const old = { ...note(), previous_commit: null };
  const key = notesKey(slug, '0.2.2'), bytes = `${JSON.stringify(old, null, 4)}\n`;
  f.objects.set(key, bytes);
  const ambiguous = { ...note('Old', '9'.repeat(40), '0.1.9'), previous_version: null, previous_commit: null };
  f.objects.set(notesKey(slug, '0.1.9'), JSON.stringify(ambiguous));
  f.objects.set(`${slug}/0.1.9/${slug}-0.1.9-1.apk`, 'fixture history');
  await publishPages({ s3: f.s3, policy, slug, latest: sampleLatest(), env: f.env, fetchImpl: f.fetchImpl });
  const page = f.objects.get(`${slug}/index.html`);
  assert.match(page, /0.2.1 \(previous revision unknown\) → 0.2.2/);
  assert.match(page, /previous published build unknown → 0.1.9/);
  assert.doesNotMatch(page, /first published build/);
  assert.match(notesText(old), /previous revision unknown/);
  assert.match(notesText(ambiguous), /previous published build unknown/);
  assert.equal(f.objects.get(key), bytes);
  assert.throws(() => plannedNotes({ version: '0.2.2', sha, release_notes: old }, null, { current: '0.2.2', commit: sha }), /exact revision/);
});

// The review's Earshot edition-only path: newer device pointer stays put while a
// separately published beta must still pass canonical note validation.
function publicEdition(f) {
  const appRepo = 'delorenj/earshot', appSlug = 'earshot', app = policy.apps[appRepo], pin = app.android.editions.beta;
  writeFileSync(join(f.cwd, 'mobile-deploy.json'), JSON.stringify({ schema: 2, project: { slug: appSlug, name: 'Earshot' }, version: { read: 'true', bump: 'true' }, android: { package: app.android.package, export: 'true', artifact: 'artifacts/App.apk', signer_sha256: app.android.signer_sha256, editions: { beta: { package: pin.package, export: 'true', artifact: 'artifacts/Beta.apk', signer_sha256: pin.signer_sha256, public: { title: 'Public beta' } } } } }));
  const staging = join(f.home, '.cache/mobile-deploy-hub/staging/delorenj-earshot/777/android');
  mkdirSync(join(staging, 'editions/beta'), { recursive: true });
  const digest = text => createHash('sha256').update(text).digest('hex');
  for (const [lane, name, text, subdir] of [['android', 'earshot-0.2.2-5.apk', 'device', ''], ['android-edition-beta', 'earshot-beta-0.2.2-5.apk', 'beta', 'editions/beta']]) {
    writeFileSync(join(staging, subdir, name), text);
    writeFileSync(join(f.out, `receipts/hub-receipt-${lane}.json`), JSON.stringify({ lane, outcome: 'success', version: '0.2.2', staged: { name, sha256: digest(text) }, delivery: { platform: 'android', status: 'pending' } }));
  }
  const sdk = join(f.home, 'sdk/build-tools/35.0.0'); mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, 'apksigner'), `#!/bin/sh\nprintf 'Signer #1 certificate SHA-256 digest: ${pin.signer_sha256}\\n'\n`);
  writeFileSync(join(sdk, 'aapt2'), `#!/bin/sh\ncase "$*" in *beta*) pkg='${pin.package}';; *) pkg='${app.android.package}';; esac\nprintf "package: name='%s' versionCode='5' versionName='0.2.2'\\n" "$pkg"\n`);
  for (const name of ['apksigner', 'aapt2']) chmodSync(join(sdk, name), 0o755);
  Object.assign(f.env, { GITHUB_REPOSITORY: appRepo, ANDROID_HOME: join(f.home, 'sdk'), JAVA_HOME: join(f.home, 'java'), HUB_NEEDS: JSON.stringify({ plan: { result: 'success' }, android: { result: 'success' } }) });
  f.config.scope = 'android';
  const latest = sampleLatest({ slug: appSlug, name: 'Earshot', version: '0.2.3', commit: 'f'.repeat(40), ios: null });
  latest.android = { ...latest.android, package: app.android.package, version: '0.2.3', code: 6, commit: latest.commit, key: 'earshot/0.2.3/earshot-0.2.3-6.apk', url: 'https://s3.delo.sh/builds/earshot/0.2.3/earshot-0.2.3-6.apk', quickdrop: null };
  f.objects.set('earshot/latest.json', JSON.stringify(latest));
  return notesKey(appSlug, '0.2.2');
}

test('F4 edition-only delivery refuses missing/malformed plan and foreign snapshot before edition publication', async t => {
  for (const problem of ['missing', 'null', 'foreign']) {
    const f = fixture(t), key = publicEdition(f);
    if (problem === 'null') f.writePlan(null); else rmSync(f.planFile);
    if (problem === 'foreign') f.objects.set(key, JSON.stringify(note('Foreign', 'a'.repeat(40))));
    await assert.rejects(f.run(), /edition.*not published/);
    assert.ok(!f.writes.some(key => key.startsWith('earshot/editions/')));
    assert.ok(!f.objects.has('earshot/editions/beta/latest.json'));
  }
});

test('F4 published edition links exact validated canonical snapshot without publicizing private words or granting access', async t => {
  const f = fixture(t), key = publicEdition(f);
  await f.run();
  const frozen = f.objects.get(key), pageKey = 'earshot/editions/beta/index.html';
  const page = f.objects.get(pageKey);
  assert.match(page, /href="\.\.\/\.\.\/0.2.2\/release-notes.json"/);
  assert.match(page, new RegExp(sha));
  assert.match(page, /Access requires the app/);
  assert.doesNotMatch(page, /Original words|Try the screen|No offline mode|X-Amz|earshot\/0.2.2\/earshot-/);
  assert.equal(isAnonymous(policy, key), false);
  assert.equal(isAnonymous(policy, pageKey), true);
  assert.equal(isAnonymous(policy, 'earshot/0.2.2/earshot-0.2.2-5.apk'), false);
  assertPublicText(policy, pageKey, page);
  f.writePlan(note('Changed words')); await f.run();
  assert.equal(f.objects.get(key), frozen);
  rmSync(f.planFile); await f.run();
  assert.equal(f.objects.get(key), frozen);
});
