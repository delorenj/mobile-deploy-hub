// Story 12.6: `hub-device capacity` through main(). It builds one GET /capacity through tools/hub-client.mjs and prints the served answer. The unit
// tests use a fake fetchImpl that records each request; the end-to-end test routes into the Hub API's handle() over a temp lock dir (no port is bound,
// globalThis.fetch is never reached, the Mac never answers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDevices } from '../ci/lib/devices.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { ROUTES, handle } from '../hub-api/routes.mjs';
import { capacityQuery, main, parseArgs } from './hub-device.mjs';

hermetic();

const policy = loadPolicy().policy;
const CLOCK = Date.parse('2026-11-29T10:07:31.250Z');
const qa = [{ name: 'S24', serial: 'R5CX31AEJDA', allowed_users: [0, 10] }];
const HEALTH = { service: 'mobile-deploy-hub-api', hub_version: 'test', contract: 1 };
const json = (status, body, type = 'application/json') => new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });

const range = (lo, hi) => ({ lo, hi });
const CANNED = {
  format: 1,
  contract: 1,
  window: { from: '2026-11-15T10:07:00.000Z', to: '2026-11-29T10:07:00.000Z' },
  checked_at: '2026-11-29T10:07:31.250Z',
  partial: false,
  synced_through: { linux: '2026-11-29T10:07:31.250Z', mac: null },
  targets: [{
    target: { kind: 'pool', id: 'phone', host: 'linux' },
    members: ['s24', 's26'],
    c: 2,
    sample: { arrivals: 24, holds: 24, flexible: 24, pinned: 0, censored: 0, excluded: { hub_job: 0, internal: 0, smoke: 0, admin: 0, match: 0 } },
    pinned_share: 0,
    low_data: false,
    method: { name: 'btr', warmup_h: 24, traces: 15, scenarios: 2, notes: 'membership uses current attributes; a no-wait try on a busy lock writes no event' },
    measured: { arrivals_per_week: 12, hold_mean_ms: 720_000, hold_var_ms2: 1, wait_mean_ms: 168_000, wait_p95_ms: 1_200_000, utilisation: 0.0412, abandoned_share: 0 },
    replay: {
      c: { wait_mean_ms: range(60_000, 210_000), wait_p95_ms: range(null, null), abandoned: range(0, 0), transient: false },
      c_plus_1: { wait_mean_ms: range(0, 30_000), wait_p95_ms: range(0, 90_000), abandoned: range(0, 0.0125), transient: false },
    },
    savings_hours_per_week: range(0.5, 1.2),
    fidelity: 0.95,
    flags: [],
    model: { name: 'erlang-c-allen-cunneen', offered_erlangs: 0.4, stable: true, c_min: 1, ca2: 1, cs2: 0.2, wq_ms_c: 72_000, wq_ms_c_plus_1: 18_000 },
    series: [{ start: '2026-11-15T00:00:00.000Z', arrivals: 1, wait_mean_ms: 5, wait_p95_ms: 5, starved: 0 }],
    bucket_ms: 86_400_000,
    starved: [{ host: 'linux', since: 'SECRET-STARVED-ROW' }],
    pending: [{ host: 'linux', repo: 'SECRET-PENDING-ROW' }],
  }, {
    target: { kind: 'resource', id: 's24', host: 'linux' },
    members: ['s24'],
    c: 1,
    sample: { arrivals: 3, holds: 3, flexible: 0, pinned: 3, censored: 1, excluded: { hub_job: 1, internal: 0, smoke: 2, admin: 0, match: 0 } },
    pinned_share: 1,
    low_data: true,
    method: { name: 'btr', warmup_h: 24, traces: 15, scenarios: 2, notes: 'one resource' },
    measured: { arrivals_per_week: 1.5, hold_mean_ms: null, hold_var_ms2: null, wait_mean_ms: null, wait_p95_ms: null, utilisation: null, abandoned_share: null },
    replay: {
      c: { wait_mean_ms: range(0, 0), wait_p95_ms: range(0, 0), abandoned: range(0, 0), transient: true },
      c_plus_1: { wait_mean_ms: range(0, 0), wait_p95_ms: range(0, 0), abandoned: range(0, 0), transient: false },
    },
    savings_hours_per_week: range(0, 0),
    fidelity: null,
    flags: ['low-data', 'no-flexible-demand'],
    model: null,
    series: [],
    bucket_ms: 86_400_000,
    starved: [],
    pending: [],
  }],
};

