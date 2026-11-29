// Story 11.3 (AD-58, FR-20): a queuedLock `timeout` event names the Holds that blocked it. `holds` is the first
// EVENT_HOLDS_MAX entries of holdsOf's answer (the holder first, then the waiters ahead), each `why` cut to
// EVENT_HOLD_WHY_MAX code points plus an ellipsis; `holds_more` counts the entries cut off and is absent when none were. The
// HUB_LOCK_TIMEOUT error's `.holds` stays uncut, and events.mjs' fit() shrinks an oversized `holds` (whys, then trailing
// entries, then both keys) before it ever cuts free text or skips the line. The real-path rows run withLock on `adb` against
// a temp HUB_LOCK_DIR/HUB_EVENT_DIR with raw tickets and an injected clock; the fit rows go through appendEvent directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVENT_HOLDS_MAX, EVENT_HOLD_WHY_MAX, acquireLease, deliveryPendingEvent, withLock } from './lib/lock.mjs';
import { EVENT_MAX_BYTES, appendEvent, readEvents } from './lib/events.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { hermetic } from './test-fixtures.mjs';

hermetic();

const T0 = Date.parse('2026-11-23T10:00:00Z');
const MIN = 60_000;
const { policy } = loadPolicy();

function fixture(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hub-timeout-holds-'));
  const env = { HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), GITHUB_REPOSITORY: 'delorenj/example', GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'android', ...extra };
  return { root, env, logs: [], cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const fakeTimers = () => ({ setInterval: () => ({ unref() {} }), clearInterval: () => {} });
const events = f => [...readEvents({ env: f.env })];
const holder = (f, at = T0, why = 'device proof') => acquireLease('adb', { holder: 'agent-a', why, forMs: 60 * 60_000, env: f.env, log: () => {}, id: 'held', now: () => at });
const ahead = (f, n, body = {}) => {
  mkdirSync(join(f.root, 'locks/adb.queue'), { recursive: true });
  writeFileSync(join(f.root, 'locks/adb.queue', `${String(n).padStart(15, '0')}-000000-00000009.json`), JSON.stringify({ holder: 'agent-b', why: 'first in line', pid: process.pid, host: hostname(), enqueued_at: new Date(T0).toISOString(), ...body }));
};
// Runs a withLock wait that never acquires until the injected clock passes the deadline, and returns the thrown error.
const timeout = async (f, timeoutMs = 5 * MIN, extra = {}) => {
  let clock = T0;
  let thrown = null;
  await assert.rejects(
    withLock('adb', async () => { throw new Error('must not run'); }, { env: f.env, log: line => f.logs.push(line), now: () => clock, sleep: async () => { clock += MIN; }, timeoutMs, timers: fakeTimers(), policy, ...extra }),
    error => { thrown = error; return error.code === 'HUB_LOCK_TIMEOUT'; });
  return thrown;
};
const timeoutEvent = f => events(f).find(event => event.event === 'timeout' && event.hold_kind === 'job');

test('the limits: 8 named holds, a 120-code-point why', () => {
  assert.equal(EVENT_HOLDS_MAX, 8);
  assert.equal(EVENT_HOLD_WHY_MAX, 120);
});

test('holder only: the event names the holder, no holds_more, blocked_by as before; the error holds the same uncut', async () => {
  const f = fixture();
  try {
    await holder(f);
    const error = await timeout(f);
    const event = timeoutEvent(f);
    assert.equal(event.reason, 'deadline');
    assert.match(event.blocked_by, /^lease held of agent-a \(device proof\) until /, 'the prose naming is unchanged');
    assert.equal(event.holds.length, 1, 'the holder alone');
    assert.deepEqual(Object.keys(event.holds[0]), ['role', 'kind', 'holder', 'lease_id', 'why', 'since', 'until'], 'every key, in order, no place');
    assert.deepEqual(event.holds[0], { role: 'holder', kind: 'lease', holder: 'agent-a', lease_id: 'held', why: 'device proof', since: new Date(T0).toISOString(), until: new Date(T0 + 60 * 60_000).toISOString() });
    assert.ok(!('holds_more' in event), 'nothing was cut, so no count');
    assert.deepEqual(error.holds, [{ ...event.holds[0] }], 'the error carries the same entry, uncut');
  } finally { f.cleanup(); }
});

test('holder and two waiters ahead: three entries in order, whys intact', async () => {
  const f = fixture();
  try {
    await holder(f);
    ahead(f, 1, { lease_id: 'ahead-1' });
    ahead(f, 2, { lease_id: 'ahead-2', holder: 'agent-c', why: 'second in line' });
    const error = await timeout(f);
    const event = timeoutEvent(f);
    assert.equal(event.holds.length, 3);
    assert.deepEqual(event.holds.map(hold => hold.role), ['holder', 'ahead', 'ahead']);
    assert.deepEqual(event.holds.map(hold => hold.place ?? null), [null, 1, 2], 'the waiters ahead keep their places');
    assert.deepEqual(event.holds.map(hold => hold.holder), ['agent-a', 'agent-b', 'agent-c']);
    assert.deepEqual(event.holds.map(hold => hold.lease_id), ['held', 'ahead-1', 'ahead-2']);
    assert.deepEqual(event.holds.map(hold => hold.why), ['device proof', 'first in line', 'second in line'], 'short whys are kept whole');
    assert.ok(!('holds_more' in event));
    assert.equal(error.holds.length, 3);
    assert.deepEqual(error.holds.map(hold => hold.why), ['device proof', 'first in line', 'second in line']);
  } finally { f.cleanup(); }
});

test('a deploy-job holder is kind job, holder <repo>#<run>, and its null why stays as it is', async () => {
  const f = fixture();
  try {
    // A raw job owner record holds adb (a withLock job that never wrote a why), live because its pid is this process.
    const dir = join(f.root, 'locks/adb.lock');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname(), repo: 'delorenj/other', run: '42', attempt: '1', job: 'android', format: 1, kind: 'job', started_at: new Date(T0).toISOString() }));
    const error = await timeout(f);
    const event = timeoutEvent(f);
    assert.equal(event.holds.length, 1);
    assert.deepEqual(event.holds[0], { role: 'holder', kind: 'job', holder: 'delorenj/other#42', lease_id: null, why: null, since: new Date(T0).toISOString(), until: null });
    assert.equal(event.holds[0].why, null, 'a non-string why stays as it is');
    assert.ok(!('holds_more' in event));
    assert.deepEqual(error.holds, [{ ...event.holds[0] }], 'the error carries the same entry');
  } finally { f.cleanup(); }
});

