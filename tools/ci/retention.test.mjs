// MOBI-95: the hub keeps the current build and nothing older (lib/retention.mjs, policy delivery.s3, the Mac outbox).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropRunFolder, maxRunFolderAgeMs, pruneHandoffFolders, pruneRunFolders, rerunWindowMs, retireHandoffFolder, retiredAgeMs, touchRunFolder } from './lib/retention.mjs';
import { pruneStaging } from './commands/common.mjs';
import { keepInOutbox } from './commands/ios.mjs';

const env = { GITHUB_REPOSITORY: 'own/app', GITHUB_RUN_ID: '50' };

function tree(paths, { old = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hub-retention-'));
  for (const path of paths) { mkdirSync(join(root, path, 'export'), { recursive: true }); writeFileSync(join(root, path, 'export', 'build.tgz'), 'x'); }
  const then = new Date(Date.now() - maxRunFolderAgeMs - 60_000);
  for (const path of old) for (const part of ['export/build.tgz', 'export', '']) utimesSync(join(root, path, part), then, then);
  return root;
}
const left = root => readdirSync(root).flatMap(repo => readdirSync(join(root, repo)).map(run => `${repo}/${run}`)).sort();

test('this run, queued and running siblings and recent failures stay; succeeded runs go', () => {
  const states = {
    49: { status: 'queued', conclusion: null },        // a sibling waiting in the device Queue (AD-21)
    48: { status: 'in_progress', conclusion: null },
    47: { status: 'completed', conclusion: 'failure' }, // Re-run failed jobs may revive it
    46: { status: 'completed', conclusion: 'cancelled' },
    45: { status: 'completed', conclusion: 'success' },
  };
  const root = tree(['own-app/50', 'own-app/49', 'own-app/48', 'own-app/47', 'own-app/46', 'own-app/45', 'other-app/7']);
  try {
    const removed = pruneRunFolders({ root, env, stateOf: (full, run) => { assert.equal(full, 'own/app'); return states[run]; } });
    assert.deepEqual(removed, ['own-app/45']);
    assert.deepEqual(left(root), ['other-app/7', 'own-app/46', 'own-app/47', 'own-app/48', 'own-app/49', 'own-app/50'], "another app's recent folder stays");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a failure keeps its folder for the whole rerun window, whatever newer runs did', () => {
  const root = tree(['own-app/50', 'own-app/48', 'own-app/47']);
  try {
    const states = { 48: { status: 'completed', conclusion: 'failure' }, 47: { status: 'completed', conclusion: 'failure' } };
    pruneRunFolders({ root, env, stateOf: (_, run) => states[run] });
    assert.deepEqual(left(root), ['own-app/47', 'own-app/48', 'own-app/50']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a failure stays beyond 48 h while rerun safety is unknown', () => {
  const root = tree(['own-app/50', 'own-app/47', 'own-app/46'], { old: ['own-app/47'] });
  try {
    const now = Date.now();
    const states = {
      47: { status: 'completed', conclusion: 'failure', endedMs: now - 60 * 60_000 },         // input written 3 days ago, failed an hour ago
      46: { status: 'completed', conclusion: 'failure', endedMs: now - rerunWindowMs - 60_000 }, // its window is over
    };
    assert.deepEqual(pruneRunFolders({ root, env, now, stateOf: (_, run) => states[run] }), []);
    assert.deepEqual(left(root), ['own-app/46', 'own-app/47', 'own-app/50']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('age alone never takes unreadable runs, other apps, or queued and running runs', () => {
  const root = tree(['own-app/50', 'own-app/49', 'own-app/48', 'own-app/40', 'other-app/7', 'other-app/8'], { old: ['own-app/49', 'own-app/48', 'own-app/40', 'other-app/7'] });
  try {
    const states = { 49: { status: 'queued', conclusion: null }, 48: { status: 'in_progress', conclusion: null } };
    const removed = pruneRunFolders({ root, env, stateOf: (_, run) => states[run] ?? null });
    assert.deepEqual(removed.sort(), []);
    assert.deepEqual(left(root), ['other-app/7', 'other-app/8', 'own-app/40', 'own-app/48', 'own-app/49', 'own-app/50']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a started rerun marks its old folder used, so no other app takes it', () => {
  const root = tree(['other-app/7'], { old: ['other-app/7'] });
  try {
    assert.equal(touchRunFolder(root, { GITHUB_REPOSITORY: 'other/app', GITHUB_RUN_ID: '7' }), true);
    assert.deepEqual(pruneRunFolders({ root, env, stateOf: () => null }), []);
    assert.equal(touchRunFolder(root, { GITHUB_REPOSITORY: 'other/app', GITHUB_RUN_ID: '8' }), false, 'nothing to mark');
    for (const file of ['commands/ios.mjs', 'commands/deliver.mjs']) assert.match(readFileSync(new URL(`./${file}`, import.meta.url), 'utf8'), /touchRunFolder\(/, file);
    assert.doesNotMatch(readFileSync(new URL('./lib/handoff.mjs', import.meta.url), 'utf8'), /-mtime \+\d+[^\n]*rm -rf/, 'the export never deletes handoffs by age');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a recent write deep inside an old run folder keeps it', () => {
  const root = tree(['other-app/7'], { old: ['other-app/7'] });
  try {
    writeFileSync(join(root, 'other-app/7/export/build.tgz'), 'fresh');
    const fresh = new Date(); utimesSync(join(root, 'other-app/7/export/build.tgz'), fresh, fresh);
    const then = new Date(Date.now() - maxRunFolderAgeMs - 60_000);
    for (const part of ['export', '']) utimesSync(join(root, 'other-app/7', part), then, then);
    assert.deepEqual(pruneRunFolders({ root, env, stateOf: () => null }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a lane that succeeds drops its own folder; nothing else does', () => {
  const root = tree(['own-app/50', 'own-app/49']);
  try {
    assert.equal(dropRunFolder(root, env), true);
    assert.deepEqual(left(root), ['own-app/49']);
    assert.equal(dropRunFolder(root, env), false);
    assert.equal(dropRunFolder(root, {}), false, 'outside Actions it touches nothing');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('run-folder cleanup refuses symlinked repository and run paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-retention-boundary-'));
  try {
    const outside = join(root, 'outside');
    const handoff = join(root, 'handoff');
    mkdirSync(join(outside, '50'), { recursive: true });
    mkdirSync(handoff);
    writeFileSync(join(outside, '50', 'sentinel'), 'keep');
    symlinkSync(outside, join(handoff, 'own-app'));
    assert.throws(() => dropRunFolder(handoff, env), /refuses/);
    assert.throws(() => touchRunFolder(handoff, env), /refuses/);
    assert.ok(existsSync(join(outside, '50', 'sentinel')));
    unlinkSync(join(handoff, 'own-app'));
    mkdirSync(join(handoff, 'own-app'));
    symlinkSync(join(outside, '50'), join(handoff, 'own-app', '50'));
    assert.throws(() => dropRunFolder(handoff, env), /refuses/);
    assert.throws(() => touchRunFolder(handoff, env), /refuses/);
    assert.ok(existsSync(join(outside, '50', 'sentinel')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('retired generations from multiple apps prune independently of live rerun paths', () => {
  const root = tree(['own-app/50', 'other-app/7', 'own-app/49']);
  try {
    const a = { ...env, GITHUB_RUN_ATTEMPT: '1' };
    const b = { GITHUB_REPOSITORY: 'other/app', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '2' };
    assert.equal(retireHandoffFolder(root, a), true);
    assert.equal(retireHandoffFolder(root, b), true);
    mkdirSync(join(root, 'own-app/50'));
    writeFileSync(join(root, 'own-app/50/new-export'), 'new');
    const apps = ['own/app', 'other/app'];
    assert.deepEqual(pruneHandoffFolders({ root, apps }), []);
    const removed = pruneHandoffFolders({ root, apps, now: Date.now() + retiredAgeMs + 1000 });
    assert.equal(removed.length, 2);
    assert.equal(readFileSync(join(root, 'own-app/50/new-export'), 'utf8'), 'new');
    assert.ok(existsSync(join(root, 'own-app/49/export/build.tgz')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('retired sweep rejects ambiguous identity and root symlink; logs per-entry deletion failure', () => {
  const root = tree(['own-app/50', 'other-app/7']);
  try {
    retireHandoffFolder(root, { ...env, GITHUB_RUN_ATTEMPT: '1' });
    retireHandoffFolder(root, { GITHUB_REPOSITORY: 'other/app', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1' });
    const logs = [];
    const result = pruneHandoffFolders({ root, apps: ['own/app', 'own-app/extra', 'other/app'], now: Date.now() + retiredAgeMs + 1000, log: text => logs.push(text), remove: path => { if (path.includes('other-app')) throw new Error('injected denial'); rmSync(path, { recursive: true }); } });
    assert.equal(result.length, 1);
    assert.ok(logs.some(text => text.includes('injected denial')));
    const link = `${root}-link`;
    symlinkSync(root, link);
    try {
      assert.throws(() => pruneHandoffFolders({ root: link, apps: [] }), /refuses/);
      assert.throws(() => retireHandoffFolder(link, { ...env, GITHUB_RUN_ATTEMPT: '1' }), /refuses/);
    } finally { unlinkSync(link); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('retired sweep retains colliding policy identity', () => {
  const root = tree(['a-b-c/50']);
  try {
    retireHandoffFolder(root, { GITHUB_REPOSITORY: 'a-b/c', GITHUB_RUN_ID: '50', GITHUB_RUN_ATTEMPT: '1' });
    assert.deepEqual(pruneHandoffFolders({ root, apps: ['a-b/c', 'a/b-c'], now: Date.now() + retiredAgeMs + 1000 }), []);
    assert.equal(readdirSync(join(root, 'a-b-c')).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the ios lane drops its handoff only on success, and prunes before it starts', () => {
  const source = readFileSync(new URL('./commands/ios.mjs', import.meta.url), 'utf8');
  assert.match(source, /pruneHandoffFolders\(\{ root: join\(home, devices\.mac\.handoff_dir\)/);
  assert.match(source, /retireHandoffFolder\(join\(home, devices\.mac\.handoff_dir\), env, log\)/);
  assert.doesNotMatch(source, /finally \{[^}]*handoff_dir/, 'a failed run keeps its handoff for Re-run failed jobs');
});

test('deliver drops its staging only as its last step, after the receipt and the edition verdict', () => {
  const source = readFileSync(new URL('./commands/deliver.mjs', import.meta.url), 'utf8');
  assert.equal(source.match(/editionVerdict\(editions, track, [^\n]*\);\n\s+dropStaged\(staging, scope, devices, \{ home, env, log \}\);\n\s+return \{/g)?.length, 2, 'dry and real path');
  assert.equal(source.match(/rmSync\(join\(staging, platform\)/g)?.length, 1, 'only dropStaged removes staging');
});

test('staging: an empty run folder goes by rmdir, so a folder the other half just filled stays', () => {
  const home = mkdtempSync(join(tmpdir(), 'hub-staging-'));
  try {
    const root = join(home, 'staging');
    mkdirSync(join(root, 'other-app/9/ios'), { recursive: true });
    mkdirSync(join(root, 'other-app/10'), { recursive: true });
    pruneStaging({ linux: { staging_dir: 'staging' } }, { home, env, stateOf: () => null });
    assert.deepEqual(left(root), ['other-app/9']);
    const source = readFileSync(new URL('./commands/common.mjs', import.meta.url), 'utf8');
    assert.match(source, /rmdirSync\(join\(root, repo\.name, run\.name\)\)/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('staging: finished runs and emptied run folders go, a running sibling stays', () => {
  const home = mkdtempSync(join(tmpdir(), 'hub-staging-'));
  try {
    const devices = { linux: { staging_dir: 'staging' } };
    const root = join(home, 'staging');
    for (const path of ['own-app/50/android', 'own-app/49/ios', 'own-app/45/android']) mkdirSync(join(root, path), { recursive: true });
    mkdirSync(join(root, 'own-app/44'), { recursive: true });
    const states = { 49: { status: 'in_progress', conclusion: null }, 45: { status: 'completed', conclusion: 'success' }, 44: { status: 'completed', conclusion: 'failure' } };
    pruneStaging(devices, { home, env, stateOf: (_, run) => states[run] });
    assert.deepEqual(left(root), ['own-app/49', 'own-app/50'], 'the emptied failure folder goes; the failure keeps nothing to rerun');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('policy and outbox retain only the current build', () => {
  const policy = JSON.parse(readFileSync(new URL('./policy.json', import.meta.url)));
  assert.equal(policy.delivery.s3.keep_apk, 1);
  assert.equal(policy.delivery.s3.keep_ipa, 1);
  assert.equal(policy.delivery.quickdrop.keep, 1);
  const home = mkdtempSync(join(tmpdir(), 'hub-outbox-'));
  try {
    const ipa = join(home, 'source.ipa'); writeFileSync(ipa, 'ipa');
    const args = { ipa, home, devices: { mac: { outbox: 'outbox' } }, slug: 'app', log: () => {} };
    keepInOutbox({ ...args, version: '1.0.0', build: '1' });
    keepInOutbox({ ...args, version: '1.0.1', build: '2' });
    assert.deepEqual(readdirSync(join(home, 'outbox/app')), ['1.0.1-2.ipa']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('no hub code deletes a git tag or a Release record', () => {
  const sources = ['commands/android.mjs', 'commands/deliver.mjs', 'commands/ios.mjs', 'lib/github-release.mjs', 'lib/retention.mjs'];
  for (const file of sources) {
    const text = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /'release',\s*'delete'|git\/refs\/tags[^`'"]*['"`],\s*['"`]-X['"`],\s*['"`]DELETE|push[^\n]*--delete[^\n]*tag/, `${file} deletes a tag or a release`);
  }
});
