import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliver } from './commands/deliver.mjs';
import { release } from './commands/android.mjs';
import { publishPages } from './lib/s3.mjs';
import { appPage, editionPage } from './lib/pages.mjs';
import * as notesModule from './lib/release-notes.mjs';
const { notesKey, plannedNotes } = notesModule;
import { loadPolicy } from './lib/policy.mjs';
import { sampleLatest, hermetic } from './test-fixtures.mjs';

hermetic();
const { policy } = loadPolicy();
const slug = 'tower-of-lost-things';
const repo = 'delorenj/tower-of-lost-things';
const sha = 'b'.repeat(40);
const previous = 'c'.repeat(40);
const note = (words = 'Authored words', commit = sha, version = '0.2.2') => ({ schema: 1, version, commit, previous_version: '0.2.1', previous_commit: previous, status: 'authored', entries: [{ version, kind: 'app', whats_new: [words], try: ['Try the screen'], limitations: ['No offline mode'] }] });
const manifest = { schema: 2, project: { slug, name: 'Tower of Lost Things' }, version: { read: 'true', bump: 'true' }, android: { package: policy.apps[repo].android.package, export: 'true', artifact: 'artifacts/App.apk', signer_sha256: policy.apps[repo].android.signer_sha256 }, ios: { bundle: policy.apps[repo].ios.bundle, device: 'true', device_artifact: 'App.xcarchive' } };

function fixture(t, { version = '0.2.2', commit = sha, plan = note(), latest = null, saved = null, objects = new Map() } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mobi9-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'app');
  const out = join(root, 'out');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(out, 'receipts'), { recursive: true });
  writeFileSync(join(cwd, 'mobile-deploy.json'), JSON.stringify(manifest));
  if (plan !== null) writeFileSync(join(out, 'receipts/hub-receipt-plan.json'), JSON.stringify({ lane: 'plan', version, sha: commit, ...(plan === false ? {} : { release_notes: plan }) }));
  writeFileSync(join(out, 'receipts/hub-receipt-ios.json'), JSON.stringify({ lane: 'ios', outcome: 'success', version, ipa: { verified: true, sha256: 'd'.repeat(64), bytes: 9, build: '5', sent: false, staged_name: null }, delivery: { platform: 'ios', status: 'installed' } }));
  if (latest) objects.set(`${slug}/latest.json`, JSON.stringify(latest));
  if (saved) objects.set(notesKey(slug, version), saved);
  const writes = [];
  const fetchImpl = async url => {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:9012');
    const key = String(url).split('/builds/')[1];
    return objects.has(key) ? { status: 200, ok: true, text: async () => objects.get(key) } : { status: 404, ok: false };
  };
  const s3 = { putText(text, key) { writes.push(key); objects.set(key, text); }, put(file, key) { writes.push(key); objects.set(key, readFileSync(file)); }, remove(key) { writes.push(`rm ${key}`); objects.delete(key); }, list(prefix) { return [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, text]) => ({ key, size: Buffer.byteLength(text) })); } };
  const env = { PATH: process.env.PATH, HOME: root, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '777', GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: commit, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_NEEDS: JSON.stringify({ plan: { result: 'success' }, ios: { result: 'success' } }) };
  const config = { cwd, out, manifest: 'mobile-deploy.json', version, buildSha: commit, androidCode: '5', scope: 'ios', dryRun: false, platform: 'ios' };
  return { root, cwd, out, objects, writes, fetchImpl, s3, env, config, run: () => deliver(config, { env, home: root, fetchImpl, s3Factory: async () => s3, log: () => {} }) };
}

function newer() {
  const latest = sampleLatest({ version: '0.2.3', commit: 'f'.repeat(40) });
  latest.android = { ...latest.android, version: '0.2.3', code: 6, commit: latest.commit, key: `${slug}/0.2.3/${slug}-0.2.3-6.apk` };
  return latest;
}