test('twenty blockers of 2 KiB whys: 8 named with cut whys, holds_more 13, the line under 4 KiB, the error uncut', async () => {
  const f = fixture();
  try {
    await holder(f);
    for (let n = 1; n <= 20; n += 1) ahead(f, n, { lease_id: `ahead-${n}`, holder: `agent-${n}`, why: 'x'.repeat(2048) });
    const error = await timeout(f);
    const event = timeoutEvent(f);
    const lines = readFileSync(join(f.env.HUB_EVENT_DIR, '2026-11.jsonl'), 'utf8').split('\n').filter(line => line !== '');
    assert.ok(lines.every(line => Buffer.byteLength(`${line}\n`) <= EVENT_MAX_BYTES), `lines ${lines.map(line => Buffer.byteLength(`${line}\n`))}`);
    assert.equal(event.holds.length, EVENT_HOLDS_MAX, 'the first 8 of 21 are named');
    assert.equal(event.holds[0].why, 'device proof', 'the holder is first');
    for (const hold of event.holds.slice(1)) {
      assert.equal(hold.why, `${'x'.repeat(EVENT_HOLD_WHY_MAX)}…`, 'each named why is cut to 120 code points plus an ellipsis');
    }
    assert.equal(event.holds_more, 13, '21 entries, 8 named, 13 counted');
    assert.equal(event.reason, 'deadline', 'the machine word survives');
    assert.match(event.blocked_by, /^lease held of agent-a \(device proof\)/, 'blocked_by keeps its full value');
    assert.equal(error.holds.length, 21, 'the error carries every hold');
    assert.equal(error.holds[1].why.length, 2048, 'the error whys are uncut');
  } finally { f.cleanup(); }
});