// A fake Hub API: /health answers the hub service, /capacity answers `answer(url)`. Every request is recorded as `GET /path?query`.
function fake(answer = () => json(200, CANNED), { down = false } = {}) {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    if (down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    seen.push(`${init.method} ${target.pathname}${target.search}`);
    if (target.pathname === '/health') return json(200, HEALTH);
    return answer(target);
  };
  return { seen, fetchImpl };
}

async function run(argv, { fetchImpl, now = () => CLOCK, extra = {} } = {}) {
  const out = [];
  const err = [];
  const root = mkdtempSync(join(tmpdir(), 'hub-capacity-cli-'));
  const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events') };
  try {
    const code = await main(argv, { env, stdout: line => out.push(line), stderr: line => err.push(line), policy, qaDevices: () => qa, fetchImpl, hostKey: () => 'linux', now, ...extra });
    return { code, out, err };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const requests = seen => seen.filter(line => !line.includes('/health'));

test('query: the key order is from, to, pool, resource; with no key the path is /capacity', async () => {
  const cases = [
    [['capacity'], '/capacity'],
    [['capacity', '--pool', 'phone', '--days', '14'], '/capacity?from=2026-11-15T10%3A07%3A00.000Z&to=2026-11-29T10%3A07%3A00.000Z&pool=phone'],
    [['capacity', '--resource', 's24', '--to', 'B', '--from', 'A'], '/capacity?from=A&to=B&resource=s24'],
    [['capacity', '--to', '2026-11-20T10:00:00.250Z'], '/capacity?to=2026-11-20T10%3A00%3A00.250Z'],
    [['capacity', '--from', 'A'], '/capacity?from=A'],
    [['capacity', '--pool', 'phone', '--resource', 's24'], '/capacity?pool=phone&resource=s24'],
    [['capacity', '--days=1'], '/capacity?from=2026-11-28T10%3A07%3A00.000Z&to=2026-11-29T10%3A07%3A00.000Z'],
  ];
  for (const [argv, path] of cases) {
    const api = fake();
    const result = await run(argv, { fetchImpl: api.fetchImpl });
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.err.join('\n')}`);
    assert.deepEqual(requests(api.seen), [`GET ${path}`], argv.join(' '));
  }
  // The pure builder: `to` is the clock floored to the minute, `from` is n days before it.
  assert.equal(capacityQuery(parseArgs(['capacity', '--days', '7']), { now: CLOCK }), '/capacity?from=2026-11-22T10%3A07%3A00.000Z&to=2026-11-29T10%3A07%3A00.000Z');
});

test('text: every printed figure equals the served value under the documented rendering', async () => {
  const api = fake();
  const result = await run(['capacity'], { fetchImpl: api.fetchImpl });
  assert.equal(result.code, 0);
  assert.deepEqual(result.err, []);
  assert.deepEqual(result.out, [
    'CAPACITY 2026-11-15T10:07:00.000Z to 2026-11-29T10:07:00.000Z  checked 2026-11-29T10:07:31.250Z',
    'pool phone  host linux  c=2  members s24,s26',
    '  sample      arrivals 24  holds 24  flexible 24  pinned 0  censored 0  excluded hub_job=0 internal=0 smoke=0 admin=0 match=0',
    '  method      btr  traces 15  scenarios 2  pinned share 0.0%  low data no',
    '  measured    arrivals/week 12.00  hold mean 12.0m  wait mean 2.8m  wait p95 20.0m  utilisation 4.1%  abandoned 0.0%',
    '  replay c     wait mean 1.0m-3.5m  wait p95 -  abandoned 0.0%-0.0%',
    '  replay c+1   wait mean 0.0m-0.5m  wait p95 0.0m-1.5m  abandoned 0.0%-1.3%',
    '  one more device saves 0.50-1.20 h/week  fidelity 0.95',
    '  model       erlang-c-allen-cunneen  offered 0.40 erlangs  stable  c_min 1  ca2 1  cs2 0.20  wq c 1.2m  wq c+1 0.3m',
    '  flags       none',
    '  starved 1  pending 1',
    '  notes       membership uses current attributes; a no-wait try on a busy lock writes no event',
    'resource s24  host linux  c=1  members s24',
    '  sample      arrivals 3  holds 3  flexible 0  pinned 3  censored 1  excluded hub_job=1 internal=0 smoke=2 admin=0 match=0',
    '  method      btr  traces 15  scenarios 2  pinned share 100.0%  low data yes',
    '  measured    arrivals/week 1.50  hold mean -  wait mean -  wait p95 -  utilisation -  abandoned -',
    '  replay c     wait mean 0.0m-0.0m  wait p95 0.0m-0.0m  abandoned 0.0%-0.0%  transient',
    '  replay c+1   wait mean 0.0m-0.0m  wait p95 0.0m-0.0m  abandoned 0.0%-0.0%',
    '  one more device saves 0.00-0.00 h/week  fidelity -',
    '  model       -',
    '  flags       low-data,no-flexible-demand',
    '  starved 0  pending 0',
    '  notes       one resource',
  ]);
  const text = result.out.join('\n');
  assert.doesNotMatch(text, /SECRET|warmup|series/);
});

test('the header says partial only when the served answer is partial', async () => {
  const served = await run(['capacity'], { fetchImpl: fake(() => json(200, { ...CANNED, partial: true })).fetchImpl });
  assert.equal(served.code, 0);
  assert.ok(served.out[0].endsWith('  partial'), served.out[0]);
  const whole = await run(['capacity'], { fetchImpl: fake().fetchImpl });
  assert.ok(!whole.out[0].endsWith('  partial'), whole.out[0]);
});

test('an unstable model prints unstable with its null figures as dashes', async () => {
  const unstable = { ...CANNED, targets: [{ ...CANNED.targets[0], model: { name: 'erlang-c-allen-cunneen', offered_erlangs: 2.5, stable: false, c_min: 3, ca2: null, cs2: null, wq_ms_c: null, wq_ms_c_plus_1: null } }] };
  const result = await run(['capacity'], { fetchImpl: fake(() => json(200, unstable)).fetchImpl });
  assert.equal(result.code, 0);
  assert.ok(result.out.includes('  model       erlang-c-allen-cunneen  offered 2.50 erlangs  unstable  c_min 3  ca2 -  cs2 -  wq c -  wq c+1 -'), result.out.join('\n'));
});

test('--json prints the served body as one unchanged line', async () => {
  const api = fake();
  const result = await run(['capacity', '--json', '--pool', 'phone'], { fetchImpl: api.fetchImpl });
  assert.equal(result.code, 0);
  assert.equal(result.out.length, 1);
  assert.equal(result.out[0], JSON.stringify(CANNED));
});

test('CLI refusals exit 2 and send nothing', async () => {
  const refusals = [
    ['capacity', '--days', '7', '--from', 'X'],
    ['capacity', '--days', '7', '--to', 'X'],
    ['capacity', '--days', '0'],
    ['capacity', '--days', '1.5'],
    ['capacity', '--days', 'x'],
    ['capacity', '--days', '-3'],
    ['capacity', '--days', '99999999999'],
    ['capacity', 'foo'],
    ['capacity', '--why', 'x'],
    ['capacity', '--holder', 'x'],
    ['capacity', '--', 'ls'],
    ['status', '--days', '3'],
    ['status', '--from', 'x'],
    ['status', '--to', 'x'],
  ];
  for (const argv of refusals) {
    const api = fake();
    const result = await run(argv, { fetchImpl: api.fetchImpl });
    assert.equal(result.code, 2, argv.join(' '));
    assert.match(result.err.join('\n'), /^hub-device: /, argv.join(' '));
    assert.deepEqual(api.seen, [], `${argv.join(' ')} sent a request`);
  }
});

test('a hub problem prints its code and reason with the problem on stdout under --json, and exits with the problem\'s exit', async () => {
  const problem = { type: 'about:blank', title: 'Bad request', status: 400, code: 'HUB_USAGE', exit: 2, reason: 'bad-target', detail: 'pool and resource together name two targets' };
  const answer = () => json(400, problem, 'application/problem+json');
  const plain = await run(['capacity', '--pool', 'phone', '--resource', 's24'], { fetchImpl: fake(answer).fetchImpl });
  assert.equal(plain.code, 2);
  assert.deepEqual(plain.out, []);
  assert.deepEqual(plain.err, ['HUB_USAGE capacity pool and resource together name two targets (reason: bad-target)']);
  const asJson = await run(['capacity', '--json', '--pool', 'phone', '--resource', 's24'], { fetchImpl: fake(answer).fetchImpl });
  assert.equal(asJson.code, 2);
  assert.deepEqual(asJson.out, [JSON.stringify(problem)]);
});

test('API down: exit 1 with HUB_API_DOWN and the capacity message; the registry message is unchanged (AD-17)', async () => {
  const down = fake(undefined, { down: true });
  const result = await run(['capacity'], { fetchImpl: down.fetchImpl });
  assert.equal(result.code, 1);
  assert.deepEqual(result.out, []);
  assert.deepEqual(result.err, ['HUB_API_DOWN the Hub API is not answering; the capacity estimate is unavailable, holds still work']);
  const registry = await run(['registry', 'add', '--kind', 'phone', '--name', 'pixel', '--model', 'Pixel 9'], { fetchImpl: down.fetchImpl });
  assert.equal(registry.code, 1);
  assert.deepEqual(registry.err, ['HUB_API_DOWN the Hub API is not answering; registry changes are unavailable, holds still work']);
  const usage = await run(['bogus']);
  assert.equal(usage.code, 2);
  assert.match(usage.err[0], /^hub-device: usage: hub-device lease /);
});

test('an answer that is not a capacity answer is HUB_API_ERROR, exit 1', async () => {
  const bad = [{}, [], { format: 2, window: {}, targets: [] }, { format: 1, window: {}, targets: {} }, { format: 1, window: [], targets: [] }, { format: 1, targets: [] }, null];
  for (const body of bad) {
    const result = await run(['capacity'], { fetchImpl: fake(() => json(200, body)).fetchImpl });
    assert.equal(result.code, 1, JSON.stringify(body));
    assert.deepEqual(result.out, []);
    assert.deepEqual(result.err, ['HUB_API_ERROR the Hub API answered something that is not a capacity answer'], JSON.stringify(body));
  }
  // A 5xx that is not a problem document is the client's HUB_API_ERROR too.
  const gone = await run(['capacity'], { fetchImpl: fake(() => new Response('boom', { status: 502 })).fetchImpl });
  assert.equal(gone.code, 1);
  assert.match(gone.err[0], /^HUB_API_ERROR the Hub API answered 502/);
});

test('end to end through the Hub API: a phone registered at T is absent at to=T and the answer equals the route\'s own', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-capacity-e2e-'));
  try {
    const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events') };
    let clock = Date.parse('2026-11-25T10:00:00.250Z');
    const away = async () => { throw Object.assign(new Error('the mac host did not answer: capacity-cli'), { code: 'HUB_DEVICE_AWAY', api: false, reason: 'host-unreachable', status: 503, exit: 75, detail: 'timeout' }); };
    const apiCtx = { env, policy, routes: ROUTES, now: () => clock, hostId: 'test-host', hostKey: () => 'linux', devices: structuredClone(loadDevices({})), qaDevices: () => qa, request: away, log: { out: () => {}, err: () => {} } };
    const fetchImpl = async (url, init = {}) => {
      const target = new URL(url);
      const answer = await handle({ method: init.method, url: target.pathname + target.search, body: init.body === undefined ? undefined : JSON.parse(init.body) }, apiCtx);
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.headers });
    };
    const cli = async argv => {
      const out = [];
      const err = [];
      const code = await main(argv, { env, stdout: line => out.push(line), stderr: line => err.push(line), policy, qaDevices: () => qa, fetchImpl, hostKey: () => 'linux', now: () => clock, request: away });
      return { code, out, err };
    };
    // The first registry write stamps the seeded records with one time (the Registry's beginning), so the phone under test is the second write.
    const first = await cli(['registry', 'add', '--kind', 'phone', '--name', 'first', '--model', 'Pixel 8', '--holder', 'tester']);
    assert.equal(first.code, 0, first.err.join('\n'));
    clock += 3_600_000;
    const added = await cli(['registry', 'add', '--kind', 'phone', '--name', 'pixel', '--model', 'Pixel 9', '--holder', 'tester', '--json']);
    assert.equal(added.code, 0, added.err.join('\n'));
    const created = JSON.parse(added.out[0]).resource.created_at;
    assert.match(created, /\.250Z$/, 'the registration has milliseconds');
    clock += 5 * 60_000;
    const after = await cli(['capacity', '--json', '--resource', 'res-pixel']);
    assert.equal(after.code, 0, after.err.join('\n'));
    assert.deepEqual(JSON.parse(after.out[0]).targets.map(entry => entry.target.id), ['res-pixel']);
    const all = JSON.parse((await cli(['capacity', '--json'])).out[0]);
    assert.ok(all.targets.some(entry => entry.target.kind === 'resource' && entry.target.id === 'res-pixel'));
    const before = await cli(['capacity', '--json', '--to', created]);
    assert.equal(before.code, 0, before.err.join('\n'));
    const served = await handle({ method: 'GET', url: `/capacity?to=${encodeURIComponent(created)}` }, apiCtx);
    assert.equal(served.status, 200);
    assert.equal(before.out[0], JSON.stringify(served.body));
    assert.ok(!JSON.parse(before.out[0]).targets.some(entry => entry.target.id === 'res-pixel'), 'SM-5: the phone is not there before it was added');
    // The same answer as text, from the same one request.
    const text = await cli(['capacity', '--to', created]);
    assert.equal(text.code, 0);
    assert.match(text.out[0], /^CAPACITY /);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
