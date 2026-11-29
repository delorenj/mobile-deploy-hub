// Story 13.1 (Epic 13, AD-68): the health probe, hermetic. A fake `fetchImpl` serves `/health` and `/status`, a temp dir receives the file, and an fs
// seam wraps the real `node:fs` to record the order of its calls. Nothing reaches a port, a host or the live bucket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as realFs from 'node:fs';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { HUB_API_SERVICE } from '../hub-client.mjs';
import { signals } from '../registry/signals.mjs';
import { DEFAULT_DIR, TEXTFILE_NAME, TMP_NAME, main, metricsText } from './health-probe.mjs';

hermetic();

const policy = loadPolicy().policy;
const NOW = Date.parse('2026-11-29T12:00:00Z');
const iso = ms => new Date(ms).toISOString();
const json = (status, body, type = 'application/json; charset=utf-8') => new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
const health = () => json(200, { ok: true, service: HUB_API_SERVICE, contract: 1 });

// A Hub API that answers /health and serves `answer` for /status (a function of nothing, so a test can read what was asked).
function hub(answer, asked = []) {
  return async input => {
    const path = new URL(String(input)).pathname;
    asked.push(path);
    if (path === '/health') return health();
    if (path === '/status') return answer();
    throw new Error(`the probe asked for ${path}`);
  };
}
const statusDoc = (extra = {}) => ({ format: 1, contract: 1, hosts: { linux: {} }, registry: {}, stale: {}, signals: { starving: [], pending: [], away: [], retire: [] }, checked_at: iso(NOW), ...extra });
const serving = doc => hub(() => json(200, doc));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function harness(t, options = {}) {
  const dir = options.dir ?? scratch(t);
  const out = [];
  const errors = [];
  const seams = { policy, now: () => NOW, log: line => out.push(line), stderr: { write: text => errors.push(text) }, ...options.seams };
  return { dir, out, errors, run: (argv = [dir], more = {}) => main(argv, { ...seams, ...more }) };
}
const prom = dir => readFileSync(join(dir, TEXTFILE_NAME), 'utf8');

const HEAD_UP = (up, ts = NOW / 1000) => `# HELP mobile_deploy_hub_service_up 1 when the Hub API answered /health and /status.
# TYPE mobile_deploy_hub_service_up gauge
mobile_deploy_hub_service_up{service="hub-api"} ${up}
# HELP mobile_deploy_hub_probe_timestamp_seconds The probe's own clock when it wrote this file, in seconds since the epoch.
# TYPE mobile_deploy_hub_probe_timestamp_seconds gauge
mobile_deploy_hub_probe_timestamp_seconds ${ts}
`;
const UNREACH = (value) => `# HELP mobile_deploy_hub_peer_unreachable 1 while the Hub API holds the spoke host marked unreachable.
# TYPE mobile_deploy_hub_peer_unreachable gauge
mobile_deploy_hub_peer_unreachable{host="mac"} ${value}
`;
const AGE = value => `# HELP mobile_deploy_hub_peer_view_age_seconds Seconds since the Hub API received a spoke host's pushed view (0 when the view is current).
# TYPE mobile_deploy_hub_peer_view_age_seconds gauge
mobile_deploy_hub_peer_view_age_seconds{host="mac"} ${value}
`;
const SIGNALS = ([ls, lp, la, lr, ms, mp, ma, mr]) => `# HELP mobile_deploy_hub_signals Entries of /status.signals due at the probe's clock, by host and kind (pending counts every open delivery).
# TYPE mobile_deploy_hub_signals gauge
mobile_deploy_hub_signals{host="linux",kind="starving"} ${ls}
mobile_deploy_hub_signals{host="linux",kind="pending"} ${lp}
mobile_deploy_hub_signals{host="linux",kind="away"} ${la}
mobile_deploy_hub_signals{host="linux",kind="retire"} ${lr}
mobile_deploy_hub_signals{host="mac",kind="starving"} ${ms}
mobile_deploy_hub_signals{host="mac",kind="pending"} ${mp}
mobile_deploy_hub_signals{host="mac",kind="away"} ${ma}
mobile_deploy_hub_signals{host="mac",kind="retire"} ${mr}
`;