test('a multibyte why is cut at code points: 120 emoji plus an ellipsis, no torn surrogate', async () => {
  const f = fixture();
  try {
    await holder(f, T0, '😀'.repeat(200));
    const error = await timeout(f);
    const event = timeoutEvent(f);
    assert.equal(event.holds.length, 1);
    assert.equal(event.holds[0].why, `${'😀'.repeat(EVENT_HOLD_WHY_MAX)}…`, 'cut at code points, never UTF-16 units');
    assert.ok(Buffer.byteLength(event.holds[0].why) === 4 * EVENT_HOLD_WHY_MAX + Buffer.byteLength('…'), 'valid UTF-8, no lone surrogate');
    assert.equal(error.holds[0].why, '😀'.repeat(200), 'the error keeps all 200 emoji');
  } finally { f.cleanup(); }
});

test('an unknown holder and no blockers is holds: [] and no holds_more', async () => {
  const f = fixture();
  try {
    // The lock directory stands with no owner.json: a lock abandoned mid-creation, gone at the deadline.
    mkdirSync(join(f.root, 'locks/adb.lock'), { recursive: true });
    const error = await timeout(f, MIN);
    const event = timeoutEvent(f);
    assert.equal(event.blocked_by, 'an unknown holder');
    assert.deepEqual(event.holds, [], 'holds is always present, even empty');
    assert.ok(!('holds_more' in event));
    assert.deepEqual(error.holds, []);
  } finally { f.cleanup(); }
});

const fitFixture = () => {
  const f = fixture();
  return { ...f, seams: { env: { HUB_EVENT_DIR: f.env.HUB_EVENT_DIR }, now: () => T0, log: line => f.logs.push(line), host: 'big-chungus', hostId: 'abc-123' }, last: () => events(f).at(-1) };
};

test('fit step 1: oversized holds lose only their whys and all 8 entries stay', () => {
  const f = fitFixture();
  try {
    const holds = Array.from({ length: 8 }, (_, n) => ({ role: 'ahead', place: n + 1, kind: 'lease', holder: `agent-${n}`, lease_id: `l-${n}`, why: 'w'.repeat(1024), since: null, until: null }));
    assert.equal(appendEvent({ event: 'timeout', lock: 'adb', reason: 'delivery-pending', holds }, f.seams), true, 'the line fits after the whys go');
    const event = f.last();
    assert.equal(event.holds.length, 8, 'every entry kept');
    assert.ok(event.holds.every(hold => hold.why === null), 'every why is null');
    assert.deepEqual(event.holds.map(hold => hold.holder), holds.map(hold => hold.holder), 'the rest of each entry is intact');
    assert.ok(!('holds_more' in event), 'nothing was dropped, so no count');
    assert.equal(event.reason, 'delivery-pending', 'holds shrink before free text, so the machine word is never cut');
    assert.ok(holds.every(hold => hold.why === 'w'.repeat(1024)), "the caller's entries are not mutated");
  } finally { f.cleanup(); }
});

