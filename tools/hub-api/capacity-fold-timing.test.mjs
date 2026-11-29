// Story 12.2 (NFR-7, AD-56): the fold's wall-time budgets on generated fixtures in a temp dir. Every run is cold (a fresh cache, the first call) and
// runs with its yields (a `setImmediate` between two targets, and between two 256 KiB chunks). The numbers are the spec's: a 30 000-request one-target
// answer under 1 s; a realistic answer (about 6 000 requests over 30 days) under 1 s unfiltered and under 200 ms for one target.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { capacitySample, createCapacityFold } from './capacity-fold.mjs';
import { createHistory } from './history.mjs';

// The budgets run in the check's own timing pass (`mise run check`'s last step: `TIMING_PASS=1`, one file at a time, after the suite), never
// inside the parallel suite, whose own load starved them (v1.2.66's release checks). Read before hermetic(), which clears job variables.
const TIMING = process.env.TIMING_PASS === '1' ? {} : { skip: 'a timing budget: it runs in the isolated timing pass of mise run check (TIMING_PASS=1)' };

hermetic();

const policy = loadPolicy().policy;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const TO = Date.parse('2026-11-29T00:00:00Z');
const FROM = TO - 30 * DAY;

const resource = (id, lock, extra = {}) => ({ id, lock, name: id, kind: 'phone', host: 'linux', seeded: true, capabilities: {}, deploy_target: false, created_at: '2026-01-01T00:00:00.000Z', retired_at: null, ...extra });
const registry = () => ({
  rev: 1,
  resources: [
    resource('s24', 's24'), resource('s26', 'adb', { deploy_target: true }), resource('ios-lane', 'mac-ios', { kind: 'ios-lane', host: 'mac' }),
    resource('emulator', 'emulator', { kind: 'emulator-pool' }),
  ],
  pools: { phone: { members: ['s24', 's26'], named: true }, emulator: { gate: 'emulator' } },
});

// A deterministic generator (mulberry32), so a fixture is the same on every run.
const random = seed => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const claimant = (kind, n) => ({ kind, holder: `h${n % 7}`, repo: 'o/app', run: String(n), attempt: '1', job: 'build' });
const line = (ms, event, extra) => `${JSON.stringify({ format: 1, ts: new Date(ms).toISOString(), host_id: 'HUB', event, resource: null, hold_kind: 'lease', for_ms: null, expires_at: null, deadline_at: null, waited_ms: null, held_ms: null, reason: null, last_alive_at: null, ...extra })}\n`;