test('healthy, Mac fresh: up 1, the timestamp, Mac age 0 and reachable, eight zero signal samples', async t => {
  const { dir, out, errors, run } = harness(t);
  assert.equal(await run([dir], { fetchImpl: serving(statusDoc()) }), 0);
  assert.equal(prom(dir), HEAD_UP(1) + AGE(0) + UNREACH(0) + SIGNALS([0, 0, 0, 0, 0, 0, 0, 0]));
  assert.deepEqual(out, ['HUB_PROBE service=hub-api up=1']);
  assert.deepEqual(errors, []);
});

test('the probe reads only /health and /status', async t => {
  const asked = [];
  const { dir, run } = harness(t);
  assert.equal(await run([dir], { fetchImpl: hub(() => json(200, statusDoc()), asked) }), 0);
  assert.deepEqual(asked, ['/health', '/status']);
});

test('Mac stale: the age is the probe clock minus since, and a due starving waiter counts on its host', async t => {
  const doc = statusDoc({
    stale: { mac: { since: iso(NOW - 300_000), unreachable: null } },
    signals: { starving: [{ host: 'linux', starving_at: iso(NOW - 1000), lease_id: 'lease-1', claimant: { holder: 'agent-1' } }], pending: [], away: [], retire: [] },
  });
  const { dir, run } = harness(t);
  assert.equal(await run([dir], { fetchImpl: serving(doc) }), 0);
  assert.equal(prom(dir), HEAD_UP(1) + AGE(300) + UNREACH(0) + SIGNALS([1, 0, 0, 0, 0, 0, 0, 0]));
});

test('Mac marked unreachable and never pushed: no age sample, unreachable 1', async t => {
  const doc = statusDoc({ stale: { mac: { since: null, unreachable: { since: iso(NOW - 5000), reason: 'timeout' } } } });
  const { dir, run } = harness(t);
  assert.equal(await run([dir], { fetchImpl: serving(doc) }), 0);
  assert.equal(prom(dir), HEAD_UP(1) + UNREACH(1) + SIGNALS([0, 0, 0, 0, 0, 0, 0, 0]));
  assert.ok(!prom(dir).includes('peer_view_age_seconds'));
});

test('Mac stale and marked: both series', async t => {
  const doc = statusDoc({ stale: { mac: { since: iso(NOW - 90_500), unreachable: { since: iso(NOW - 1000), reason: 'refused' } } } });
  const { dir, run } = harness(t);
  await run([dir], { fetchImpl: serving(doc) });
  assert.equal(prom(dir), HEAD_UP(1) + AGE(90.5) + UNREACH(1) + SIGNALS([0, 0, 0, 0, 0, 0, 0, 0]));
});

test('a since that does not parse gives no age sample', async t => {
  const doc = statusDoc({ stale: { mac: { since: 'last tuesday', unreachable: null } } });
  const { dir, run } = harness(t);
  await run([dir], { fetchImpl: serving(doc) });
  assert.equal(prom(dir), HEAD_UP(1) + UNREACH(0) + SIGNALS([0, 0, 0, 0, 0, 0, 0, 0]));
});

test('signals mixed: only due entries count, pending counts all, an unknown or null host folds into the serving host', async t => {
  const doc = statusDoc({
    signals: {
      starving: [
        { host: 'linux', starving_at: iso(NOW) },
        { host: 'linux', starving_at: iso(NOW + 1000) },
        { host: 'mac', starving_at: iso(NOW - 1) },
        { host: 'linux', starving_at: 'garbage' },
        { host: 'linux', starving_at: null },
      ],
      pending: [{ host: 'linux', event_id: 'a' }, { host: null, event_id: 'b' }, { host: 'ghost', event_id: 'c' }],
      away: [{ host: 'mac', flag_at: iso(NOW - 1000) }, { host: 'mac', flag_at: iso(NOW + 60_000) }],
      retire: [{ host: 'mac', suggest_at: iso(NOW) }, { host: 'linux', suggest_at: iso(NOW + 1) }],
    },
  });
  const { dir, run } = harness(t);
  await run([dir], { fetchImpl: serving(doc) });
  assert.equal(prom(dir), HEAD_UP(1) + AGE(0) + UNREACH(0) + SIGNALS([1, 3, 0, 0, 1, 0, 1, 1]));
});