test('fit step 2: trailing entries drop into holds_more (added to any prior value) until the line fits', () => {
  const f = fitFixture();
  try {
    const holds = Array.from({ length: 40 }, (_, n) => ({ role: 'ahead', place: n + 1, kind: 'lease', holder: `${'h'.repeat(190)}-${n}`, lease_id: `l-${n}` }));
    assert.equal(appendEvent({ event: 'timeout', lock: 'adb', holds, holds_more: 2 }, f.seams), true);
    const event = f.last();
    assert.ok(event.holds.length < 40, 'entries were dropped');
    assert.equal(event.holds_more, 2 + (40 - event.holds.length), 'each dropped entry counts into the prior holds_more');
    assert.deepEqual(event.holds.map(hold => hold.holder), holds.slice(0, event.holds.length).map(hold => hold.holder), 'the head of the line is kept, in order');
    assert.ok(event.holds.every(hold => hold.why === null), 'step 1 ran first');
    assert.equal(holds.length, 40, "the caller's array is not shortened");
  } finally { f.cleanup(); }
});

test('fit step 3: an empty holds that cannot help is deleted with holds_more, then free text is cut', () => {
  const f = fitFixture();
  try {
    assert.equal(appendEvent({ event: 'timeout', lock: 'adb', reason: 'delivery-pending', holds: [], holds_more: 3, why: 'w'.repeat(6000) }, f.seams), true);
    const event = f.last();
    assert.ok(!('holds' in event) && !('holds_more' in event), 'both keys go together');
    assert.ok(event.why.endsWith('…') && event.why.length > 3000, 'the free-text step then cuts the why');
    assert.equal(event.reason, 'delivery-pending', 'the machine word is kept');
    assert.equal(event.lock, 'adb');
  } finally { f.cleanup(); }
});

test('AD-2: deliveryPendingEvent reads an older-pin event (no holds) and a new-pin one (with holds), each with blocked_by intact', async () => {
  const f = fixture();
  try {
    const old = appendEvent({ event: 'timeout', lock: 'adb', reason: 'delivery-pending', claimant: { kind: 'deploy', holder: null, repo: 'delorenj/example', run: '9', attempt: '1', job: 'android' }, blocked_by: 'lease l-old of agent-x (pinned hub) until then' }, { env: { HUB_EVENT_DIR: f.env.HUB_EVENT_DIR }, now: () => T0, host: 'big-chungus', hostId: 'abc-123' });
    assert.equal(old, true);
    const foundOld = deliveryPendingEvent('adb', { repo: 'delorenj/example', run: '9' }, { env: f.env });
    assert.equal(foundOld.blocked_by, 'lease l-old of agent-x (pinned hub) until then', 'blocked_by is the only naming an older pin has');
    assert.equal(foundOld.holds, undefined, 'an older pin wrote no holds');

    await holder(f);
    await timeout(f, 5 * MIN, { timeoutReason: 'delivery-pending', delivery: { repo: 'delorenj/example', run: '9', version: '1.0.0' } });
    const found = deliveryPendingEvent('adb', { repo: 'delorenj/example', run: '9' }, { env: f.env });
    assert.equal(found.reason, 'delivery-pending');
    assert.deepEqual(found.delivery, { repo: 'delorenj/example', run: '9', version: '1.0.0' });
    assert.match(found.blocked_by, /^lease held of agent-a \(device proof\)/, 'blocked_by stays');
    assert.equal(found.holds.length, 1);
    assert.equal(found.holds[0].holder, 'agent-a');
  } finally { f.cleanup(); }
});

test('a try (timeoutMs 0) writes no event and keeps its error holds uncut', async () => {
  const f = fixture();
  try {
    await holder(f, T0, 'w'.repeat(300));
    await assert.rejects(
      withLock('adb', async () => {}, { env: f.env, log: () => {}, now: () => T0, timeoutMs: 0, timers: fakeTimers(), policy }),
      error => error.code === 'HUB_LOCK_TIMEOUT'
        && error.holds.length === 1
        && error.holds[0].why === 'w'.repeat(300));
    assert.equal(events(f).filter(event => event.hold_kind === 'job').length, 0, 'a try writes nothing');
  } finally { f.cleanup(); }
});
