// MOBI-95: the hub keeps the current build and nothing older (lib/retention.mjs, policy delivery.s3, the Mac outbox).
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropRunFolder, githubRunState, handoffExpiryMs, maxRunFolderAgeMs, pruneHandoffFolders, pruneRunFolders, removeWithin, rerunWindowMs, retireHandoffFolder, sweepBudgetMs, sweepLookups, touchRunFolder } from './lib/retention.mjs';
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

test('observation: retiring a handoff does not exclude an already-open producer', () => {
  const root = tree(['own-app/50']);
  let fd;
  try {
    const path = join(root, 'own-app/50/export/build.tgz');
    fd = openSync(path, 'a');
    assert.equal(retireHandoffFolder(root, { ...env, GITHUB_RUN_ATTEMPT: '1' }), true);
    writeSync(fd, '-after-retire');
    closeSync(fd); fd = undefined;
    const retired = readdirSync(join(root, 'own-app')).find(name => name.startsWith('.retired-'));
    assert.equal(readFileSync(join(root, 'own-app', retired, 'export/build.tgz'), 'utf8'), 'x-after-retire');
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(root, { recursive: true, force: true });
  }
});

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

test('legacy retired generations remain without producer exclusion', () => {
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
    const now = Date.now() + handoffExpiryMs + 1000;
    const stateOf = (_, run) => run === '49' ? null : ({ status: 'completed', conclusion: 'success', createdMs: now - handoffExpiryMs - 1000, endedMs: now - 5 * 60 * 60_000 });
    const removed = pruneHandoffFolders({ root, apps, env, now, stateOf });
    assert.deepEqual(removed, []);
    assert.equal(readFileSync(join(root, 'own-app/50/new-export'), 'utf8'), 'new');
    assert.ok(existsSync(join(root, 'own-app/49/export/build.tgz')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('legacy sweep leaves unfenced paths and rejects root symlink', () => {
  const root = tree(['own-app/50', 'other-app/7']);
  try {
    retireHandoffFolder(root, { ...env, GITHUB_RUN_ATTEMPT: '1' });
    retireHandoffFolder(root, { GITHUB_REPOSITORY: 'other/app', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1' });
    const logs = [];
    const now = Date.now() + handoffExpiryMs + 1000;
    const stateOf = () => ({ status: 'completed', conclusion: 'failure', createdMs: now - handoffExpiryMs - 1000, endedMs: now - 5 * 60 * 60_000 });
    const result = pruneHandoffFolders({ root, apps: ['own/app', 'own-app/extra', 'other/app'], now, stateOf, log: text => logs.push(text), remove: path => { if (path.includes('other-app')) throw new Error('injected denial'); rmSync(path, { recursive: true }); } });
    assert.deepEqual(result, []);
    assert.deepEqual(logs, []);
    const link = `${root}-link`;
    symlinkSync(root, link);
    try {
      assert.throws(() => pruneHandoffFolders({ root: link, apps: [] }), /refuses/);
      assert.throws(() => retireHandoffFolder(link, { ...env, GITHUB_RUN_ATTEMPT: '1' }), /refuses/);
    } finally { unlinkSync(link); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A v2 generation is written while its run is alive, so an expired run's folder is at least as old as the run's end.
const aged = (root, paths, at = Date.now() - handoffExpiryMs - 1000) => { for (const path of paths) utimesSync(join(root, path), new Date(at), new Date(at)); };

test('v2 sweep warns on a deletion failure and continues with other expired generations', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const root = tree([`.v2/other-app/7/1/${id}`, `.v2/other-app/8/1/${id}`]);
  const logs = [];
  const old = Date.now() - handoffExpiryMs - 1000;
  aged(root, [`.v2/other-app/7/1/${id}`, `.v2/other-app/8/1/${id}`]);
  try {
    const removed = pruneHandoffFolders({ root, apps: ['other/app'], env, stateOf: () => ({ status: 'completed', conclusion: 'failure', createdMs: old, endedMs: old }), log: line => logs.push(line), remove: path => { if (path.includes('/7/')) throw new Error('fixture denial'); rmSync(path, { recursive: true }); } });
    assert.deepEqual(removed, [`other-app/8/1/${id}`]);
    assert.equal(existsSync(join(root, `.v2/other-app/7/1/${id}`)), true);
    assert.equal(existsSync(join(root, `.v2/other-app/8/1/${id}`)), false);
    assert.ok(logs.some(line => line.includes('::warning::') && line.includes('fixture denial')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('v2 sweep isolates malformed app and run paths from valid siblings', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const root = tree([`.v2/good-app/7/1/${id}`, `.v2/good-app/8/1/${id}`]);
  const outside = tree(['untouched/1']);
  const logs = [];
  const old = Date.now() - handoffExpiryMs - 1000;
  aged(root, [`.v2/good-app/7/1/${id}`, `.v2/good-app/8/1/${id}`]);
  try {
    symlinkSync(outside, join(root, '.v2/bad-app'));
    symlinkSync(outside, join(root, '.v2/good-app/7/2'));
    const removed = pruneHandoffFolders({ root, apps: ['bad/app', 'good/app'], env, stateOf: () => ({ status: 'completed', conclusion: 'success', createdMs: old, endedMs: old }), log: line => logs.push(line) });
    assert.ok(removed.includes(`good-app/8/1/${id}`));
    assert.ok(existsSync(join(outside, 'untouched/1/export/build.tgz')));
    assert.ok(logs.some(line => line.includes('bad-app')));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('v2 sweep asks GitHub only about runs that still hold a folder old enough to go', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const root = tree([`.v2/other-app/7/1/${id}`, `.v2/other-app/8/1/${id}`, `.v2/other-app/9/1/${id}`, `.v2/other-app/9/2/${other}`]);
  const old = Date.now() - handoffExpiryMs - 1000;
  try {
    aged(root, [`.v2/other-app/7/1/${id}`, `.v2/other-app/9/1/${id}`]); // 8 is recent; 9 was written again by a recent attempt
    for (const run of ['10', '11']) mkdirSync(join(root, `.v2/other-app/${run}/1`), { recursive: true }); // what a successful lane leaves
    mkdirSync(join(root, '.v2/other-app/12'));
    const asked = [];
    const removed = pruneHandoffFolders({ root, apps: ['other/app'], env, stateOf: (_, run) => { asked.push(run); return { status: 'completed', conclusion: 'success', createdMs: old, endedMs: old }; } });
    assert.deepEqual(asked, ['7']);
    assert.deepEqual(removed, [`other-app/7/1/${id}`]);
    for (const path of [`8/1/${id}`, `9/1/${id}`, `9/2/${other}`]) assert.ok(existsSync(join(root, '.v2/other-app', path)), path);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('v2 sweep never holds the device lock past its limits, and later lanes reach the rest', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const runs = Array.from({ length: 25 }, (_, i) => String(100 + i));
  const paths = runs.map(run => `.v2/other-app/${run}/1/${id}`);
  const root = tree(paths);
  aged(root, paths);
  try {
    const logs = [], seen = new Set();
    let asked = 0;
    const sweep = (run, extra = {}) => pruneHandoffFolders({ root, apps: ['other/app'], env: { ...env, GITHUB_RUN_ID: String(run) }, log: line => logs.push(line), stateOf: (_, r) => { asked++; seen.add(r); return null; }, ...extra });
    assert.deepEqual(sweep(50), []);
    assert.equal(asked, sweepLookups);
    assert.ok(logs.some(line => line.includes(`stopped after ${sweepLookups} GitHub reads`)));
    for (let run = 51; run < 75; run++) sweep(run);
    assert.equal(seen.size, 25, 'runs GitHub will not show us never hide the others for good');

    // Every read is slow: the time limit ends the sweep, and no read may outlast what is left of it.
    let time = 0;
    const timeouts = [];
    sweep(50, { lookups: 100, clock: () => time, stateOf: (_, r, timeoutMs) => { timeouts.push(timeoutMs); time += timeoutMs; return null; } });
    assert.deepEqual(timeouts, [30_000, 30_000]);
    assert.equal(time, sweepBudgetMs);

    // A slow removal ends it too: what is left stays whole.
    time = 0;
    const old = Date.now() - handoffExpiryMs - 1000;
    const removed = sweep(50, { clock: () => time, stateOf: () => ({ status: 'completed', conclusion: 'success', createdMs: old, endedMs: old }), remove: path => { time += sweepBudgetMs; rmSync(path, { recursive: true }); } });
    assert.equal(removed.length, 1);
    assert.equal(paths.filter(path => existsSync(join(root, path, 'export/build.tgz'))).length, 24);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('v2 sweep checks its time while it looks and while it removes, and later lanes finish', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const path = `.v2/other-app/7/1/${id}`;
  const root = tree([path]);
  const outside = tree(['untouched/1']);
  const old = Date.now() - handoffExpiryMs - 1000;
  const logs = [];
  const done = { status: 'completed', conclusion: 'success', createdMs: old, endedMs: old };
  // A clock that moves on by 1 ms every time it is read: the budget is how many checks the sweep may make.
  let checks = 0;
  const sweep = (run, extra = {}) => { checks = 0; return pruneHandoffFolders({ root, apps: ['other/app'], env: { ...env, GITHUB_RUN_ID: String(run) }, log: line => logs.push(line), clock: () => checks++, budgetMs: 100, stateOf: () => done, ...extra }); };
  const files = () => readdirSync(join(root, path, 'export')).length;
  try {
    for (let i = 0; i < 300; i++) writeFileSync(join(root, path, `export/file-${i}`), 'x');
    symlinkSync(join(outside, 'untouched/1'), join(root, path, 'link'));
    aged(root, [path]);

    // Time for 100 checks and 301 files: the real remover stops part way, and the folder keeps its age.
    assert.deepEqual(sweep(50), []);
    assert.ok(files() > 200 && files() < 301, `${files()} files are left`);
    assert.ok(checks <= 105, `${checks} checks`);
    assert.ok(logs.some(line => line.includes('out of time')));
    assert.ok(statSync(join(root, path)).mtimeMs <= old + 1000);

    // 500 empty run folders beside it, far more than one lane can look into: lanes that each start elsewhere still finish it.
    for (let run = 1000; run < 1500; run++) mkdirSync(join(root, `.v2/other-app/${run}/1`), { recursive: true });
    let removed = [];
    let lanes = 0;
    while (!removed.length && lanes < 2004) {
      removed = sweep(5000 + lanes++);
      assert.ok(checks <= 105, `${checks} checks`);
    }
    assert.deepEqual(removed, [`other-app/7/1/${id}`]);
    assert.ok(lanes > 1);
    assert.ok(logs.some(line => line.includes('stopped at its time limit')));
    assert.equal(existsSync(join(root, path)), false);
    assert.ok(existsSync(join(outside, 'untouched/1/export/build.tgz')), 'a link is removed, not what it points at');

    // Every attempt folder it looks into is a check, also when all of them are empty.
    for (let attempt = 1; attempt <= 1000; attempt++) mkdirSync(join(root, `.v2/other-app/8/${attempt}`), { recursive: true });
    for (let run = 1000; run < 1500; run++) rmSync(join(root, `.v2/other-app/${run}`), { recursive: true });
    sweep(50, { budgetMs: 100_000 });
    assert.ok(checks > 1000, `${checks} checks`);
    sweep(50);
    assert.ok(checks <= 105, `${checks} checks`);

    // Without time the remover takes nothing, not even an empty folder.
    mkdirSync(join(outside, 'empty'));
    for (const folder of ['untouched/1', 'empty']) assert.equal(removeWithin(join(outside, folder), () => 0), false);
    assert.ok(existsSync(join(outside, 'untouched/1/export/build.tgz')) && existsSync(join(outside, 'empty')));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('v2 sweep puts a folder\'s age back when its removal fails half way, and the next lane finishes it', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const path = `.v2/other-app/7/1/${id}`;
  const root = tree([path]);
  const old = Date.now() - handoffExpiryMs - 1000;
  const logs = [];
  const sweep = extra => pruneHandoffFolders({ root, apps: ['other/app'], env, log: line => logs.push(line), stateOf: () => ({ status: 'completed', conclusion: 'success', createdMs: old, endedMs: old }), ...extra });
  try {
    writeFileSync(join(root, path, 'first'), 'x');
    aged(root, [path]);
    assert.deepEqual(sweep({ remove: folder => { unlinkSync(join(folder, 'first')); throw new Error('fixture denial'); } }), []);
    assert.ok(logs.some(line => line.includes('::warning::') && line.includes('fixture denial')));
    assert.ok(statSync(join(root, path)).mtimeMs <= old + 1000);
    assert.deepEqual(sweep(), [`other-app/7/1/${id}`]);

    // If the age cannot go back either, the log says so.
    logs.length = 0;
    mkdirSync(join(root, path), { recursive: true });
    aged(root, [path]);
    const moved = join(root, 'moved');
    sweep({ remove: folder => { renameSync(folder, moved); symlinkSync(moved, folder); throw new Error('fixture denial'); } });
    assert.ok(logs.some(line => line.includes('could not put back the age')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('collector host login drops job tokens without modifying caller env', () => {
  const run = { id: 7, repository: { full_name: 'other/app' }, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z' };
  const input = { GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture2', HOME: '/fake' };
  const result = githubRunState('other/app', '7', input, (_cmd, _args, options) => {
    assert.equal('GH_TOKEN' in options.env, false); assert.equal('GITHUB_TOKEN' in options.env, false);
    return { status: 0, stdout: JSON.stringify(run) };
  }, { handoff: true, hostLogin: true });
  assert.equal(result.status, 'completed');
  assert.equal(input.GH_TOKEN, 'fixture');
});

test('retired sweep retains colliding policy identity', () => {
  const root = tree(['a-b-c/50']);
  try {
    retireHandoffFolder(root, { GITHUB_REPOSITORY: 'a-b/c', GITHUB_RUN_ID: '50', GITHUB_RUN_ATTEMPT: '1' });
    assert.deepEqual(pruneHandoffFolders({ root, apps: ['a-b/c', 'a/b-c'], now: Date.now() + handoffExpiryMs + 1000 }), []);
    assert.equal(readdirSync(join(root, 'a-b-c')).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('GitHub identity, workflow and token failures fail closed', () => {
  const run = { id: 7, repository: { full_name: 'other/app' }, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z' };
  const invoke = value => () => ({ status: 0, stdout: JSON.stringify(value) });
  const state = (value, id = '7') => githubRunState('other/app', id, { GH_TOKEN: 'fixture' }, invoke(value), { handoff: true });
  assert.equal(githubRunState('other/app', '7', {}, invoke(run)), null);
  assert.equal(state({ ...run, id: 8 }), null);
  assert.equal(state({ ...run, repository: { full_name: 'wrong/app' } }), null);
  assert.equal(state({ ...run, path: '.github/workflows/other.yml' }), null);
  assert.equal(githubRunState('other/app', '7', { GH_TOKEN: 'fixture' }, () => ({ status: 1 }), { handoff: true }), null);
  assert.equal(state(run).createdMs, Date.parse(run.created_at));
});

test('cross-app legacy folders all remain until there is producer exclusion', () => {
  const root = tree(['own-app/50', 'other-app/1', 'other-app/2', 'other-app/3', 'other-app/4', 'other-app/5']);
  try {
    const now = Date.now() + handoffExpiryMs + 1000;
    const terminal = { status: 'completed', conclusion: 'failure', createdMs: now - handoffExpiryMs - 1000, endedMs: now - 5 * 60 * 60_000 };
    const states = { 1: terminal, 2: { ...terminal, status: 'queued' }, 3: { ...terminal, status: 'in_progress' }, 4: null, 5: { ...terminal, createdMs: now - handoffExpiryMs + 1000 } };
    const removed = pruneHandoffFolders({ root, apps: ['own/app', 'other/app'], env, now, stateOf: (_, run) => states[run] ?? null });
    assert.deepEqual(removed, []);
    assert.deepEqual(left(root), ['other-app/1', 'other-app/2', 'other-app/3', 'other-app/4', 'other-app/5', 'own-app/50']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('suspended scan never queries or removes a run', () => {
  const root = tree(['other-app/7']);
  try {
    const now = Date.now() + handoffExpiryMs + 1000;
    const terminal = { status: 'completed', conclusion: 'failure', createdMs: now - handoffExpiryMs - 1000, endedMs: now - 5 * 60 * 60_000 };
    let calls = 0;
    assert.deepEqual(pruneHandoffFolders({ root, apps: ['other/app'], now, stateOf: () => ++calls === 1 ? terminal : { ...terminal, status: 'queued' } }), []);
    assert.equal(calls, 0);
    assert.ok(existsSync(join(root, 'other-app/7/export/build.tgz')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the ios lane retains its handoff for job-level reruns and prunes before it starts', () => {
  const source = readFileSync(new URL('./commands/ios.mjs', import.meta.url), 'utf8');
  assert.match(source, /pruneHandoffFolders\(\{ root: join\(home, devices\.mac\.handoff_dir\)/);
  assert.doesNotMatch(source, /retireHandoffFolder\(|dropRunFolder\(/);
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

test('successful staging sweep retains exact iOS bytes for downstream reruns', () => {
  const home = mkdtempSync(join(tmpdir(), 'hub-staging-rerun-'));
  try {
    const root = join(home, 'staging');
    const ipa = join(root, 'own-app/45/ios/build.ipa');
    mkdirSync(join(root, 'own-app/45/ios'), { recursive: true });
    writeFileSync(ipa, 'exact');
    const devices = { linux: { staging_dir: 'staging' } };
    pruneStaging(devices, { home, env, stateOf: () => ({ status: 'completed', conclusion: 'success' }) });
    assert.equal(readFileSync(ipa, 'utf8'), 'exact');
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