test('a missing or non-array signal list counts 0', async t => {
  const doc = statusDoc({ signals: { starving: 'nope', pending: null, away: {} } });
  const { dir, run } = harness(t);
  await run([dir], { fetchImpl: serving(doc) });
  assert.equal(prom(dir), HEAD_UP(1) + AGE(0) + UNREACH(0) + SIGNALS([0, 0, 0, 0, 0, 0, 0, 0]));
  const bare = statusDoc();
  delete bare.signals;
  delete bare.stale;
  await run([dir], { fetchImpl: serving(bare) });
  assert.equal(prom(dir), HEAD_UP(1) + AGE(0) + UNREACH(0) + SIGNALS([0, 0, 0, 0, 0, 0, 0, 0]));
});

test('many distinct ids: one sample per host and kind, and no id anywhere in the file', async t => {
  const starving = Array.from({ length: 50 }, (_, i) => ({
    host: 'linux', lease_id: `lease-${i}`, request: `req-${i}`, lock: 'adb', resource: 'res-s26', starving_at: iso(NOW - 1000), since: iso(NOW - 900_000),
    claimant: { kind: 'agent', holder: `holder-${i}`, repo: `o/r${i}`, run: `run-${i}` },
  }));
  const { dir, run } = harness(t);
  await run([dir], { fetchImpl: serving(statusDoc({ signals: { starving, pending: [], away: [], retire: [] } })) });
  const text = prom(dir);
  assert.equal(text, HEAD_UP(1) + AGE(0) + UNREACH(0) + SIGNALS([50, 0, 0, 0, 0, 0, 0, 0]));
  for (const word of ['lease-', 'req-', 'holder-', 'run-', 'o/r', 'res-s26', 'adb']) assert.ok(!text.includes(word), word);
  assert.equal(text.split('\n').filter(line => line.startsWith('mobile_deploy_hub_signals{')).length, 8);
});

test('every spoke host gets its series: a service on the Mac key serves linux as the spoke', async t => {
  const doc = statusDoc({ hosts: { mac: {}, linux: {} }, stale: { linux: { since: iso(NOW - 120_000), unreachable: null } } });
  const { dir, run } = harness(t);
  await run([dir], { fetchImpl: serving(doc) });
  const text = prom(dir);
  assert.ok(text.includes('mobile_deploy_hub_peer_view_age_seconds{host="linux"} 120\n'));
  assert.ok(text.includes('mobile_deploy_hub_peer_unreachable{host="linux"} 0\n'));
  assert.ok(!text.includes('peer_unreachable{host="mac"}'));
});

test('Hub API down: up 0 and the timestamp only, exit 0', async t => {
  const { dir, out, errors, run } = harness(t);
  const refused = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  assert.equal(await run([dir], { fetchImpl: refused }), 0);
  assert.equal(prom(dir), HEAD_UP(0));
  assert.deepEqual(out, ['HUB_PROBE service=hub-api up=0']);
  assert.deepEqual(errors, []);
});

test('/status broken (500, not a problem document): up 0, exit 0', async t => {
  const { dir, out, run } = harness(t);
  assert.equal(await run([dir], { fetchImpl: hub(() => json(500, { oops: true })) }), 0);
  assert.equal(prom(dir), HEAD_UP(0));
  assert.deepEqual(out, ['HUB_PROBE service=hub-api up=0']);
});

test('a /status body that is not a format 1 object is up 0', async t => {
  for (const body of [{ format: 2 }, [], 'ok', null, { hosts: {} }]) {
    const { dir, run } = harness(t);
    assert.equal(await run([dir], { fetchImpl: hub(() => json(200, body)) }), 0);
    assert.equal(prom(dir), HEAD_UP(0));
  }
});

