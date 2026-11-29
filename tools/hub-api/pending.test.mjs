// Story 11.4 (AD-58, FR-20, FR-30): the pending fold. Pure rows drive opensPending/closesPending/foldPending and
// createPending's advance over the matrix; the log rows prime a fresh fold from a temp Event Log (the restart, the
// lookback cut, the chunked prime and its yields, the prime failure); the feed rows run createChangeFeed with the fold
// and prove the prime/tail boundary. A source scan proves the fold names no transport and no timer. Everything is
// hermetic: a temp HUB_EVENT_DIR per test, injected clocks and host ids.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVENT_MAX_BYTES, appendEvent, eventDir, followEvents } from '../ci/lib/events.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { strip } from '../ci/lib/source-scan.mjs';
import { createChangeFeed } from './changes.mjs';
import { closesPending, createPending, foldPending, opensPending } from './pending.mjs';

hermetic();

const T0 = Date.parse('2026-11-25T10:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 3600_000;
const iso = ms => new Date(ms).toISOString();
const policy = { signals: { pending_lookback_days: 30 } };
const HOST_ID = 'machine-1';

const opener = (run, { lock = 'adb', repo = 'o/app', ts = T0, holds, holds_more, blocked_by = 'agent-a (the QA lease)', resource = 's26', job = 'android' } = {}) => ({
  event: 'timeout', lock, reason: 'delivery-pending', ts: iso(ts), resource, blocked_by,
  claimant: { kind: 'deploy', holder: null, repo, run, attempt: '1', job },
  ...(holds === undefined ? {} : { holds }),
  ...(holds_more === undefined ? {} : { holds_more }),
});
const delivered = (run, { lock = 'adb', repo = 'o/app', version = '1.2.3', ts = T0 + MIN } = {}) => ({
  event: 'delivered', lock, ts: iso(ts), resource, by: 'catch-up',
  claimant: { kind: 'hub-job', holder: null, repo: null, run: null, attempt: null, job: null },
  delivery: { repo, run, version },
});
const resource = 's26';

function scratch(prefix = 'hub-api-pending-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const env = { PATH: process.env.PATH, HOME: root, HUB_EVENT_DIR: join(root, 'events'), HUB_LOCK_DIR: join(root, 'locks') };
  const logs = [];
  return { root, env, logs, log: line => logs.push(line), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// Writes events as real log lines, each at its own ts.
function writeLog(env, events, { hostId = HOST_ID } = {}) {
  for (const event of events) {
    const { ts, ...body } = event;
    appendEvent(body, { env, now: () => Date.parse(ts), hostId, log: () => {} });
  }
}

const foldOf = (f, extra = {}) => createPending({ env: f.env, policy, now: () => T0, hostId: HOST_ID, host: () => 'linux', log: f.log, ...extra });

// ---- the pure rules ----

test('a delivery-pending timeout opens one entry with its holds, and a second opener keeps the first', () => {
  const open = new Map();
  const holds = [{ role: 'holder', kind: 'agent', holder: 'agent-a', lease_id: 'l-1', why: 'device proof', since: iso(T0 - MIN), until: null }];
  foldPending(open, { id: 'h1/2026-11/0', event: opener('100', { holds }) }, { host: 'linux' });
  assert.equal(open.size, 1);
  const [entry] = open.values();
  assert.deepEqual(entry, {
    host: 'linux', event_id: 'h1/2026-11/0', at: iso(T0), lock: 'adb', resource: 's26',
    repo: 'o/app', run: '100', job: 'android', holds, holds_more: 0, blocked_by: 'agent-a (the QA lease)',
  });
  // A second opener with the same key keeps the first entry.
  foldPending(open, { id: 'h1/2026-11/50', event: opener('100', { ts: T0 + MIN, blocked_by: 'someone else' }) }, { host: 'linux' });
  assert.equal(open.size, 1);
  assert.equal([...open.values()][0].event_id, 'h1/2026-11/0');
});

test('entry keys keep lock, repo and run apart: o/app1#00 and o/app#100 are two entries', () => {
  const open = new Map();
  foldPending(open, { id: 'h1/2026-11/0', event: opener('100', { repo: 'o/app' }) }, { host: 'linux' });
  foldPending(open, { id: 'h1/2026-11/9', event: opener('00', { repo: 'o/app1' }) }, { host: 'linux' });
  assert.equal(open.size, 2);
});

test('an older pin\'s timeout (no holds) opens an entry with holds null, holds_more 0 and the event\'s blocked_by', () => {
  const open = new Map();
  foldPending(open, { id: 'h1/2026-11/0', event: opener('100') }, { host: null });
  const [entry] = open.values();
  assert.deepEqual([entry.holds, entry.holds_more, entry.blocked_by, entry.host], [null, 0, 'agent-a (the QA lease)', null]);
});

test('a delivered of the same repo whose run is at least the entry\'s closes it; an older run, another repo or another lock does not', () => {
  const open = new Map();
  foldPending(open, { id: 'h1/2026-11/0', event: opener('100') }, { host: 'linux' });
  foldPending(open, { id: 'h1/2026-11/9', event: delivered('99') }, { host: 'linux' });
  assert.equal(open.size, 1, 'an older run leaves it open');
  foldPending(open, { id: 'h1/2026-11/10', event: delivered('100', { repo: 'o/other' }) }, { host: 'linux' });
  assert.equal(open.size, 1, 'another repo leaves it open');
  foldPending(open, { id: 'h1/2026-11/11', event: delivered('100', { lock: 'mac-ios' }) }, { host: 'linux' });
  assert.equal(open.size, 1, 'a delivered on another lock leaves it open');
  foldPending(open, { id: 'h1/2026-11/12', event: delivered('100') }, { host: 'linux' });
  assert.equal(open.size, 0, 'the same run closes it');

  foldPending(open, { id: 'h1/2026-11/20', event: opener('100') }, { host: 'linux' });
  foldPending(open, { id: 'h1/2026-11/21', event: delivered('101') }, { host: 'linux' });
  assert.equal(open.size, 0, 'a newer run closes it');
});

test('a same-repo refused or a same-repo deploy acquire closes an entry; a hub-job acquire never does', () => {
  const open = new Map();
  foldPending(open, { id: 'h1/2026-11/0', event: opener('100') }, { host: 'linux' });
  foldPending(open, { id: 'h1/2026-11/1', event: { event: 'acquire', lock: 'adb', ts: iso(T0 + MIN), claimant: { kind: 'hub-job', repo: 'o/app', run: null } } }, { host: 'linux' });
  assert.equal(open.size, 1, 'a hub-job acquire leaves it open');
  foldPending(open, { id: 'h1/2026-11/2', event: { event: 'release', lock: 'adb', ts: iso(T0 + 2 * MIN), claimant: { kind: 'hub-job', repo: 'o/app', run: null } } }, { host: 'linux' });
  assert.equal(open.size, 1, 'a release leaves it open');
  foldPending(open, { id: 'h1/2026-11/3', event: { event: 'acquire', lock: 'adb', ts: iso(T0 + 3 * MIN), claimant: { kind: 'deploy', repo: 'o/other', run: '7' } } }, { host: 'linux' });
  assert.equal(open.size, 1, 'another repo\'s deploy acquire leaves it open');
  foldPending(open, { id: 'h1/2026-11/4', event: { event: 'acquire', lock: 'adb', ts: iso(T0 + 4 * MIN), claimant: { kind: 'deploy', repo: 'o/app', run: '8' } } }, { host: 'linux' });
  assert.equal(open.size, 0, 'a same-repo deploy acquire closes it');

  foldPending(open, { id: 'h1/2026-11/5', event: opener('100') }, { host: 'linux' });
  foldPending(open, { id: 'h1/2026-11/6', event: { event: 'refused', lock: 'adb', ts: iso(T0 + 5 * MIN), delivery: { repo: 'o/app', run: '77', version: '9.9.9' }, reason: 'newer-installed' } }, { host: 'linux' });
  assert.equal(open.size, 0, 'a same-repo refused closes it at any run');
  foldPending(open, { id: 'h1/2026-11/7', event: opener('100') }, { host: 'linux' });
  foldPending(open, { id: 'h1/2026-11/8', event: { event: 'refused', lock: 'adb', ts: iso(T0 + 6 * MIN), delivery: { repo: 'o/other', run: '77', version: '9.9.9' } } }, { host: 'linux' });
  assert.equal(open.size, 1, 'another repo\'s refused leaves it open');
});

test('no other timeout opens an entry: ios-lane-contention, deadline, catchup-idle, a missing lock, repo or run', () => {
  for (const event of [
    { ...opener('100'), reason: 'ios-lane-contention', lock: 'mac-ios' },
    { ...opener('100'), reason: 'deadline' },
    { ...opener('100'), reason: 'catchup-idle' },
    { ...opener('100'), lock: undefined },
    { ...opener('100'), claimant: { kind: 'deploy', repo: null, run: '100' } },
    { ...opener('100'), claimant: { kind: 'deploy', repo: 'o/app', run: 'abc' } },
    { ...opener('100'), claimant: { kind: 'deploy', repo: 'o/app' } },
  ]) {
    const open = new Map();
    foldPending(open, { id: 'h1/2026-11/0', event }, { host: 'linux' });
    assert.equal(open.size, 0, JSON.stringify(event.reason ?? event.claimant));
    assert.equal(opensPending(event), false);
  }
});

test('list() returns copies sorted by at, then event_id', () => {
  const fold = foldOf(scratch());
  const openers = [opener('102', { ts: T0 + 2 * MIN }), opener('100', { ts: T0 }), opener('101', { ts: T0 + 2 * MIN, repo: 'o/app' })];
  // runs 102 and 101 share ts: the event_id decides. Advance in an order that proves the sort.
  fold.advance([{ id: 'h1/2026-11/0200', event: openers[0] }, { id: 'h1/2026-11/0010', event: openers[1] }, { id: 'h1/2026-11/0030', event: openers[2] }]);
  // foldOf here is unprimed; the entries are buffered. Prime over the empty log flushes them.
  return fold.prime({ until: null }).then(() => {
    const listed = fold.list();
    assert.deepEqual(listed.map(entry => [entry.at, entry.run]), [[iso(T0), '100'], [iso(T0 + 2 * MIN), '101'], [iso(T0 + 2 * MIN), '102']]);
    listed[0].holds = ['mutated'];
    assert.equal(fold.list()[0].holds, null, 'list() returns copies');
  });
});

// ---- priming from the log ----

test('a restart primes the same entries: three openers and one closer fold to the same two twice', async () => {
  const f = scratch();
  try {
    const events = [
      opener('100', { ts: T0 - 3 * MIN }),
      delivered('100', { ts: T0 - 2 * MIN }),
      opener('101', { ts: T0 - 2 * MIN }),
      opener('102', { ts: T0 - MIN }),
    ];
    writeLog(f.env, events);
    const first = foldOf(f);
    await first.prime({ until: null });
    const second = foldOf(f);
    await second.prime({ until: null });
    assert.deepEqual(second.list(), first.list());
    assert.deepEqual(first.list().map(entry => entry.run), ['101', '102']);
    assert.equal(f.logs.length, 0);
    assert.equal(first.primed(), true);
  } finally { f.cleanup(); }
});

test('the lookback cut: an opener older than pending_lookback_days is not folded even when its month file is in range', async () => {
  const f = scratch();
  try {
    writeLog(f.env, [opener('100', { ts: T0 - 31 * DAY }), opener('101', { ts: T0 - DAY })]);
    const fold = foldOf(f);
    await fold.prime({ until: null });
    assert.deepEqual(fold.list().map(entry => entry.run), ['101']);
  } finally { f.cleanup(); }
});

test('the prime stops at a tail position across month files: an earlier month is read whole, the tail\'s month only below its offset', async () => {
  const f = scratch();
  try {
    // Two lines in 2026-10 and two in 2026-11 (T0 is 2026-11-25; the lookback reaches into October).
    writeLog(f.env, [
      opener('100', { ts: T0 - 28 * DAY }), opener('101', { ts: T0 - 27 * DAY }),
      opener('102', { ts: T0 - MIN }), opener('103', { ts: T0 }),
    ]);
    const tail = followEvents({ env: f.env, now: () => T0, hostId: HOST_ID, log: () => {} });
    const end = tail.position();
    assert.equal(end.month, '2026-11');
    // The tail starts at the end of November: everything before it is the prime's.
    const whole = foldOf(f);
    await whole.prime({ until: end });
    assert.deepEqual(whole.list().map(entry => entry.run), ['100', '101', '102', '103']);
    // A tail at the start of November: October whole, nothing of November.
    const october = foldOf(f);
    await october.prime({ until: { month: '2026-11', offset: 0 } });
    assert.deepEqual(october.list().map(entry => entry.run), ['100', '101']);
    // A tail in October (an earlier month): November is never read.
    const early = foldOf(f);
    await early.prime({ until: { month: '2026-10', offset: 1 } });
    assert.deepEqual(early.list().map(entry => entry.run), ['100']);
  } finally { f.cleanup(); }
});

test('list() keeps a total order when an entry has no at', () => {
  const fold = foldOf(scratch());
  fold.advance([{ id: 'h1/2026-11/5', event: { ...opener('100'), ts: undefined } }, { id: 'h1/2026-11/1', event: opener('101') }, { id: 'h1/2026-11/9', event: { ...opener('102'), ts: undefined } }]);
  return fold.prime({ until: null }).then(() => {
    assert.deepEqual(fold.list().map(entry => [entry.at, entry.run]), [[null, '100'], [null, '102'], [iso(T0), '101']]);
  });
});

test('a chunked prime over many lines folds every one and yields to the event loop between chunks', async () => {
  const f = scratch();
  try {
    // ~200 bytes a line: 80 lines is several EVENT_MAX_BYTES chunks.
    const events = Array.from({ length: 80 }, (_, n) => opener(String(1000 + n), { ts: T0 - MIN, blocked_by: `holder-${n} ${'x'.repeat(120)}` }));
    writeLog(f.env, events);
    const fold = foldOf(f, { chunkBytes: EVENT_MAX_BYTES });
    let ticks = 0;
    let primed = false;
    const ticking = (async () => { while (!primed) { ticks += 1; await new Promise(resolve => setImmediate(resolve)); } })();
    await fold.prime({ until: null });
    primed = true;
    await ticking;
    assert.equal(fold.list().length, 80);
    assert.ok(ticks > 1, `the prime yields between chunks (ticks=${ticks})`);
  } finally { f.cleanup(); }
});

test('a prime failure logs one HUB_API_PENDING_FAILED line and leaves the fold empty and primed', async () => {
  const f = scratch();
  try {
    // The event dir path is a regular file: listing it fails.
    mkdirSync(dirname(eventDir(f.env)), { recursive: true });
    writeFileSync(eventDir(f.env), 'in the way');
    const fold = foldOf(f);
    fold.advance([{ id: 'h1/2026-11/0', event: opener('100') }]);
    await fold.prime({ until: null });
    assert.equal(fold.primed(), true);
    assert.equal(f.logs.filter(line => line.startsWith('HUB_API_PENDING_FAILED')).length, 1);
    // Entries handed over before the failed prime ended still fold, in order.
    assert.deepEqual(fold.list().map(entry => entry.run), ['100']);
  } finally { f.cleanup(); }
});

test('advance before priming ends is buffered and folded after it, in order', async () => {
  const f = scratch();
  try {
    const fold = foldOf(f);
    fold.advance([{ id: 'h1/2026-11/0', event: opener('100') }, { id: 'h1/2026-11/9', event: opener('101') }, { id: 'h1/2026-11/10', event: delivered('100') }]);
    await fold.prime({ until: null });
    assert.deepEqual(fold.list().map(entry => entry.run), ['101'], 'the opener, the second opener, then the closer');
  } finally { f.cleanup(); }
});

// ---- the feed's fold seam ----

test('the feed primes the fold up to the tail\'s start, then advances it over new lines before the render', async () => {
  const f = scratch();
  try {
    writeLog(f.env, [opener('100', { ts: T0 - MIN })]);
    const fold = foldOf(f);
    const events = [];
    let renders = 0;
    const seen = [];
    const feed = createChangeFeed({
      stream: { event: entry => events.push(entry), status: () => {} },
      render: () => {
        renders += 1;
        // What the fold held at each render; a document that depends on it changes when the fold does.
        seen.push(fold.list().map(entry => entry.run).join(','));
        return { open: fold.list().map(entry => entry.run) };
      },
      now: () => T0,
      paths: () => [],
      watch: null,
      follow: () => followEvents({ env: f.env, now: () => T0, hostId: HOST_ID, log: () => {} }),
      fold,
      debounceMs: 0,
    });
    await feed.start();
    assert.equal(fold.primed(), true);
    assert.deepEqual(fold.list().map(entry => entry.run), ['100'], 'the prime folded the opener before the baseline');

    // An opener and a closer appended after start() are folded once, through advance, never by the prime.
    writeLog(f.env, [opener('101', { ts: T0 + MIN }), delivered('100', { ts: T0 + 2 * MIN })]);
    feed.poke();
    for (let tries = 0; tries < 100 && events.length < 2; tries += 1) { await new Promise(resolve => setTimeout(resolve, 5)); await feed.settled(); }
    assert.equal(events.length, 2, 'both lines went out as event frames');
    assert.deepEqual(fold.list().map(entry => entry.run), ['101'], 'run 100 closed, run 101 open');
    assert.ok(renders >= 2, 'the re-read rendered');
    assert.equal(seen.at(-1), '101', 'the render after the re-read saw the fold already advanced over both new lines');
    assert.ok(!seen.slice(1).includes('100,101'), 'never a fold that had only the opener');
    feed.close();
  } finally { f.cleanup(); }
});

test('a feed without a fold behaves as before (start, poke, close never touch one)', async () => {
  const f = scratch();
  try {
    const feed = createChangeFeed({
      stream: { event: () => {}, status: () => {} },
      render: () => ({ n: 1 }),
      now: () => T0,
      paths: () => [],
      watch: null,
      follow: () => followEvents({ env: f.env, now: () => T0, hostId: HOST_ID, log: () => {} }),
      debounceMs: 0,
    });
    await feed.start();
    feed.poke();
    await feed.settled();
    feed.close();
  } finally { f.cleanup(); }
});

// ---- the source scan: no transport, no timer, no second reader of the log ----

test('pending.mjs names no coverPeers, agent/sync, setTimeout or setInterval', () => {
  const source = strip(readFileSync(fileURLToPath(new URL('./pending.mjs', import.meta.url)), 'utf8'));
  for (const name of ['coverPeers', 'agent/sync', 'setTimeout', 'setInterval', 'forward']) {
    assert.ok(!new RegExp(`\\b${name.replace('/', '\\/')}\\b`).test(source), `pending.mjs must not name ${name}`);
  }
});
