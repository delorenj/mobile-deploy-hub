// MOBI-79: Play uploads of one app in the order their codes were planned (lib/play-order.mjs). Every case runs against a
// temp lock dir with a fake clock and sleep, so nothing waits for real and nothing touches ~/.cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearPlayOrder, markPlayUploaded, notePlayOrder, playOrderDeadline, playUploaded, playOrderDir, playOrderNotes, PLAY_ORDER_RESERVE_MS, PLAY_ORDER_TTL_MS, PLAY_ORDER_WAIT_MS, waitForLowerCodes } from './lib/play-order.mjs';
import { rearmPlayOrder } from './commands/android.mjs';

const PKG = 'io.example.app';
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'play-order-'));
  const run = id => ({ HUB_LOCK_DIR: dir, GITHUB_REPOSITORY: 'delorenj/example-app', GITHUB_RUN_ID: String(id), GITHUB_RUN_ATTEMPT: '1' });
  return { dir, run, done: () => rmSync(dir, { recursive: true, force: true }) };
};
const clock = (start = Date.parse('2026-12-10T06:00:00Z')) => {
  let at = start;
  return { now: () => at, advance: ms => { at += ms; }, sleep: ms => { at += ms; return Promise.resolve(); } };
};

test('a note names the run, the package and the planned code, expires at the ceiling, and is a no-op outside a run (MOBI-79)', () => {
  const s = scratch();
  try {
    const c = clock();
    const logs = [];
    const record = notePlayOrder({ pkg: PKG, code: '5', env: s.run(100), now: c.now, log: line => logs.push(line) });
    assert.deepEqual({ ...record, noted_at: undefined, expires_at: undefined }, { format: 1, package: PKG, code: 5, run_key: 'delorenj--example-app--100', repo: 'delorenj/example-app', run: '100', noted_at: undefined, expires_at: undefined });
    assert.equal(Date.parse(record.expires_at) - Date.parse(record.noted_at), PLAY_ORDER_TTL_MS);
    assert.equal(PLAY_ORDER_TTL_MS, 180 * 60_000, 'the Reservation ceiling');
    assert.ok(logs.some(line => line.startsWith(`HUB_PLAY_ORDER_NOTED ${PKG} versionCode=5 run=delorenj--example-app--100`)));
    assert.deepEqual(readdirSync(playOrderDir(PKG, s.run(100))), ['delorenj--example-app--100.json']);
    assert.equal(notePlayOrder({ pkg: PKG, code: 6, env: { HUB_LOCK_DIR: s.dir }, now: c.now, log() {} }), null, 'no run, no note');
    assert.equal(notePlayOrder({ pkg: PKG, code: 'x', env: s.run(101), now: c.now, log() {} }), null, 'no code, no note');
  } finally { s.done(); }
});

test('an upload waits while another run\'s lower code of the same package is noted, and goes as soon as it clears (MOBI-79)', async () => {
  const s = scratch();
  try {
    const c = clock();
    notePlayOrder({ pkg: PKG, code: 5, env: s.run(100), now: c.now, log() {} });
    notePlayOrder({ pkg: PKG, code: 6, env: s.run(101), now: c.now, log() {} });
    let sleeps = 0;
    const logs = [];
    // Run A (5) uploads during B's second poll and clears its note.
    const sleep = ms => { sleeps += 1; c.advance(ms); if (sleeps === 2) clearPlayOrder({ pkg: PKG, env: s.run(100), log() {} }); return Promise.resolve(); };
    const waited = await waitForLowerCodes({ pkg: PKG, code: '6', env: s.run(101), now: c.now, sleep, log: line => logs.push(line) });
    assert.deepEqual([waited.timed_out, waited.ahead, waited.waited_ms], [false, [], 30_000]);
    assert.match(logs[0], /^HUB_PLAY_ORDER_WAIT io\.example\.app versionCode=6: lower codes of this app are still to upload: 5 \(delorenj--example-app--100\); waiting up to 25 min so Play gets them first$/);
    assert.match(logs.at(-1), /^HUB_PLAY_ORDER_CLEAR io\.example\.app versionCode=6/);
    // A lower code never waits for a higher one, and nothing waits for its own note.
    const never = () => assert.fail('no wait');
    assert.deepEqual(await waitForLowerCodes({ pkg: PKG, code: 6, env: s.run(101), now: c.now, sleep: never, log() {} }), { waited_ms: 0, ahead: [], timed_out: false });
    notePlayOrder({ pkg: PKG, code: 7, env: s.run(102), now: c.now, log() {} });
    assert.equal((await waitForLowerCodes({ pkg: PKG, code: 6, env: s.run(101), now: c.now, sleep: never, log() {} })).waited_ms, 0, 'a higher note holds nobody');
    // Another package's notes are another app's.
    notePlayOrder({ pkg: 'io.example.other', code: 1, env: s.run(103), now: c.now, log() {} });
    assert.equal((await waitForLowerCodes({ pkg: PKG, code: 6, env: s.run(101), now: c.now, sleep: never, log() {} })).waited_ms, 0);
  } finally { s.done(); }
});