test('a /health that is not this service is up 0', async t => {
  const { dir, run } = harness(t);
  assert.equal(await run([dir], { fetchImpl: async () => json(200, { ok: true, service: 'something-else' }) }), 0);
  assert.equal(prom(dir), HEAD_UP(0));
});

// An fs seam over the real one that records the order of calls and can fail one of them.
function recordingFs({ failOn } = {}) {
  const calls = [];
  const wrap = name => (...args) => {
    calls.push([name, ...args.slice(0, 1)]);
    if (failOn === name) throw Object.assign(new Error(`${name} failed`), { code: 'EACCES' });
    return realFs[name](...args);
  };
  return { calls, mkdirSync: wrap('mkdirSync'), writeFileSync: wrap('writeFileSync'), chmodSync: wrap('chmodSync'), renameSync: wrap('renameSync'), unlinkSync: wrap('unlinkSync') };
}

test('the write goes tmp, chmod, rename, with a name that does not end in .prom, mode 0644 under a tight umask, and no tmp left', async t => {
  const fs = recordingFs();
  const { dir, run } = harness(t);
  const nested = join(dir, 'a', 'b');
  const before = process.umask(0o077);
  t.after(() => process.umask(before));
  assert.equal(await run([nested], { fetchImpl: serving(statusDoc()), fs }), 0);
  assert.equal(TMP_NAME, '.mobile-deploy-hub.prom.tmp');
  assert.ok(!TMP_NAME.endsWith('.prom'));
  assert.deepEqual(fs.calls, [
    ['mkdirSync', nested], ['writeFileSync', join(nested, TMP_NAME)], ['chmodSync', join(nested, TMP_NAME)], ['renameSync', join(nested, TMP_NAME)],
  ]);
  assert.equal(statSync(join(nested, TEXTFILE_NAME)).mode & 0o777, 0o644);
  assert.deepEqual(readdirSync(nested), [TEXTFILE_NAME]);
  assert.ok(prom(nested).endsWith('\n'));
});

test('a leftover tmp is truncated and replaced, and an older .prom is replaced whole', async t => {
  const { dir, run } = harness(t);
  writeFileSync(join(dir, TMP_NAME), 'x'.repeat(100_000));
  writeFileSync(join(dir, TEXTFILE_NAME), 'old\n');
  assert.equal(await run([dir], { fetchImpl: serving(statusDoc()) }), 0);
  assert.equal(prom(dir), HEAD_UP(1) + AGE(0) + UNREACH(0) + SIGNALS([0, 0, 0, 0, 0, 0, 0, 0]));
  assert.deepEqual(readdirSync(dir), [TEXTFILE_NAME]);
});

for (const failOn of ['mkdirSync', 'writeFileSync', 'chmodSync', 'renameSync']) {
  test(`${failOn} fails: HUB_PROBE_FAILED on stderr, exit 1, tmp unlinked, the older file untouched`, async t => {
    const { dir, out, errors, run } = harness(t);
    writeFileSync(join(dir, TEXTFILE_NAME), 'old\n');
    assert.equal(await run([dir], { fetchImpl: serving(statusDoc()), fs: recordingFs({ failOn }) }), 1);
    assert.deepEqual(errors, ['HUB_PROBE_FAILED EACCES\n']);
    assert.deepEqual(out, []);
    assert.equal(prom(dir), 'old\n');
    assert.ok(!existsSync(join(dir, TMP_NAME)));
  });
}

test('an unlink that also fails is ignored', async t => {
  const fs = recordingFs({ failOn: 'renameSync' });
  fs.unlinkSync = () => { throw new Error('gone'); };
  const { dir, errors, run } = harness(t);
  assert.equal(await run([dir], { fetchImpl: serving(statusDoc()), fs }), 1);
  assert.deepEqual(errors, ['HUB_PROBE_FAILED EACCES\n']);
});