test('plan range records exact prior revision, skipped entries, first build, and unknown older provenance separately', t => {
  const root = mkdtempSync(join(tmpdir(), 'mobi9-authored-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tools/ci'), { recursive: true });
  const entry = words => ({ kind: 'app', whats_new: [words], try: [], limitations: [] });
  writeFileSync(join(root, 'tools/ci/release-notes.json'), JSON.stringify({ schema: 1, releases: { '0.2.1': entry('Old'), '0.2.2': entry('Skipped unpublished'), '0.2.3': entry('Current') } }));
  const { authoredNotes, notesText } = notesModule;
  const normal = authoredNotes(root, { current: '0.2.3', previous: '0.2.1', previousCommit: previous, commit: sha });
  assert.deepEqual(normal.entries.map(item => item.version), ['0.2.2', '0.2.3']);
  assert.match(notesText(normal), new RegExp(`${previous}\\.\\.${sha}`));
  const first = authoredNotes(root, { current: '0.2.3', commit: sha });
  assert.equal(first.provenance, 'first');
  assert.match(notesText(first), /first published build/);
  const unknown = authoredNotes(root, { current: '0.2.3', previous: '0.2.4', previousCommit: previous, commit: sha });
  assert.equal(unknown.provenance, 'unknown');
  assert.match(notesText(unknown), /previous published build unknown/);
  assert.throws(() => authoredNotes(root, { current: '0.2.3', previous: '0.2.1', commit: sha }), /previous version needs its exact revision/);
});

test('missing plan transport refuses freezing; recovered authored plan and saved snapshot permit retry, genuine legacy is distinct', async t => {
  const f = fixture(t, { plan: null });
  await assert.rejects(f.run(), /plan receipt.*missing/);
  assert.deepEqual(f.writes, []);
  writeFileSync(join(f.out, 'receipts/hub-receipt-plan.json'), JSON.stringify({ lane: 'plan', version: '0.2.2', sha, release_notes: note() }));
  await f.run();
  assert.deepEqual(JSON.parse(f.objects.get(notesKey(slug, '0.2.2'))), note());
  const bytes = f.objects.get(notesKey(slug, '0.2.2'));
  f.objects.set(`${slug}/latest.json`, JSON.stringify(sampleLatest()));
  writeFileSync(join(f.out, 'receipts/hub-receipt-plan.json'), JSON.stringify({ lane: 'plan', version: '0.2.2', sha, release_notes: { ...note('Changed words'), previous_version: '0.1.0', previous_commit: 'e'.repeat(40) } }));
  await f.run();
  assert.equal(f.objects.get(notesKey(slug, '0.2.2')), bytes);
  rmSync(join(f.out, 'receipts/hub-receipt-plan.json'));
  await f.run();
  assert.equal(f.objects.get(notesKey(slug, '0.2.2')), bytes);
  const legacy = fixture(t, { plan: false });
  await legacy.run();
  assert.equal(JSON.parse(legacy.objects.get(notesKey(slug, '0.2.2'))).status, 'missing');
  assert.equal(JSON.parse(legacy.objects.get(notesKey(slug, '0.2.2'))).provenance, 'legacy');
  assert.match(legacy.objects.get(`${slug}/index.html`), /previous published build unknown/);
  assert.throws(() => plannedNotes({ lane: 'plan', version: '0.2.3', sha }, null, { current: '0.2.2', commit: sha }), /plan receipt does not match/);
});

test('delayed iOS after newer Android snapshots its own version and refuses foreign revision before writing', async t => {
  const f = fixture(t, { latest: newer() });
  await f.run();
  assert.equal(JSON.parse(f.objects.get(`${slug}/latest.json`)).ios.version, '0.2.2');
  assert.deepEqual(JSON.parse(f.objects.get(notesKey(slug, '0.2.2'))), note());
  assert.match(f.objects.get(`${slug}/index.html`), /Release notes · 0.2.2[\s\S]*Authored words/);
  const wrong = fixture(t, { latest: newer(), saved: JSON.stringify(note('Foreign', 'a'.repeat(40))) });
  await assert.rejects(wrong.run(), /match/);
  assert.deepEqual(wrong.writes, []);
});