test('the wait is bounded: a lower code that never uploads delays the upload, never stops it (MOBI-79)', async () => {
  const s = scratch();
  try {
    const c = clock();
    notePlayOrder({ pkg: PKG, code: 5, env: s.run(100), now: c.now, log() {} });
    const logs = [];
    const waited = await waitForLowerCodes({ pkg: PKG, code: 6, env: s.run(101), now: c.now, sleep: c.sleep, log: line => logs.push(line) });
    assert.equal(PLAY_ORDER_WAIT_MS, 25 * 60_000);
    assert.deepEqual([waited.timed_out, waited.ahead.map(note => note.code), waited.waited_ms], [true, [5], PLAY_ORDER_WAIT_MS]);
    assert.match(logs.at(-1), /^HUB_PLAY_ORDER_TIMEOUT io\.example\.app versionCode=6: still ahead after 25 min: 5 \(delorenj--example-app--100\); uploading now \(Play's maximum still decides\)/);
  } finally { s.done(); }
});

test('an expired, unreadable or foreign note holds nobody, and an expired one is removed (MOBI-79)', async () => {
  const s = scratch();
  try {
    const c = clock();
    notePlayOrder({ pkg: PKG, code: 5, env: s.run(100), now: c.now, log() {} });
    const dir = playOrderDir(PKG, s.run(100));
    writeFileSync(join(dir, 'torn.json'), '{"format":1,');
    writeFileSync(join(dir, 'foreign.json'), JSON.stringify({ format: 1, package: 'io.example.other', code: 1, run_key: 'x', expires_at: '2999-01-01T00:00:00Z' }));
    c.advance(PLAY_ORDER_TTL_MS);
    assert.deepEqual(playOrderNotes({ pkg: PKG, env: s.run(101), now: c.now }), []);
    assert.equal(existsSync(join(dir, 'delorenj--example-app--100.json')), false, 'the expired note is gone');
    assert.equal((await waitForLowerCodes({ pkg: PKG, code: 6, env: s.run(101), now: c.now, sleep: () => assert.fail('no wait'), log() {} })).waited_ms, 0);
  } finally { s.done(); }
});

test('clearing removes only this run\'s notes: of one package, or (announce) of every package (MOBI-79)', () => {
  const s = scratch();
  try {
    const c = clock();
    notePlayOrder({ pkg: PKG, code: 5, env: s.run(100), now: c.now, log() {} });
    notePlayOrder({ pkg: 'io.example.store', code: 5, env: s.run(100), now: c.now, log() {} });
    notePlayOrder({ pkg: PKG, code: 6, env: s.run(101), now: c.now, log() {} });
    assert.equal(clearPlayOrder({ pkg: PKG, env: s.run(100), log() {} }), 1);
    assert.deepEqual(playOrderNotes({ pkg: PKG, env: s.run(100), now: c.now }).map(note => note.code), [6], 'the other run\'s note stays');
    notePlayOrder({ pkg: PKG, code: 5, env: s.run(100), now: c.now, log() {} });
    const logs = [];
    assert.equal(clearPlayOrder({ env: s.run(100), log: line => logs.push(line) }), 2, 'announce clears the run everywhere');
    assert.deepEqual(playOrderNotes({ pkg: 'io.example.store', env: s.run(100), now: c.now }), []);
    assert.deepEqual(playOrderNotes({ pkg: PKG, env: s.run(100), now: c.now }).map(note => note.code), [6]);
    assert.ok(logs.every(line => line.startsWith('HUB_PLAY_ORDER_CLEARED ')));
    assert.equal(clearPlayOrder({ env: s.run(100), log() {} }), 0, 'nothing left: a no-op');
    assert.equal(clearPlayOrder({ env: { HUB_LOCK_DIR: s.dir }, log() {} }), 0, 'outside a run: a no-op');
  } finally { s.done(); }
});

test('the wait never runs past the android job\'s deadline less the upload\'s reserve, so GitHub never kills the job mid-wait (MOBI-79 review)', async () => {
  const s = scratch();
  try {
    const c = clock();
    const began = c.now() - 30 * 60_000;
    // A 45-minute job that started 30 minutes ago: 15 left, 10 reserved for the upload and the Release, so 5 to wait.
    const deadline = playOrderDeadline({ env: { HUB_JOB_TIMEOUT_MINUTES: '45' }, start: () => began });
    assert.equal(deadline, began + 45 * 60_000 - PLAY_ORDER_RESERVE_MS);
    assert.equal(playOrderDeadline({ env: {}, start: () => began }), null, 'no known timeout: the wait keeps its own bound');
    assert.equal(playOrderDeadline({ env: { HUB_JOB_TIMEOUT_MINUTES: 'soon' }, start: () => began }), null);
    notePlayOrder({ pkg: PKG, code: 5, env: s.run(100), now: c.now, log() {} });
    const logs = [];
    const waited = await waitForLowerCodes({ pkg: PKG, code: 6, env: s.run(101), now: c.now, sleep: c.sleep, deadline, log: line => logs.push(line) });
    assert.deepEqual([waited.timed_out, waited.waited_ms], [true, 5 * 60_000]);
    assert.match(logs[0], /waiting up to 5 min \(the job's deadline, less the upload's reserve\) so Play gets them first$/);
    assert.match(logs.at(-1), /^HUB_PLAY_ORDER_TIMEOUT io\.example\.app versionCode=6: still ahead after 5 min \(the job's deadline/);
    // A job already past its deadline does not wait at all.
    const late = await waitForLowerCodes({ pkg: PKG, code: 6, env: s.run(101), now: c.now, sleep: () => assert.fail('no wait'), deadline: c.now() - 1, log() {} });
    assert.deepEqual([late.timed_out, late.waited_ms], [true, 0]);
  } finally { s.done(); }
});

test('a rerun\'s android lane notes the run\'s code again (the plan does not rerun); a dry run, a run without Play or without a bundle does not (MOBI-79 review)', () => {
  const s = scratch();
  try {
    const manifest = { android: { package: 'io.example.app', bundle_artifact: 'artifacts/App.aab' } };
    const policy = { apps: { 'delorenj/example-app': { android: { package: 'io.example.app', store_package: 'io.example.store' } } } };
    const env = s.run(100);
    const real = { dryRun: false, play: true, androidCode: '5' };
    for (const [why, config, m] of [['dry run', { ...real, dryRun: true }, manifest], ['no Play', { ...real, play: false }, manifest], ['no code', { ...real, androidCode: '' }, manifest], ['no bundle', real, { android: { package: 'io.example.app' } }]]) {
      assert.equal(rearmPlayOrder({ config, manifest: m, policy, env, log() {} }), null, why);
    }
    assert.deepEqual(readdirSync(s.dir), []);
    const logs = [];
    const note = rearmPlayOrder({ config: real, manifest, policy, env, log: line => logs.push(line) });
    assert.deepEqual([note.package, note.code, note.run_key], ['io.example.store', 5, 'delorenj--example-app--100'], 'the store package, as the Play step waits on it');
    assert.equal(playOrderNotes({ pkg: 'io.example.store', env }).length, 1);
    assert.equal(rearmPlayOrder({ config: real, manifest, policy: null, env, log: line => logs.push(line) }), null, 'a broken policy never fails the lane');
    assert.match(logs.at(-1), /^::warning::HUB_PLAY_ORDER_NOTE_FAILED /);
    // An earlier attempt uploaded 5 and a later step failed: the rerun never notes 5 again (re-review).
    clearPlayOrder({ env, log() {} });
    assert.equal(markPlayUploaded({ pkg: 'io.example.store', code: 5, env }), true);
    assert.equal(rearmPlayOrder({ config: real, manifest, policy, env, log: line => logs.push(line) }), null);
    assert.match(logs.at(-1), /^HUB_PLAY_ORDER_SKIPPED io\.example\.store versionCode=5: an earlier attempt of this run already uploaded it/);
    assert.deepEqual(playOrderNotes({ pkg: 'io.example.store', env }), [], 'the mark is not a note');
    assert.equal(playUploaded({ pkg: 'io.example.store', code: 6, env }), false, 'another code is not marked');
    assert.equal(playUploaded({ pkg: 'io.example.store', code: 5, env: s.run(101) }), false, 'another run is not marked');
    // An expired mark is swept with the notes.
    const later = () => Date.now() + PLAY_ORDER_TTL_MS + 1;
    assert.equal(playUploaded({ pkg: 'io.example.store', code: 5, env, now: later }), false);
    playOrderNotes({ pkg: 'io.example.store', env, now: later });
    assert.deepEqual(readdirSync(playOrderDir('io.example.store', env)), []);
  } finally { s.done(); }
});