test('bad arguments write nothing and exit 2 with the usage on stderr', async t => {
  for (const argv of [['a', 'b'], ['--x'], ['-h'], ['/tmp/x', '--y']]) {
    const { dir, out, errors, run } = harness(t);
    const asked = [];
    assert.equal(await run(argv, { fetchImpl: hub(() => json(200, statusDoc()), asked), dir }), 2);
    assert.deepEqual(errors, ['usage: health-probe.mjs [textfile-dir]\n']);
    assert.deepEqual(out, []);
    assert.deepEqual(asked, []);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test('the directory comes from the argument, else the dir seam, else the default', async t => {
  const viaSeam = scratch(t);
  const { run } = harness(t);
  assert.equal(await run([], { fetchImpl: serving(statusDoc()), dir: viaSeam }), 0);
  assert.ok(existsSync(join(viaSeam, TEXTFILE_NAME)));
  assert.ok(DEFAULT_DIR.endsWith('.local/state/node-exporter-textfile'));
  const fs = recordingFs({ failOn: 'mkdirSync' });
  await run([], { fetchImpl: serving(statusDoc()), fs });
  assert.deepEqual(fs.calls[0], ['mkdirSync', DEFAULT_DIR]);
});

test('metricsText is pure: the same input gives the same text, and a down probe has no peer or signal family', () => {
  const input = { status: statusDoc(), up: true, now: NOW };
  assert.equal(metricsText(input), metricsText(input));
  const down = metricsText({ status: undefined, up: false, now: NOW });
  assert.equal(down, HEAD_UP(0));
  assert.ok(!down.includes('peer_') && !down.includes('signals'));
});

test('a /status built with the hub\'s own signals() is counted: a producer-side rename would show here as zeros', async t => {
  const MIN = 60_000;
  const DAY = 86_400_000;
  const own = loadPolicy().policy;
  const waiters = [
    { kind: 'job', claimant_kind: null, holder: 'o/app#7', lock: 'adb', resource: 's24', repo: 'o/app', run: '7', since: iso(NOW - (own.signals.starvation_wait_min + 1) * MIN) },
    { kind: 'lease', claimant_kind: 'agent', holder: 'agent-x', lock: 'adb', resource: 's24', lease_id: 'l1', since: iso(NOW - MIN) },
  ];
  const view = { waiters };
  const readings = new Map([
    ['s24', { state: 'offline', source: 'probe', checked_at: iso(NOW), since: iso(NOW - (own.signals.away_flag_min + 1) * MIN) }],
    ['ipad-1', { state: 'absent', source: 'track', checked_at: iso(NOW), since: iso(NOW - (own.signals.retire_suggest_absent_days + 1) * DAY) }],
  ]);
  const registry = { resources: [
    { id: 's24', host: 'linux', seeded: true, retired_at: null, seed_missing: false },
    { id: 'ipad-1', host: 'mac', seeded: false, retired_at: null, seed_missing: false },
  ] };
  const pending = [{ host: 'linux', event_id: 'm1/2026-11/0', at: iso(NOW - MIN), lock: 'adb', resource: 's24', repo: 'o/app', run: '100', job: 'android', holds: null, holds_more: 0, blocked_by: null }];
  const stale = { mac: { since: iso(NOW - 10 * MIN), unreachable: null } };
  const served = signals({ linux: view }, readings, registry, pending, stale, own);
  // The producer really listed one of each (guards this fixture, not the probe).
  assert.deepEqual(Object.entries(served).map(([kind, list]) => [kind, list.length]), [['starving', 2], ['pending', 1], ['away', 2], ['retire', 1]]);
  const { dir, run } = harness(t);
  await run([dir], { fetchImpl: serving({ format: 1, contract: 1, hosts: { linux: view }, registry, stale, signals: served, checked_at: iso(NOW) }) });
  assert.equal(prom(dir), HEAD_UP(1) + AGE(600) + UNREACH(0) + SIGNALS([1, 1, 1, 0, 0, 0, 1, 1]));
});

test('the CLI entry runs through a symlink and refuses bad arguments with exit 2 (no network)', t => {
  const dir = scratch(t);
  const real = fileURLToPath(new URL('./health-probe.mjs', import.meta.url));
  const link = join(dir, 'link.mjs');
  symlinkSync(real, link);
  const result = spawnSync(process.execPath, [link, 'a', 'b'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stderr, 'usage: health-probe.mjs [textfile-dir]\n');
  assert.equal(result.stdout, '');
});