test('delayed Android after newer iOS binds its own version and refuses foreign revision', async t => {
  const recent = sampleLatest({ version: '0.2.3', commit: 'f'.repeat(40) });
  recent.ios = { ...recent.ios, version: '0.2.3', build: '6', commit: recent.commit, key: null, url: null, manifest_url: null, install_url: null };
  const run = async saved => {
    const f = fixture(t, { latest: recent, saved });
    const content = `${policy.apps[repo].android.package} 0.2.2 5`;
    const apk = 'tower-of-lost-things-0.2.2-5.apk';
    const digest = createHash('sha256').update(content).digest('hex');
    const staging = join(f.root, '.cache/mobile-deploy-hub/staging/delorenj-tower-of-lost-things/777/android');
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, apk), content);
    writeFileSync(join(f.out, 'receipts/hub-receipt-android.json'), JSON.stringify({ lane: 'android', outcome: 'success', version: '0.2.2', staged: { name: apk, bytes: content.length, sha256: digest }, delivery: { platform: 'android', status: 'pending' } }));
    const sdk = join(f.root, 'sdk/build-tools/35.0.0');
    mkdirSync(sdk, { recursive: true });
    const signer = join(sdk, 'apksigner');
    const aapt = join(sdk, 'aapt2');
    writeFileSync(signer, `#!/bin/sh\necho 'Signer #1 certificate SHA-256 digest: ${policy.apps[repo].android.signer_sha256}'\n`);
    writeFileSync(aapt, `#!/bin/sh\necho "package: name='${policy.apps[repo].android.package}' versionCode='5' versionName='0.2.2'"\n`);
    chmodSync(signer, 0o755); chmodSync(aapt, 0o755);
    f.env.ANDROID_HOME = join(f.root, 'sdk');
    f.env.JAVA_HOME = join(f.root, 'java');
    f.env.HUB_NEEDS = JSON.stringify({ plan: { result: 'success' }, android: { result: 'success' } });
    f.config.scope = 'android';
    return f;
  };
  const f = await run(null);
  await f.run();
  assert.equal(JSON.parse(f.objects.get(`${slug}/latest.json`)).android.version, '0.2.2');
  assert.deepEqual(JSON.parse(f.objects.get(notesKey(slug, '0.2.2'))), note());
  const wrong = await run(JSON.stringify(note('Foreign', 'a'.repeat(40))));
  await assert.rejects(wrong.run(), /match/);
  assert.deepEqual(wrong.writes, []);
});

test('page regeneration loads both offered versions without APK history and rejects current SHA mismatch', async t => {
  const f = fixture(t, { latest: newer(), saved: JSON.stringify(note()) });
  f.objects.set(notesKey(slug, '0.2.3'), JSON.stringify(note('Newer Android', 'f'.repeat(40), '0.2.3')));
  await publishPages({ s3: f.s3, policy, slug, latest: newer(), env: f.env, fetchImpl: f.fetchImpl });
  assert.match(f.objects.get(`${slug}/index.html`), /Newer Android[\s\S]*Authored words/);
  f.objects.set(notesKey(slug, '0.2.2'), JSON.stringify(note('Wrong', 'a'.repeat(40))));
  f.writes.length = 0;
  await assert.rejects(publishPages({ s3: f.s3, policy, slug, latest: newer(), env: f.env, fetchImpl: f.fetchImpl }), /different revision/);
  assert.deepEqual(f.writes, []);
});

test('real Release refuses missing plan before gh and recovered plan supplies matching page text', async t => {
  const f = fixture(t, { plan: null });
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  const gh = join(bin, 'gh');
  writeFileSync(gh, '#!/usr/bin/env node\nimport { appendFileSync } from "node:fs";\nconst a=process.argv.slice(2);appendFileSync(process.env.GH_CAPTURE,JSON.stringify(a)+"\\n");if(a[0]==="api"){console.log("true");process.exit(0)}if(a[0]==="release"&&a[1]==="view")process.exit(1);\n');
  chmodSync(gh, 0o755);
  mkdirSync(join(f.out, 'android'), { recursive: true });
  writeFileSync(join(f.out, 'android/App.apk'), 'fixture APK bytes');
  writeFileSync(join(f.out, 'android/hub-receipt-android.json'), '{}');
  const capture = join(f.root, 'gh.jsonl');
  const env = { ...f.env, PATH: `${bin}:${f.env.PATH}`, GH_TOKEN: 'fixture-only', GH_CAPTURE: capture };
  await assert.rejects(release(f.config, { env, fetchImpl: f.fetchImpl }), /plan receipt.*missing/);
  assert.doesNotMatch(readFileSync(capture, 'utf8'), /"create"/);
  writeFileSync(join(f.out, 'receipts/hub-receipt-plan.json'), JSON.stringify({ lane: 'plan', version: '0.2.2', sha, release_notes: note() }));
  await release(f.config, { env, fetchImpl: f.fetchImpl, s3Factory: async () => f.s3 });
  assert.deepEqual(JSON.parse(f.objects.get(notesKey(slug, '0.2.2'))), note());
  const calls = readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse);
  const created = calls.find(args => args[0] === 'release' && args[1] === 'create');
  assert.match(created[created.indexOf('--notes') + 1], /0.2.1 → 0.2.2[\s\S]*Authored words/);
  const frozen = f.objects.get(notesKey(slug, '0.2.2'));
  writeFileSync(join(f.out, 'receipts/hub-receipt-plan.json'), JSON.stringify({ lane: 'plan', version: '0.2.2', sha, release_notes: note('Changed candidate') }));
  await release(f.config, { env, fetchImpl: f.fetchImpl, s3Factory: async () => f.s3 });
  assert.equal(f.objects.get(notesKey(slug, '0.2.2')), frozen, 'Release rerun must not rewrite the versioned snapshot');
  assert.match(readFileSync(capture, 'utf8'), /Authored words/);
  assert.doesNotMatch(readFileSync(capture, 'utf8'), /Changed candidate/);
  rmSync(join(f.out, 'receipts/hub-receipt-plan.json'));
  await release(f.config, { env, fetchImpl: f.fetchImpl, s3Factory: async () => f.s3 });
  assert.equal(f.objects.get(notesKey(slug, '0.2.2')), frozen);
  await f.run();
  assert.match(f.objects.get(`${slug}/index.html`), /Authored words/);
});