// `count` requests spread over the 30 days: each is a request, an acquire after a wait and a release after a hold. `lanes` is the list of
// [lock, pool] a request may take.
function generate(dir, host, count, lanes, seed) {
  const next = random(seed);
  const files = new Map();
  const add = (ms, text) => {
    const month = new Date(ms).toISOString().slice(0, 7);
    files.set(month, (files.get(month) ?? '') + text);
  };
  const step = (30 * DAY) / count;
  for (let n = 0; n < count; n += 1) {
    const start = FROM + Math.floor(n * step);
    const wait = Math.floor(next() * 8 * MIN);
    const held = Math.floor((5 + next() * 40) * MIN);
    const [lock, pool] = lanes[n % lanes.length];
    const kind = ['deploy', 'agent', 'person'][n % 3];
    const id = `r-${seed}-${n}`;
    const who = claimant(kind, n);
    const common = { claimant: who, lease_id: id, request: pool === null ? null : id, pool };
    add(start, line(start, 'request', { ...common, lock: pool === null ? lock : null, deadline_at: new Date(start + 60 * MIN).toISOString() }));
    add(start + wait, line(start + wait, 'acquire', { ...common, lock, waited_ms: wait, expires_at: new Date(start + wait + held).toISOString() }));
    add(start + wait + held, line(start + wait + held, 'release', { ...common, lock, held_ms: held }));
  }
  for (const [month, text] of files) {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `${month}.jsonl`), text);
  }
}

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'hub-api-capacity-timing-'));
  const env = { PATH: process.env.PATH, HOME: root, HUB_EVENT_DIR: join(root, 'events') };
  const request = async args => new Response(JSON.stringify({ pushed: true, synced: true, replica: args.body.replica }), { status: 200, headers: { 'content-type': 'application/json' } });
  const ask = (more = {}) => capacitySample({
    cache: createCapacityFold(), own: 'linux', env, window: { from: FROM, to: TO }, registry, policy, poolSize: () => 2, hostId: 'HUB', now: () => TO + MIN,
    peers: { gate() {} }, replicas: { exclusive: (_host, fn) => fn(), sizes: () => ({}) }, history: createHistory(), transport: request, ...more,
  });
  return { root, env, ask, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// One cold run (`ask` makes a fresh cache every call), timed on the wall clock (the NFR's measure), with this process's CPU time reported beside
// it. A budget is met when one of at most three cold runs meets it, and the fastest is reported.
const timed = async (run, budget) => {
  let best = null;
  for (let attempt = 0; attempt < 3 && (best === null || best.ms >= budget); attempt += 1) {
    const began = performance.now();
    const cpu = process.cpuUsage();
    const answer = await run();
    const used = process.cpuUsage(cpu);
    const ms = performance.now() - began;
    if (best === null || ms < best.ms) best = { answer, ms, cpu: (used.user + used.system) / 1000 };
  }
  return best;
};

// A wall-time budget cannot be measured on an oversubscribed host: big-chungus is shared with every agent, and v1.2.66's release check
// missed these budgets at load 33-50 on 32 threads (1226 ms, then 1812 ms wall, 1661 ms CPU: contention slows the CPU time too) while
// they pass by a wide margin alone. A missed budget on a host whose 1-minute load is above its core count skips the assertion with the
// numbers, never passes it; on a host that is not oversubscribed (an idle box, the GitHub-hosted leg of check.yml on every push) a miss
// fails as before. A met budget always passes.
const oversubscribed = () => loadavg()[0] > availableParallelism();
const within = (t, { ms, cpu }, budget, label) => {
  if (ms < budget) return true;
  const numbers = `${label}${ms.toFixed(0)} ms wall (${cpu.toFixed(0)} ms cpu), budget ${budget} ms`;
  if (oversubscribed()) { t.skip(`${numbers}: not measurable, the host is oversubscribed (load ${loadavg()[0].toFixed(1)} on ${availableParallelism()} cores)`); return false; }
  assert.fail(numbers);
};

test('a 30 000-request one-target answer is built cold in under 1 s', TIMING, async t => {
  const s = scratch();
  try {
    generate(s.env.HUB_EVENT_DIR, 'linux', 30_000, [['adb', null]], 1);
    const best = await timed(() => s.ask({ target: { kind: 'resource', id: 's26' } }), 1000);
    const { answer } = best;
    assert.equal(answer.cached, false);
    assert.equal(answer.targets.length, 1);
    assert.ok(answer.targets[0].trace.length >= 29_000, `${answer.targets[0].trace.length} records`);
    within(t, best, 1000, '');
  } finally { s.cleanup(); }
});

test('a realistic fixture (about 6 000 requests over 30 days) answers unfiltered under 1 s and one target under 200 ms, both cold', TIMING, async t => {
  const s = scratch();
  try {
    generate(s.env.HUB_EVENT_DIR, 'linux', 2_400, [['adb', null], ['s24', null], ['s24', 'phone'], ['adb', 'phone']], 2);
    generate(s.env.HUB_EVENT_DIR, 'linux', 1_200, [['emulator-1', 'emulator'], ['emulator-2', 'emulator']], 3);
    generate(join(s.env.HUB_EVENT_DIR, 'replicas', 'mac'), 'mac', 2_400, [['mac-ios', null]], 4);
    const all = await timed(() => s.ask(), 1000);
    assert.equal(all.answer.targets.length, 6);
    assert.ok(all.answer.targets.every(entry => entry.trace.length > 0));
    if (!within(t, all, 1000, 'unfiltered ')) return;
    const one = await timed(() => s.ask({ target: { kind: 'resource', id: 'ios-lane' } }), 200);
    assert.equal(one.answer.targets.length, 1);
    assert.ok(one.answer.targets[0].trace.length >= 2_300);
    within(t, one, 200, 'one target ');
  } finally { s.cleanup(); }
});