test('real Release rejects a same-version pointer with a conflicting revision before publication', async t => {
  const latest = sampleLatest({ commit: 'a'.repeat(40) });
  latest.android = { ...latest.android, commit: latest.commit };
  latest.ios = { ...latest.ios, commit: latest.commit };
  const f = fixture(t, { latest });
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  const capture = join(f.root, 'gh.jsonl');
  const gh = join(bin, 'gh');
  writeFileSync(gh, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GH_CAPTURE"\n[ "$1" = api ] && printf "true\\n"\n');
  chmodSync(gh, 0o755);
  mkdirSync(join(f.out, 'android'), { recursive: true });
  writeFileSync(join(f.out, 'android/App.apk'), 'fixture APK bytes');
  writeFileSync(join(f.out, 'android/hub-receipt-android.json'), '{}');
  await assert.rejects(release(f.config, { env: { ...f.env, GH_TOKEN: 'fixture-only', GH_CAPTURE: capture, PATH: `${bin}:${f.env.PATH}` }, fetchImpl: f.fetchImpl }), /different revision/);
  assert.doesNotMatch(readFileSync(capture, 'utf8'), /release create/);
});

test('pages show explicit empty sections, legacy absence, escaping and public edition stays scoped', () => {
  const empty = note();
  empty.entries[0] = { ...empty.entries[0], whats_new: [], try: [], limitations: [] };
  const html = appPage({ latest: sampleLatest(), releaseNotes: { '0.2.2': empty } });
  for (const heading of ["What's new", 'What to try', 'Known limitations']) assert.match(html, new RegExp(heading));
  assert.match(html, /None specified/);
  assert.match(appPage({ latest: sampleLatest(), history: [{ version: '0.1.0', code: 1, bytes: 1, url: 'javascript:alert(1)' }], access: { devicePublic: true } }), /<details><summary>0.1.0/);
  assert.doesNotMatch(appPage({ latest: sampleLatest(), history: [{ version: '0.1.0', code: 1, url: 'javascript:alert(1)' }], access: { devicePublic: true } }), /href="javascript:/);
  const pointer = { app: 'Tower', title: 'Free', version: '0.2.2', code: 5, package: 'io.example.free', key: `${slug}/editions/free/0.2.2/free.apk`, url: 'https://example.invalid/free.apk', bytes: 1, sha256: 'a'.repeat(64), sha256_url: 'https://example.invalid/free.apk.sha256', signer_sha256: 'c'.repeat(64), commit: sha, updated_at: '2026-11-29T00:00:00Z' };
  const publicPage = editionPage(pointer, { releaseNotes: note() });
  assert.match(publicPage, /href="\.\.\/\.\.\/0.2.2\/release-notes.json"/);
  assert.match(publicPage, /Access requires the app/);
  assert.doesNotMatch(publicPage, /Authored words/);
  assert.throws(() => editionPage(pointer, { releaseNotes: note('Foreign', 'a'.repeat(40)) }), /match/);
});
