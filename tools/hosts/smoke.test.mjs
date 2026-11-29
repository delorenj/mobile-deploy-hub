// Story 6.12 and 7.9: `mise run hosts:smoke` (tools/hosts/smoke.mjs), hermetic: a fake hub-device (`cli`), a fake fetchImpl, a fake clock whose
// sleep advances it. No port, lock dir, DeLoSecrets or real hub-device is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermetic } from '../ci/test-fixtures.mjs';
import { CAPACITY_PAIRS, PROBE_FRESH_MS, HISTORY_MAX_PAGES, HISTORY_SHOWS_WITHIN_MS, HOLD_EXTEND_MS, SIGNALS_SHOW_WITHIN_MS, LANE_SHOWS_WITHIN_MS, LEASABLE_WITHIN_MS, RESTART_WITHIN_MS, STATUS_WITHIN_MS, TRY_EVERY_MS, WAITER_SHOWS_WITHIN_MS, apiCaller, capacityCheck, holdParity, hubDeviceCli, hubSmoke, laneCheck, historyCheck, parseSmokeArgs, probeCheck, runEntry, signalsCheck, sseReader, streamCheck } from './smoke.mjs';
import { ID_PATTERN, createStream } from '../hub-api/stream.mjs';
import { phoneWordMembers } from '../device/claims.mjs';
import { loadDevices } from '../ci/lib/devices.mjs';
import { TEXTFILE_NAME, metricsText } from '../probe/health-probe.mjs';
import { planRegister } from '../registry/changes.mjs';
import { seed } from '../registry/seed.mjs';
import { writeRegistry } from '../registry/store.mjs';

hermetic();

const policy = { api: { hub_api_port: 8794, stream_keepalive_s: 15 } };
const NAME = 'smoke-x';
const ID = 'res-smoke-x';

const health = (overrides = {}) => async () => ({ status: 200, text: async () => JSON.stringify({ ok: true, service: 'mobile-deploy-hub-api', contract: 1, hub_version: 'v1.2.53', registry: 'ok', ...overrides }) });
const out = (code, stdout = '', stderr = '') => ({ code, stdout, stderr });

// A fake hub-device: `lease` answers from `leaseAnswers` (a function of the try number), and the Registry state follows add and retire.
function world({ leaseAnswers = () => out(0, JSON.stringify({ lease_id: 'l-1', device: NAME })), add, retire, release, list, status } = {}) {
  const w = { log: [], lines: [], clock: 1_000_000, registered: false, retired: false, leases: 0, tries: [] };
  w.now = () => w.clock;
  w.sleep = async ms => { w.clock += ms; };
  w.members = () => (w.registered && !w.retired ? ['s24', 's26', NAME] : ['s24', 's26']);
  w.cli = async args => {
    w.log.push(args);
    const [verb, sub] = args;
    if (verb === 'registry' && sub === 'list') return list?.() ?? out(0, JSON.stringify({ rev: 4, source: 'file', resources: [], pools: [] }));
    if (verb === 'registry' && sub === 'add') { if (add) return add(); w.registered = true; return out(0, `HUB_DEVICE_REGISTERED ${ID} ${NAME}\nHUB_DEVICE_REV 5\n`); }
    if (verb === 'registry' && sub === 'retire') { if (retire) return retire(); w.retired = true; return out(0, `HUB_DEVICE_RETIRED ${ID} hidden\nHUB_DEVICE_REV 6\n`); }
    if (verb === 'lease') {
      if (w.retired) return out(2, '', `HUB_RESOURCE_RETIRED ${NAME} is retired`);
      w.tries.push(w.clock);
      w.leases += 1;
      return leaseAnswers(w.leases);
    }
    if (verb === 'release') return release?.() ?? out(0, `HUB_DEVICE_RELEASED ${args[1]}\n`);
    if (verb === 'status') return status?.(w) ?? out(0, JSON.stringify({ phones: [{ device: 's24' }, ...(w.registered && !w.retired ? [{ device: NAME }] : [])] }));
    throw new Error(`unexpected hub-device call ${args.join(' ')}`);
  };
  w.run = (extra = {}) => hubSmoke({ ref: 'v1.2.53', cli: w.cli, fetchImpl: health(), now: w.now, sleep: w.sleep, log: line => w.lines.push(line), policy, members: w.members, name: NAME, ...extra });
  return w;
}

const verbs = w => w.log.map(args => args.slice(0, args[0] === 'registry' ? 2 : 1).join(' '));

test('smoke, happy path: health, list, register, lease, release, retire, gone; OK line; one of each call', async () => {
  const w = world();
  const line = await w.run();
  assert.equal(line, 'HUB_SMOKE_OK v1.2.53 res-smoke-x leasable after 0 ms');
  assert.equal(w.lines.at(-1), line);
  assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'registry retire', 'lease', 'status']);
  const add = w.log.find(args => args[1] === 'add');
  assert.deepEqual(add, ['registry', 'add', '--kind', 'phone', '--name', NAME, '--model', 'hub smoke', '--holder', 'hosts:smoke', '--why', 'hosts:smoke v1.2.53']);
  assert.ok(!add.includes('--serial'), 'no serial');
  assert.deepEqual(w.log.find(args => args[0] === 'lease'), ['lease', NAME, '--no-connect', '--wait', '0', '--for', '1m', '--why', 'hosts:smoke v1.2.53', '--holder', 'hosts:smoke', '--json']);
  assert.deepEqual(w.log.find(args => args[0] === 'release'), ['release', 'l-1']);
  assert.ok(w.lines.some(line => line.startsWith('HUB_SMOKE health:')) && w.lines.some(line => line.startsWith('HUB_SMOKE gone:')));
  assert.ok(w.retired && !w.members().includes(NAME));
});

test('smoke, the name is smoke-<base36 of now> and at most 28 characters', async () => {
  const w = world();
  const named = [];
  w.cli = (inner => async args => { if (args[1] === 'add') named.push(args[args.indexOf('--name') + 1]); return inner(args); })(w.cli);
  w.members = () => [];
  await w.run({ name: null, now: () => 1_700_000_000_000 }).catch(() => {});
  assert.deepEqual(named, [`smoke-${(1_700_000_000_000).toString(36)}`]);
  assert.ok(named[0].length <= 28 && /^smoke-[a-z0-9]+$/.test(named[0]));
  const long = [];
  const v = world();
  v.cli = (inner => async args => { if (args[1] === 'add') long.push(args[args.indexOf('--name') + 1]); return inner(args); })(v.cli);
  await v.run({ name: 'smoke-' + 'z'.repeat(40) }).catch(() => {});
  assert.equal(long[0].length, 28);
});

test('smoke, slow registry: two unknown-device tries, the third leases, within 60 s by the fake clock', async () => {
  const w = world({ leaseAnswers: n => (n < 3 ? out(2, '', 'HUB_USAGE unknown device "smoke-x"') : out(0, JSON.stringify({ lease_id: 'l-3', device: NAME }))) });
  const line = await w.run();
  assert.equal(w.leases, 3);
  assert.equal(line, `HUB_SMOKE_OK v1.2.53 ${ID} leasable after ${2 * TRY_EVERY_MS} ms`);
  assert.ok(w.tries.every(at => at - w.tries[0] < LEASABLE_WITHIN_MS));
  assert.deepEqual(w.log.find(args => args[0] === 'release'), ['release', 'l-3']);
});

test('smoke, never leasable: HUB_SMOKE_FAILED leasable after 60 s, no try after the deadline, the Resource is retired', async () => {
  const w = world({ leaseAnswers: () => out(2, '', 'HUB_USAGE unknown device "smoke-x"') });
  const start = w.clock;
  await assert.rejects(w.run(), error => error.code === 'HUB_SMOKE_FAILED' && error.step === 'leasable' && /^HUB_SMOKE_FAILED leasable: .*within 60 s/.test(error.message));
  assert.ok(w.tries.length > 1 && w.tries.length <= 32, 'bounded');
  assert.ok(w.tries.every(at => at < start + LEASABLE_WITHIN_MS), 'no try starts at or after the deadline');
  assert.ok(w.clock >= start + LEASABLE_WITHIN_MS && w.clock < start + LEASABLE_WITHIN_MS + TRY_EVERY_MS);
  assert.ok(w.retired, 'the test phone was retired');
  assert.equal(verbs(w).filter(verb => verb === 'release').length, 0, 'no lease was taken, none released');
  assert.ok(w.lines.some(line => /^HUB_SMOKE cleanup: retired res-smoke-x/.test(line)));
  const failed = w.lines.findIndex(line => line.startsWith('HUB_SMOKE_FAILED leasable: '));
  assert.ok(failed !== -1 && w.lines.findIndex(line => line.startsWith('HUB_SMOKE cleanup:')) > failed, 'the failure is logged, then the cleanup');
});

test('smoke, a clock that never advances still ends (bounded tries)', async () => {
  const w = world({ leaseAnswers: () => out(2, '', 'nope') });
  await assert.rejects(w.run({ sleep: async () => {} }), /HUB_SMOKE_FAILED leasable/);
  assert.ok(w.tries.length <= 32);
});

test('smoke, API down, a wrong ref or a foreign service: HUB_SMOKE_FAILED health, nothing registered', async () => {
  for (const [label, fetchImpl, pattern] of [
    ['refused', async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }, /did not answer/],
    ['500', async () => ({ status: 500, text: async () => 'no' }), /did not answer/],
    ['wrong ref', health({ hub_version: 'v1.2.52' }), /runs v1\.2\.52, not v1\.2\.53/],
    ['other service', health({ service: 'something-else' }), /not mobile-deploy-hub-api/],
    ['registry unreadable', health({ registry: 'unreadable' }), /Registry is unreadable/],
    ['ok false', health({ ok: false }), /does not say ok/],
    ['contract 2', health({ contract: 2 }), /speaks contract 2, not 1/],
    ['contract as text', health({ contract: '1.0' }), /speaks contract 1\.0, not 1/],
    ['no contract', health({ contract: undefined }), /speaks contract unknown, not 1/],
    ['no registry field', health({ registry: undefined }), /Registry is not reported/],
  ]) {
    const w = world();
    await assert.rejects(w.run({ fetchImpl }), error => error.step === 'health' && pattern.test(error.message) && error.message.startsWith('HUB_SMOKE_FAILED health: '), label);
    assert.deepEqual(w.log, [], `${label}: the cli log is empty`);
  }
});

test('smoke, add refused: HUB_SMOKE_FAILED register, no lease or retire attempted', async () => {
  const w = world({ add: () => out(1, '', 'HUB_API_DOWN the Hub API is not answering') });
  await assert.rejects(w.run(), error => error.step === 'register' && /HUB_API_DOWN/.test(error.message));
  assert.deepEqual(verbs(w), ['registry list', 'registry add']);
});

test('smoke, a registry that cannot be listed fails at list before anything is registered', async () => {
  const w = world({ list: () => out(1, '', 'boom') });
  await assert.rejects(w.run(), error => error.step === 'list');
  assert.deepEqual(verbs(w), ['registry list']);
});

test('smoke, a failure between the lease and the release releases the lease and retires the Resource', async () => {
  const w = world();
  w.members = () => ['s24'];
  await assert.rejects(w.run(), error => error.step === 'leasable' && /phone word does not list/.test(error.message));
  assert.deepEqual(verbs(w).slice(-2), ['release', 'registry retire']);
  assert.ok(w.lines.some(line => line.includes('cleanup: released l-1')) && w.lines.some(line => line.includes('cleanup: retired res-smoke-x')));
});

test('smoke, a release that fails is cleaned up again, and a status that omits the phone is a failure', async () => {
  let first = true;
  const w = world({ release: () => { if (first) { first = false; return out(1, '', 'nope'); } return out(0); } });
  await assert.rejects(w.run(), error => error.step === 'release');
  assert.deepEqual(verbs(w).filter(verb => verb === 'release').length, 2);
  assert.ok(w.retired);
  const v = world({ status: () => out(0, JSON.stringify({ phones: [] })) });
  await assert.rejects(v.run(), error => error.step === 'leasable' && /status does not list/.test(error.message));
});

test('smoke, a retire that does not remove the phone from the word, from status, or from lease is a failure', async () => {
  const still = world();
  still.members = () => ['s24', NAME];
  await assert.rejects(still.run(), error => error.step === 'gone' && /phone word still lists/.test(error.message));
  const status = world({ status: w => out(0, JSON.stringify({ phones: [{ device: NAME }] })) });
  await assert.rejects(status.run(), error => error.step === 'leasable' || error.step === 'gone');
  let relet = 0;
  const lease = world();
  const inner = lease.cli;
  lease.cli = async args => { if (args[0] === 'lease' && lease.retired) { relet += 1; return out(0, JSON.stringify({ lease_id: 'l-again', device: NAME })); } return inner(args); };
  await assert.rejects(lease.run(), error => error.step === 'gone' && /not refused HUB_RESOURCE_RETIRED/.test(error.message));
  assert.ok(relet === 1 && lease.log.some(args => args[0] === 'release' && args[1] === 'l-again'), 'a lease that should not exist is released');
});

test('smoke, a warning line before HUB_RESOURCE_RETIRED on stderr is still a correct refusal', async () => {
  const w = world();
  const inner = w.cli;
  w.cli = async args => {
    const answer = await inner(args);
    return args[0] === 'lease' && w.retired ? { ...answer, stderr: `hub-device: warning: HUB_REGISTRY_FORMAT something\n${answer.stderr}` } : answer;
  };
  assert.match(await w.run(), /^HUB_SMOKE_OK /);
});

test('smoke, a retire that is refused is a failure at retire', async () => {
  const w = world({ retire: () => out(1, '', 'HUB_API_DOWN') });
  await assert.rejects(w.run(), error => error.step === 'retire');
});

test('smoke, a seam that throws still cleans up', async () => {
  const w = world();
  w.members = () => { throw new Error('registry unreadable'); };
  await assert.rejects(w.run(), error => error.step === 'unexpected' && /registry unreadable/.test(error.message));
  assert.ok(w.retired && w.leases === 1 && verbs(w).includes('release'));
});

test('smoke, arguments are checked', async () => {
  await assert.rejects(hubSmoke({ cli: async () => out(0) }), TypeError);
  await assert.rejects(hubSmoke({ ref: 'v1' }), TypeError);
});

test('phoneWordMembers: the phone word after the retired narrowing, over a lock dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-smoke-members-'));
  try {
    const env = { HUB_LOCK_DIR: dir, HOME: dir, HUB_EVENT_DIR: join(dir, 'events') };
    assert.deepEqual(phoneWordMembers({ env }).slice(0, 2), ['s24', 's26'], 'no file: the seed, in the phone word\'s order');
    const seeded = seed(loadDevices({}), { qaDevices: () => [] });
    const { record, resources } = planRegister({ resources: seeded.resources }, { kind: 'phone', name: NAME, host: 'linux', identity: { model: 'hub smoke' }, capabilities: {} });
    await writeRegistry({ env, if_rev: 0, resources, pools: seeded.pools, hostId: 'test-host', log: () => {} });
    assert.ok(phoneWordMembers({ env }).includes(NAME), 'a registered phone joins the phone word');
    await writeRegistry({ env, if_rev: 1, resources: resources.map(entry => (entry.id === record.id ? { ...entry, retired_at: '2026-11-25T00:01:00.000Z' } : entry)), pools: seeded.pools, hostId: 'test-host', log: () => {} });
    assert.ok(!phoneWordMembers({ env }).includes(NAME), 'a retired one is gone from it');
    assert.ok(phoneWordMembers({ env }).includes('s24'));
    await writeRegistry({ env, if_rev: 2, resources: resources.map(entry => (entry.kind === 'phone' ? { ...entry, retired_at: '2026-11-25T00:02:00.000Z' } : entry)), pools: seeded.pools, hostId: 'test-host', log: () => {} });
    assert.deepEqual(phoneWordMembers({ env }), [], 'every phone retired: none is left, and that is an empty list, not an error');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hosts:install never runs the smoke: it writes a permanent retired record, so it is its own command', () => {
  const source = readFileSync(fileURLToPath(new URL('../hosts.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /hosts\/smoke|hubSmoke|hosts:smoke/);
  const install = readFileSync(fileURLToPath(new URL('./units/install.sh', import.meta.url)), 'utf8');
  assert.doesNotMatch(install, /smoke/);
});

test('hubDeviceCli runs the command with its own words first, reports the exit code, and returns stdout and stderr', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-smoke-cli-'));
  try {
    const script = join(dir, 'stub.mjs');
    writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\nprocess.stderr.write('warned');\nprocess.exit(Number(process.env.STUB_EXIT ?? 0));\n");
    const ok = await hubDeviceCli(`${process.execPath} ${script} first`, { env: { ...process.env, STUB_EXIT: '0' } })(['lease', 'x y', '--json']);
    assert.deepEqual([ok.code, JSON.parse(ok.stdout), ok.stderr], [0, ['first', 'lease', 'x y', '--json'], 'warned']);
    const bad = await hubDeviceCli(`${process.execPath} ${script}`, { env: { ...process.env, STUB_EXIT: '2' } })(['status']);
    assert.deepEqual([bad.code, JSON.parse(bad.stdout), bad.stderr], [2, ['status'], 'warned']);
    const gone = await hubDeviceCli(join(dir, 'no-such-command'))(['status']);
    assert.equal(gone.code, 127);
    assert.ok(typeof gone.stderr === 'string' && gone.stderr !== '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the CLI entry refuses an unknown argument with HUB_SMOKE_FAILED on stderr, exit 1, and no hub-device call', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-smoke-entry-'));
  try {
    const stub = join(dir, 'stub.mjs');
    const called = join(dir, 'called');
    writeFileSync(stub, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(called)}, 'yes');\n`);
    const entry = fileURLToPath(new URL('./smoke.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [entry, '--bogus', '--hub-device', `${process.execPath} ${stub}`], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /HUB_SMOKE_FAILED .*--bogus/);
    assert.equal(result.stdout, '');
    assert.throws(() => readFileSync(called), { code: 'ENOENT' }, 'hub-device was never called');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------------- Story 7.9: the holds phase

const parseMs = text => { const m = /^(\d+)([sm]?)$/.exec(String(text)); return m === null ? NaN : Number(m[1]) * (m[2] === 'm' ? 60_000 : m[2] === 's' ? 1000 : 1); };

// One shared lock state for `target` that the fake `cli` and the fake `fetchImpl` both mutate, so the two doors answer one Claims library.
// Waits are promises settled when the lock is released, force-released or the waiter is withdrawn.
function holdsWorld({ target = NAME, busy = false, hideWaiters = false, cliStaysWaiting = false, apiExtendIgnoresWaiters = false, cliExtendIgnoresWaiters = false, extendMs = null } = {}) {
  const hold = { lease: busy ? 'someone-else' : null, holder: busy ? 'somebody' : null, why: busy ? 'work' : null, expiresAt: null, queue: [] };
  const w = world({ status: wd => { w.statusAt.push(wd.clock); return out(0, JSON.stringify(statusBody(wd))); } });
  w.statusAt = [];
  const leaseBody = id => ({ lease_id: id, resource: target, lock: target, device: target, holder: hold.holder, why: hold.why, claimant_kind: 'agent', started_at: 'x', expires_at: new Date(hold.expiresAt).toISOString(), env: { HUB_LEASE_ID: id, HUB_DEVICE: target, ANDROID_ADB_SERVER_PORT: '5037' }, emulator: null });
  const grant = ({ id, holder, why, forMs }) => { hold.lease = id; hold.holder = holder; hold.why = why; hold.expiresAt = w.clock + forMs; return leaseBody(id); };
  const promote = () => {
    hold.lease = null; hold.holder = null; hold.why = null; hold.expiresAt = null;
    const next = hold.queue.shift();
    if (next) next.settle({ kind: 'ok', body: grant(next) });
  };
  const ops = {
    knows: id => hold.lease === id || hold.queue.some(entry => entry.id === id),
    take(request) {
      if (hold.lease === null && hold.queue.length === 0) return { kind: 'ok', body: grant(request) };
      if (!(request.waitMs > 0)) return { kind: 'busy' };
      return new Promise(settle => hold.queue.push({ ...request, settle }));
    },
    extend({ id, forMs, door }) {
      if (id !== hold.lease) return { kind: 'none' };
      if (hold.queue.length > 0 && !(door === 'api' ? apiExtendIgnoresWaiters : cliExtendIgnoresWaiters)) return { kind: 'refused' };
      hold.expiresAt += extendMs ?? forMs;
      return { kind: 'ok', body: leaseBody(id) };
    },
    force({ id, why }) {
      if (id !== hold.lease) return { kind: 'none' };
      const body = { lease_id: id, outcome: 'force-released', resource: target, lock: target, device: target, holder: hold.holder, why };
      promote();
      return { kind: 'ok', body };
    },
    release({ id }) {
      if (id === hold.lease) { promote(); return { kind: 'released' }; }
      const index = hold.queue.findIndex(entry => entry.id === id);
      if (index === -1) return { kind: 'none' };
      const [gone] = hold.queue.splice(index, 1);
      gone.settle({ kind: 'cancelled' });
      return { kind: 'cancelled' };
    },
  };
  function statusBody(wd) {
    const phones = [{ device: 's24', held: 'free' }, ...(wd.registered && !wd.retired ? [{ device: NAME, held: 'free' }] : [])];
    const entry = phones.find(phone => phone.device === target);
    if (entry) Object.assign(entry, { lock: target, held: hold.lease ? 'lease' : 'free', holder: hold.holder, lease_id: hold.lease, why: hold.why, expires_at: hold.expiresAt === null ? null : new Date(hold.expiresAt).toISOString() });
    let waiters = hideWaiters ? [] : hold.queue.map((entry2, index) => ({ lock: target, device: target, position: index + 1, lease_id: entry2.id, holder: entry2.holder }));
    if (cliStaysWaiting && String(hold.lease).endsWith('-b-cli')) waiters = [{ lock: target, device: target, position: 1, lease_id: hold.lease, holder: hold.holder }];
    return { phones, waiters };
  }

  const fetchLog = [];
  const reply = (status, payload) => ({ status, text: async () => JSON.stringify(payload) });
  w.fetchLog = fetchLog;
  w.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/health') return health()();
    const body = init.body ? JSON.parse(init.body) : {};
    fetchLog.push({ method: init.method, path, body });
    if (path === '/leases') {
      const answer = await ops.take({ id: body.id, holder: body.holder, why: body.why, forMs: body.for_ms, waitMs: body.wait_ms ?? 0 });
      if (answer.kind === 'ok') return reply(200, answer.body);
      return answer.kind === 'busy' ? reply(409, { code: 'HUB_LOCK_TIMEOUT', reason: 'busy', detail: 'host lock is held' }) : reply(409, { code: 'HUB_LEASE_CANCELLED', reason: 'cancelled', detail: 'cancelled by x' });
    }
    const [, id, action] = /^\/leases\/([^/]+)\/(extend|force-release|release)$/.exec(path) ?? [];
    if (action === 'extend') {
      const answer = ops.extend({ id, forMs: body.for_ms, door: 'api' });
      return answer.kind === 'ok' ? reply(200, answer.body) : answer.kind === 'refused' ? reply(409, { code: 'HUB_LEASE_EXTEND_REFUSED', reason: 'waiters', detail: 'waiters' }) : reply(404, { code: 'HUB_LEASE_NOT_FOUND', reason: 'unknown' });
    }
    if (action === 'force-release') { const answer = ops.force({ id, why: body.why }); return answer.kind === 'ok' ? reply(200, answer.body) : reply(404, { code: 'HUB_LEASE_NOT_FOUND', reason: 'unknown' }); }
    if (action === 'release') { const answer = ops.release({ id }); return reply(200, { lease_id: id, outcome: answer.kind === 'none' ? 'none' : answer.kind, resource: target, lock: target, device: target }); }
    return reply(404, { code: 'HUB_NO_ROUTE' });
  };

  const base = w.cli;
  const flag = (args, name) => args[args.indexOf(name) + 1];
  w.cli = async args => {
    const [verb] = args;
    if (verb === 'lease' && args.includes('--id')) {
      w.log.push(args);
      const answer = await ops.take({ id: flag(args, '--id'), holder: flag(args, '--holder'), why: flag(args, '--why'), forMs: parseMs(flag(args, '--for')), waitMs: parseMs(flag(args, '--wait')) });
      if (answer.kind === 'ok') return out(0, JSON.stringify({ lease_id: answer.body.lease_id, device: target, holder: answer.body.holder, why: answer.body.why, expires_at: answer.body.expires_at, env: answer.body.env }));
      return answer.kind === 'busy' ? out(76, '', 'HUB_LOCK_TIMEOUT host lock is held by somebody') : out(1, '', 'HUB_LEASE_CANCELLED cancelled by x');
    }
    if (verb === 'extend') {
      w.log.push(args);
      const answer = ops.extend({ id: args[1], forMs: parseMs(flag(args, '--for')), door: 'cli' });
      return answer.kind === 'ok' ? out(0, JSON.stringify({ lease_id: args[1], lock: target, device: target, expires_at: answer.body.expires_at })) : answer.kind === 'refused' ? out(76, '', 'HUB_LEASE_EXTEND_REFUSED a waiter is in line') : out(2, '', 'HUB_LEASE_NOT_FOUND');
    }
    if (verb === 'force-release') {
      w.log.push(args);
      const answer = ops.force({ id: args[1], why: flag(args, '--why') });
      return answer.kind === 'ok' ? out(0, JSON.stringify(answer.body)) : out(2, '', 'HUB_LEASE_NOT_FOUND');
    }
    if (verb === 'release' && ops.knows(args[1])) {
      w.log.push(args);
      const answer = ops.release({ id: args[1] });
      return out(0, answer.kind === 'released' ? `HUB_DEVICE_RELEASED ${target} ${args[1]}\n` : `HUB_DEVICE_CANCELLED ${target} ${args[1]} (it was still waiting)\n`);
    }
    return base(args);
  };
  w.hold = hold;
  w.runHolds = (extra = {}) => w.run({ fetchImpl: w.fetch, holds: true, ...extra });
  w.parity = (extra = {}) => holdParity({ target, tag: NAME, ref: 'v1.2.53', cli: w.cli, api: apiCaller(w.fetch, policy), now: w.now, sleep: w.sleep, log: line => w.lines.push(line), ...extra });
  return w;
}

const nonStatus = w => verbs(w).filter(verb => verb !== 'status');

test('holds, happy: the API and the CLI traces are equal, six snapshots, then retire and the unchanged OK line', async () => {
  const w = holdsWorld();
  const line = await w.runHolds();
  assert.equal(line, 'HUB_SMOKE_OK v1.2.53 res-smoke-x leasable after 0 ms');
  const holdsLine = w.lines.find(text => text.startsWith('HUB_SMOKE holds: '));
  assert.equal(holdsLine, 'HUB_SMOKE holds: api and cli match on smoke-x (6 steps: take-a, wait-b, extend-refused, force-release, extend-b, release-b)');
  assert.ok(w.lines.indexOf(holdsLine) > w.lines.findIndex(text => text.startsWith('HUB_SMOKE release:')) && w.lines.indexOf(holdsLine) < w.lines.findIndex(text => text.startsWith('HUB_SMOKE retire:')), 'between release and retire');
  assert.deepEqual(nonStatus(w), ['registry list', 'registry add', 'lease', 'release', 'lease', 'lease', 'extend', 'force-release', 'extend', 'release', 'registry retire', 'lease']);
  assert.deepEqual(w.log.find(args => args[0] === 'lease' && args.includes(`${NAME}-a-cli`)), ['lease', NAME, '--no-connect', '--wait', '0', '--for', '2m', '--why', 'hosts:smoke v1.2.53 holds', '--holder', 'hosts:smoke', '--id', `${NAME}-a-cli`, '--json']);
  assert.deepEqual(w.log.find(args => args[0] === 'lease' && args.includes(`${NAME}-b-cli`)).slice(0, 5), ['lease', NAME, '--no-connect', '--wait', '30s']);
  assert.deepEqual(w.log.find(args => args[0] === 'extend'), ['extend', `${NAME}-a-cli`, '--for', '1m', '--holder', 'hosts:smoke', '--json']);
  assert.deepEqual(w.log.find(args => args[0] === 'force-release'), ['force-release', `${NAME}-a-cli`, '--why', 'hosts:smoke v1.2.53 holds', '--holder', 'hosts:smoke', '--json']);
  assert.deepEqual(w.fetchLog.map(call => `${call.method} ${call.path}`), ['POST /leases', 'POST /leases', `POST /leases/${NAME}-a-api/extend`, `POST /leases/${NAME}-a-api/force-release`, `POST /leases/${NAME}-b-api/extend`, `POST /leases/${NAME}-b-api/release`]);
  assert.deepEqual(w.fetchLog[0].body, { resource: NAME, for_ms: 120_000, holder: 'hosts:smoke', why: 'hosts:smoke v1.2.53 holds', id: `${NAME}-a-api` });
  assert.deepEqual(w.fetchLog[1].body, { resource: NAME, for_ms: 120_000, holder: 'hosts:smoke', why: 'hosts:smoke v1.2.53 holds', id: `${NAME}-b-api`, wait_ms: 30_000 });
  assert.deepEqual(w.fetchLog[2].body, { for_ms: HOLD_EXTEND_MS, holder: 'hosts:smoke' });
  assert.deepEqual(w.fetchLog[3].body, { why: 'hosts:smoke v1.2.53 holds', holder: 'hosts:smoke' });
  assert.ok(w.hold.lease === null && w.hold.queue.length === 0 && w.retired);
});

test('holdParity, the traces: six snapshots per door, ids mapped to A and B, the two traces deep equal', async () => {
  const w = holdsWorld();
  w.registered = true;
  const { target, traces } = await w.parity();
  assert.equal(target, NAME);
  assert.equal(traces.api.length, 6);
  assert.deepEqual(traces.api, traces.cli);
  assert.deepEqual(traces.api.map(entry => entry.step), ['take-a', 'wait-b', 'extend-refused', 'force-release', 'extend-b', 'release-b']);
  const [take, wait, refused, forced, extended, released] = traces.api;
  assert.deepEqual([take.held, take.holder, take.why, take.lease, take.waiters], ['lease', 'hosts:smoke', 'hosts:smoke v1.2.53 holds', 'A', []]);
  assert.deepEqual(take.answer, { lease: 'A', device: NAME, holder: 'hosts:smoke', why: 'hosts:smoke v1.2.53 holds', env: ['ANDROID_ADB_SERVER_PORT', 'HUB_DEVICE', 'HUB_LEASE_ID'] });
  assert.deepEqual([wait.lease, wait.waiters], ['A', [{ lease: 'B', position: 1, holder: 'hosts:smoke' }]]);
  assert.deepEqual(refused.answer, { outcome: 'refused' });
  assert.deepEqual([forced.lease, forced.waiters, forced.answer.forced.lease, forced.answer.granted.lease], ['B', [], 'A', 'B']);
  assert.deepEqual([extended.answer.outcome, extended.lease], ['extended', 'B']);
  assert.deepEqual([released.held, released.lease, released.holder, released.why, released.waiters], ['free', null, null, null, []]);
});

test('holds: false is the 6.12 world: the exact call list, no Hold route, no extra status', async () => {
  const w = holdsWorld();
  await w.run({ fetchImpl: w.fetch });
  assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'registry retire', 'lease', 'status']);
  assert.deepEqual(w.fetchLog, []);
  assert.ok(!w.lines.some(text => text.startsWith('HUB_SMOKE holds')));
  const v = holdsWorld();
  await v.run({ fetchImpl: v.fetch, holds: false });
  assert.deepEqual(verbs(v), verbs(w));
});

test('holds, the target is busy: HUB_SMOKE_FAILED holds, nothing was taken, the phone is retired', async () => {
  const w = holdsWorld({ busy: true });
  await assert.rejects(w.runHolds(), error => error.step === 'holds' && /^HUB_SMOKE_FAILED holds: smoke-x is not free \(lease by somebody, 0 waiting\)/.test(error.message));
  assert.deepEqual(w.fetchLog, [], 'no API take');
  assert.ok(!w.log.some(args => args[0] === 'lease' && args.includes('--id')), 'no CLI take');
  assert.ok(w.retired && w.lines.some(text => /^HUB_SMOKE cleanup: retired res-smoke-x/.test(text)));
});

test('holds, a target someone waits on is not free either', async () => {
  const w = holdsWorld();
  w.hold.queue.push({ id: 'other-wait', holder: 'x', why: 'y', forMs: 1, waitMs: 1, settle: () => {} });
  await assert.rejects(w.runHolds(), error => /not free \(free, 1 waiting\): nothing was taken/.test(error.message));
  assert.deepEqual(w.fetchLog, []);
});

test('holds, the doors differ: status still shows B waiting on the CLI side', async () => {
  const w = holdsWorld({ cliStaysWaiting: true });
  await assert.rejects(w.runHolds(), error => error.step === 'holds' && /^HUB_SMOKE_FAILED holds: api and cli differ at force-release: api \{.*\}, cli \{.*"waiters":\[\{"lease":"B"/.test(error.message));
  assert.ok(w.retired && w.hold.lease === null && w.hold.queue.length === 0, 'ids released, phone retired');
});

test('holds, the doors differ: the API extend is allowed while B waits', async () => {
  const w = holdsWorld({ apiExtendIgnoresWaiters: true });
  await assert.rejects(w.runHolds(), error => /^HUB_SMOKE_FAILED holds: api and cli differ at extend-refused: /.test(error.message) && /"outcome":"extended"/.test(error.message) && /"outcome":"refused"/.test(error.message));
  assert.ok(w.retired && w.hold.lease === null);
});

test('holds, both doors equally wrong is still a failure: an extend allowed while B waits on both', async () => {
  const w = holdsWorld({ apiExtendIgnoresWaiters: true, cliExtendIgnoresWaiters: true });
  await assert.rejects(w.runHolds(), error => error.step === 'holds' && /^HUB_SMOKE_FAILED holds: api and cli agree at extend-refused, but the state is wrong: /.test(error.message));
  assert.ok(w.retired && w.hold.lease === null);
});

test('holds, B never waits: HUB_SMOKE_FAILED after a bounded 10 s on the fake clock, B then A released, no status read after the deadline', async () => {
  const w = holdsWorld({ hideWaiters: true });
  await assert.rejects(w.runHolds(), error => error.step === 'holds' && /^HUB_SMOKE_FAILED holds: api B never waited: status did not list it within 10 s/.test(error.message));
  assert.ok(Math.max(...w.statusAt) - Math.min(...w.statusAt) < WAITER_SHOWS_WITHIN_MS, 'no status read at or after the deadline');
  const cleanup = w.lines.filter(text => text.startsWith('HUB_SMOKE cleanup:'));
  assert.deepEqual(cleanup.slice(0, 2), [`HUB_SMOKE cleanup: released ${NAME}-b-api`, `HUB_SMOKE cleanup: released ${NAME}-a-api`]);
  assert.ok(w.lines.some(text => /cleanup: retired res-smoke-x/.test(text)) && w.retired);
  assert.ok(w.hold.lease === null && w.hold.queue.length === 0, 'the waiter is withdrawn and A is released');
});

test('holds, a clock that never advances still ends the wait (bounded tries)', async () => {
  const w = holdsWorld({ hideWaiters: true });
  await assert.rejects(w.runHolds({ sleep: async () => {} }), /B never waited/);
  assert.ok(w.statusAt.length < 40);
});

test('holds, an extend that does not move expires_at by exactly 60 000 ms fails at extend, ids released', async () => {
  const w = holdsWorld({ extendMs: 1000 });
  await assert.rejects(w.runHolds(), error => error.step === 'holds' && /^HUB_SMOKE_FAILED holds: api extend of B moved expires_at by 1000 ms, not 60000 ms/.test(error.message));
  assert.ok(w.hold.lease === null && w.retired);
  assert.ok(w.lines.some(text => text === `HUB_SMOKE cleanup: released ${NAME}-b-api`));
});

test('holds, a take that is refused fails at holds and releases what it started', async () => {
  const w = holdsWorld();
  const inner = w.fetch;
  w.fetch = async (url, init) => (new URL(url).pathname === '/leases' && JSON.parse(init.body).id.endsWith('-a-api') ? { status: 409, text: async () => JSON.stringify({ code: 'HUB_LOCK_TIMEOUT', detail: 'busy' }) } : inner(url, init));
  await assert.rejects(w.runHolds(), error => /^HUB_SMOKE_FAILED holds: api take of A failed \(status 409 HUB_LOCK_TIMEOUT: busy\)/.test(error.message));
  assert.ok(w.retired);
});

test('holds, a transport failure of the API is a failed take, not an unhandled rejection', async () => {
  const w = holdsWorld();
  await assert.rejects(w.runHolds({ fetchImpl: async url => { if (new URL(url).pathname === '/health') return health()(); throw new Error('socket hang up'); } }), error => /api take of A failed \(status 0 HUB_API_DOWN: socket hang up\)/.test(error.message));
  assert.ok(w.retired);
});

test('holds on a named word: holds: s24 runs the phase on s24 and the retire is still the test phone\'s', async () => {
  const w = holdsWorld({ target: 's24' });
  const line = await w.run({ fetchImpl: w.fetch, holds: 's24' });
  assert.match(line, /^HUB_SMOKE_OK /);
  assert.ok(w.lines.includes('HUB_SMOKE holds: api and cli match on s24 (6 steps: take-a, wait-b, extend-refused, force-release, extend-b, release-b)'));
  assert.ok(w.fetchLog.every(call => call.path !== '/leases' || call.body.resource === 's24'));
  assert.ok(w.log.filter(args => args[0] === 'lease' && args.includes('--id')).every(args => args[1] === 's24' && args.includes('--no-connect')));
  assert.ok(w.fetchLog[0].body.id.startsWith(`${NAME}-a-`), 'the id tag is the smoke phone\'s name');
  assert.ok(w.retired);
});

test('holds, a status that does not list the target, or none at all, is a failure', async () => {
  const w = holdsWorld({ target: 's26' });
  await assert.rejects(w.run({ fetchImpl: w.fetch, holds: 's26' }), error => /status does not list s26/.test(error.message));
  const v = holdsWorld();
  const inner = v.cli;
  v.cli = async args => (args[0] === 'status' && v.registered && v.leases === 1 && v.statusAt.length >= 2 ? out(1, '', 'boom') : inner(args));
  await assert.rejects(v.runHolds(), error => error.step === 'holds' && /status --json gave no phones/.test(error.message));
  assert.ok(v.retired);
});

test('holds, a seam that throws still cleans up and fails at holds', async () => {
  const w = holdsWorld();
  const inner = w.cli;
  w.registered = true;
  w.cli = async args => { if (args[0] === 'extend') throw new Error('cli exploded'); return inner(args); };
  await assert.rejects(w.parity(), error => error.step === 'holds' && /cli extend of B failed \(exit 127: cli exploded\)/.test(error.message));
  assert.ok(w.hold.lease === null && w.hold.queue.length === 0, 'ids released');
});

test('holdParity, arguments are checked, and hubSmoke refuses a holds that is neither a boolean nor a word', async () => {
  await assert.rejects(holdParity({ tag: 'x', cli: async () => out(0), api: async () => ({}) }), TypeError);
  await assert.rejects(holdParity({ target: 'x', cli: async () => out(0), api: async () => ({}) }), TypeError);
  await assert.rejects(holdParity({ target: 'x', tag: 'x' }), TypeError);
  await assert.rejects(hubSmoke({ ref: 'v1', cli: async () => out(0), holds: 3 }), TypeError);
  await assert.rejects(hubSmoke({ ref: 'v1', cli: async () => out(0), holds: '' }), TypeError);
});

test('apiCaller: posts JSON to the policy port, answers {status, body}, never rejects, and times out at the wait plus 30 s (else 30 s)', async () => {
  const seen = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = ms => { seen.push(ms); return original.call(AbortSignal, 60_000); };
  try {
    const fetchImpl = async (url, init) => {
      seen.push([url, init.method, init.headers['content-type'] ?? null, init.body ?? null]);
      if (url.endsWith('/boom')) throw new Error('reset');
      return { status: 409, text: async () => JSON.stringify({ code: 'X' }) };
    };
    const call = apiCaller(fetchImpl, policy);
    assert.deepEqual(await call({ path: '/leases', body: { a: 1 }, waitMs: 30_000 }), { status: 409, body: { code: 'X' } });
    assert.deepEqual(await call({ path: '/leases/x/release', body: {} }), { status: 409, body: { code: 'X' } });
    assert.deepEqual(await call({ method: 'GET', path: '/leases/x' }), { status: 409, body: { code: 'X' } });
    assert.deepEqual(await call({ path: '/boom', body: {} }), { status: 0, body: { code: 'HUB_API_DOWN', detail: 'reset' } });
    assert.deepEqual(seen.filter(entry => typeof entry === 'number'), [60_000, 30_000, 30_000, 30_000]);
    assert.deepEqual(seen.find(entry => Array.isArray(entry)), ['http://127.0.0.1:8794/leases', 'POST', 'application/json', '{"a":1}']);
    assert.deepEqual(seen.filter(entry => Array.isArray(entry))[2], ['http://127.0.0.1:8794/leases/x', 'GET', null, null]);
  } finally { AbortSignal.timeout = original; }
});

test('the CLI arguments: --holds-on takes a word, --no-holds turns the phase off, the default is on, a bad combination is a usage failure', () => {
  assert.deepEqual(parseSmokeArgs([]), { hubDevice: 'hub-device', ref: undefined, holds: true, stream: true, restart: false, lanes: false, history: false, signals: true, capacity: true, probe: true });
  assert.equal(parseSmokeArgs(['--holds-on', 's24']).holds, 's24');
  assert.equal(parseSmokeArgs(['--no-holds']).holds, false);
  assert.deepEqual(parseSmokeArgs(['--hub-device', 'node x.mjs', '--ref', 'v1.2.56', '--no-holds']), { hubDevice: 'node x.mjs', ref: 'v1.2.56', holds: false, stream: true, restart: false, lanes: false, history: false, signals: true, capacity: true, probe: true });
  assert.throws(() => parseSmokeArgs(['--holds-on']), /--holds-on takes a value/);
  assert.throws(() => parseSmokeArgs(['--holds-on', '--no-holds']), /--holds-on takes a value/);
  assert.throws(() => parseSmokeArgs(['--holds-on', 's24', '--no-holds']), /exclude each other/);
  assert.throws(() => parseSmokeArgs(['--no-holds', 'stray']), /unknown: stray/);
});

test('the CLI entry: --holds-on without a value, or with --no-holds, fails with exit 1 and never calls hub-device', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-smoke-holds-entry-'));
  try {
    const stub = join(dir, 'stub.mjs');
    const called = join(dir, 'called');
    writeFileSync(stub, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(called)}, 'yes');\n`);
    const entry = fileURLToPath(new URL('./smoke.mjs', import.meta.url));
    for (const extra of [['--holds-on'], ['--holds-on', 's24', '--no-holds']]) {
      const result = spawnSync(process.execPath, [entry, ...extra, '--hub-device', `${process.execPath} ${stub}`], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(result.status, 1, extra.join(' '));
      assert.match(result.stderr, /^HUB_SMOKE_FAILED /);
      assert.equal(result.stdout, '');
      assert.throws(() => readFileSync(called), { code: 'ENOENT' }, 'hub-device was never called');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runEntry forwards holds (true by default, a word, false), the ref and the hub-device command to hubSmoke, and resolves the exit code', async () => {
  const calls = [];
  const makes = [];
  const seams = fail => ({ smoke: async options => { calls.push(options); if (fail) throw fail; }, makeCli: command => { makes.push(command); return `cli:${command}`; }, defaultRef: () => 'v-default' });
  assert.equal(await runEntry([], seams()), 0);
  assert.equal(await runEntry(['--holds-on', 's24', '--ref', 'v1.2.56', '--hub-device', 'node x.mjs'], seams()), 0);
  assert.equal(await runEntry(['--no-holds'], seams()), 0);
  assert.deepEqual(calls, [
    { ref: 'v-default', cli: 'cli:hub-device', holds: true, stream: true, restart: false, lanes: false, history: false, signals: true, capacity: true, probe: true },
    { ref: 'v1.2.56', cli: 'cli:node x.mjs', holds: 's24', stream: true, restart: false, lanes: false, history: false, signals: true, capacity: true, probe: true },
    { ref: 'v-default', cli: 'cli:hub-device', holds: false, stream: true, restart: false, lanes: false, history: false, signals: true, capacity: true, probe: true },
  ]);
  assert.deepEqual(makes, ['hub-device', 'node x.mjs', 'hub-device']);
  const before = calls.length;
  assert.equal(await runEntry(['--holds-on'], seams()), 1);
  assert.equal(calls.length, before, 'a usage failure never reaches hubSmoke');
  assert.equal(await runEntry([], seams(Object.assign(new Error('HUB_SMOKE_FAILED holds: x'), { smoke: true }))), 1);
});

// ---------------------------------------------------------------------------------------------------- Story 8.7: the stream phase

const encoder = new TextEncoder();
const tick = () => new Promise(done => setImmediate(done));
const frameText = (id, type, data) => `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const BOOT_A = 'aaaaaaaaaaaa';
const BOOT_B = 'bbbbbbbbbbbb';
const LEASE = `${NAME}-s`;

// A fake service for `/stream`, `/health` and the CLI's Lease on one phone. `/stream` answers a Response over a ReadableStream that the
// fake pushes into. The fake clock lives in `w.clock`: `w.sleep` yields (setImmediate), honours an abort, and then either runs the next
// scheduled push that falls inside the wait (moving the clock to it, so a read and a timeout race deterministically) or moves the clock by
// the whole wait.
function streamWorld(knobs = {}) {
  const {
    opening = null, statusAfterMs = 0, noStatus = false, neverIdle = false, silent = false, restartEndsStream = true, reconnect = 'reset',
    leaseLostOnRestart = false, healthAfterTries = 1, restartCode = 0, leaseRefused = false, streamEnds = false, staleStatus = null,
  } = knobs;
  const w = world({ status: wd => out(0, JSON.stringify({ phones: [{ device: 's24' }, ...(wd.registered && !wd.retired ? [{ device: NAME, held: srv.held ? 'lease' : 'free', lease_id: srv.held }] : [])] })) });
  const srv = { boot: BOOT_A, seq: 0, held: null, ctrl: null, closed: true, timers: [], connections: 0, requests: [], restarts: 0, healthTries: 0, restarted: false };
  w.srv = srv;
  const doc = (held = srv.held) => ({ format: 1, contract: 1, hosts: { linux: { phones: [{ device: 's24', held: 'free', lease_id: null }, { device: NAME, held: held ? 'lease' : 'free', lease_id: held }] } }, registry: {}, stale: false, checked_at: 'x' });
  const push = text => { if (!srv.closed) srv.ctrl.enqueue(encoder.encode(text)); };
  const emit = (type, extra = {}) => { srv.seq += 1; push(frameText(`${srv.boot}-${srv.seq}`, type, { type, seq: srv.seq, key: type, at: 'x', ...extra })); };
  const idle = () => {
    srv.timers = srv.timers.filter(timer => timer.tag !== 'idle');
    if (silent || srv.closed) return;
    srv.timers.push(neverIdle ? { tag: 'idle', at: w.clock + 10_000, run: () => { emit('status', { status: doc() }); idle(); } } : { tag: 'idle', at: w.clock + 15_000, run: () => { push(': keepalive\n\n'); idle(); } });
  };
  const changed = kind => {
    if (srv.closed) return;
    const send = () => { if (noStatus) emit('event', { event_id: 'e1', event: { type: 'lease' } }); else emit('status', { status: staleStatus === kind ? doc(kind === 'lease' ? null : LEASE) : doc() }); idle(); };
    if (statusAfterMs > 0) srv.timers.push({ tag: 'change', at: w.clock + statusAfterMs, run: send }); else send();
  };
  w.sleep = async (ms, signal) => {
    await tick();
    if (signal?.aborted) return;
    const target = w.clock + ms;
    const due = srv.timers.filter(timer => timer.at <= target).sort((a, b) => a.at - b.at)[0];
    if (due) { srv.timers.splice(srv.timers.indexOf(due), 1); w.clock = Math.max(w.clock, due.at); due.run(); await tick(); return; }
    w.clock = target;
  };

  const sse = (head, signal) => {
    const body = new ReadableStream({ start(ctrl) { srv.ctrl = ctrl; srv.closed = false; }, cancel() { srv.closed = true; } });
    signal?.addEventListener('abort', () => { srv.closed = true; try { srv.ctrl.error(new Error('aborted')); } catch { /* done */ } });
    srv.connections += 1;
    push(head);
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const open = (init, lastEventId) => {
    const kind = lastEventId === undefined ? opening : null;
    if (kind === 'status503') return new Response('{}', { status: 503, headers: { 'content-type': 'application/problem+json' } });
    if (kind === 'type') return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    const response = sse(kind === 'noRetry' ? '' : 'retry: 3000\n\n', init.signal);
    const type = lastEventId === undefined ? 'ready' : reconnect;
    if (kind === 'notReady') emit('status', { status: doc() });
    else if (kind === 'badId') push(frameText('nope', 'ready', { type: 'ready', status: doc() }));
    else if (kind === 'noHosts') push(frameText(`${srv.boot}-${srv.seq}`, 'ready', { type: 'ready', status: {} }));
    else if (kind === 'noRetry') push(frameText(`${srv.boot}-${srv.seq}`, 'ready', { type: 'ready', status: doc() }));
    else push(frameText(`${srv.boot}-${srv.seq}`, type, { type, seq: srv.seq, key: type, at: 'x', ...(type === 'reset' ? { reason: 'unresumable' } : {}), status: doc() }));
    if (streamEnds) { srv.ctrl.close(); srv.closed = true; }
    idle();
    return response;
  };

  w.fetchLog = [];
  w.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    w.fetchLog.push({ path, headers: init.headers ?? {} });
    if (path === '/stream') {
      srv.requests.push(init.headers?.['Last-Event-ID']);
      return open(init, init.headers?.['Last-Event-ID']);
    }
    if (path === '/health' && srv.restarted) {
      srv.healthTries += 1;
      if (srv.healthTries <= healthAfterTries) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }
    return health()();
  };
  w.restartUnit = async () => {
    srv.restarts += 1;
    if (restartCode !== 0) return out(restartCode, '', 'Failed to restart');
    srv.restarted = true;
    if (restartEndsStream) { srv.timers = []; try { srv.ctrl.close(); } catch { /* done */ } srv.closed = true; }
    srv.boot = BOOT_B;
    srv.seq = 0;
    if (leaseLostOnRestart) srv.held = null;
    return out(0);
  };

  const base = w.cli;
  w.cli = async args => {
    if (args[0] === 'lease' && args.includes('--id')) {
      w.log.push(args);
      if (leaseRefused) return out(76, '', 'HUB_LOCK_TIMEOUT busy');
      srv.held = args[args.indexOf('--id') + 1];
      changed('lease');
      return out(0, JSON.stringify({ lease_id: srv.held, device: NAME }));
    }
    if (args[0] === 'release' && args[1] === LEASE) {
      w.log.push(args);
      srv.held = null;
      changed('release');
      return out(0, `HUB_DEVICE_RELEASED ${NAME} ${LEASE}\n`);
    }
    return base(args);
  };
  w.runStream = (extra = {}) => w.run({ fetchImpl: w.fetch, stream: true, restartUnit: w.restartUnit, ...extra });
  w.check = (extra = {}) => streamCheck({ tag: NAME, ref: 'v1.2.53', cli: w.cli, fetchImpl: w.fetch, policy, restartUnit: w.restartUnit, now: w.now, sleep: w.sleep, log: line => w.lines.push(line), ...extra });
  return w;
}

const streamLines = w => w.lines.filter(line => /^HUB_SMOKE (stream|restart):/.test(line));

test('stream, happy: /stream opens, a CLI Lease shows in a status frame, a keepalive arrives idle; the line, then retire and the unchanged OK line', async () => {
  const w = streamWorld({ statusAfterMs: 300 });
  const line = await w.runStream();
  assert.equal(line, 'HUB_SMOKE_OK v1.2.53 res-smoke-x leasable after 0 ms');
  assert.deepEqual(streamLines(w), ['HUB_SMOKE stream: status frame 300 ms after the lease, keepalive after 15000 ms idle']);
  assert.ok(w.lines.indexOf(streamLines(w)[0]) > w.lines.findIndex(text => text.startsWith('HUB_SMOKE release:')) && w.lines.indexOf(streamLines(w)[0]) < w.lines.findIndex(text => text.startsWith('HUB_SMOKE retire:')), 'between release and retire');
  assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'lease', 'release', 'registry retire', 'lease', 'status']);
  assert.deepEqual(w.log.find(args => args.includes('--id')), ['lease', NAME, '--no-connect', '--wait', '0', '--for', '2m', '--why', 'hosts:smoke v1.2.53 stream', '--holder', 'hosts:smoke', '--id', LEASE, '--json']);
  assert.deepEqual(w.log.filter(args => args[0] === 'release').at(-1), ['release', LEASE]);
  const stream = w.fetchLog.find(call => call.path === '/stream');
  assert.equal(stream.headers.accept, 'text/event-stream');
  assert.equal(w.fetchLog.filter(call => call.path === '/stream').length, 1, 'one connection without --restart');
  assert.equal(w.srv.restarts, 0, 'the service is not restarted unasked');
  assert.ok(w.srv.closed, 'the stream is closed at the end');
  assert.ok(w.retired && w.srv.held === null);
});

test('stream: false is the 7.9 world: no /stream fetch, no extra lease or release', async () => {
  const w = streamWorld();
  await w.run({ fetchImpl: w.fetch });
  assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'registry retire', 'lease', 'status']);
  assert.ok(w.fetchLog.every(call => call.path === '/health'));
  assert.ok(!w.lines.some(text => /^HUB_SMOKE (stream|restart)/.test(text)));
});

test('stream, an event frame ahead of the status frame is skipped', async () => {
  const w = streamWorld();
  const inner = w.cli;
  w.cli = async args => {
    if (args.includes('--id') && args[0] === 'lease') { w.srv.ctrl.enqueue(encoder.encode(frameText(`${BOOT_A}-9`, 'event', { type: 'event', event_id: 'x' }))); }
    return inner(args);
  };
  assert.match(await w.runStream(), /^HUB_SMOKE_OK /);
  assert.deepEqual(streamLines(w), ['HUB_SMOKE stream: status frame 0 ms after the lease, keepalive after 15000 ms idle']);
});

test('stream, no status frame within 2 s (only event frames): HUB_SMOKE_FAILED stream, the Lease released, the phone retired', async () => {
  const w = streamWorld({ noStatus: true });
  await assert.rejects(w.runStream(), error => error.step === 'stream' && error.message === `HUB_SMOKE_FAILED stream: no status frame showed ${LEASE} within 2 s`);
  assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LEASE}`), 'the Lease is released and logged');
  assert.equal(w.srv.held, null);
  assert.ok(w.retired && w.srv.closed);
});

test('stream, a status frame later than 2 s after the CLI answered is too late, by the fake clock', async () => {
  const w = streamWorld({ statusAfterMs: STATUS_WITHIN_MS + 500 });
  const before = w.clock;
  await assert.rejects(w.runStream(), error => error.message === `HUB_SMOKE_FAILED stream: no status frame showed ${LEASE} within 2 s`);
  assert.ok(w.clock - before <= STATUS_WITHIN_MS + 1000, 'the wait stops at the deadline');
  assert.ok(w.retired && w.srv.held === null);
});

test('stream, a status frame that does not show the Lease (still free) is not the frame: fails, the Lease released, the phone retired', async () => {
  const w = streamWorld({ staleStatus: 'lease' });
  await assert.rejects(w.runStream(), error => error.step === 'stream' && error.message === `HUB_SMOKE_FAILED stream: no status frame showed ${LEASE} within 2 s`);
  assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LEASE}`));
  assert.ok(w.retired && w.srv.held === null);
});

test('stream, a status frame after the release that still shows the Lease is not the frame: fails naming it, the phone retired', async () => {
  const w = streamWorld({ staleStatus: 'release' });
  await assert.rejects(w.runStream(), error => error.step === 'stream' && error.message === `HUB_SMOKE_FAILED stream: no status frame showed ${NAME} without ${LEASE} within 2 s`);
  assert.ok(w.retired && w.srv.held === null);
});

test('stream, a bad opening is named, no Lease is taken, and the phone is retired', async () => {
  for (const [opening, pattern] of [
    ['status503', /^HUB_SMOKE_FAILED stream: \/stream answered 503, not 200/],
    ['type', /content-type application\/json, not text\/event-stream/],
    ['noRetry', /did not open with retry: 3000 \(it sent a ready frame /],
    ['notReady', /opened with a status frame .*, not a ready frame/],
    ['badId', /the ready frame has the id nope, not <boot>-<n>/],
    ['noHosts', /the ready frame carries no status\.hosts document/],
  ]) {
    const w = streamWorld({ opening });
    await assert.rejects(w.runStream(), error => error.step === 'stream' && pattern.test(error.message), opening);
    assert.ok(!w.log.some(args => args.includes('--id')), `${opening}: no Lease was taken`);
    assert.ok(!w.lines.some(text => text.startsWith('HUB_SMOKE cleanup: released')), `${opening}: nothing to release`);
    assert.ok(w.retired, `${opening}: retired`);
  }
});

test('stream, /stream that never answers, or answers nothing, fails within 5 s and a refused connect is named', async () => {
  const w = streamWorld();
  await assert.rejects(w.runStream({ fetchImpl: async url => { if (new URL(url).pathname === '/health') return health()(); throw new Error('connect ECONNREFUSED'); } }), /stream: \/stream did not answer \(connect ECONNREFUSED\)/);
  const v = streamWorld();
  await assert.rejects(v.runStream({ fetchImpl: async url => (new URL(url).pathname === '/health' ? health()() : new Promise(() => {})) }), /stream: \/stream did not answer within 5 s/);
  const x = streamWorld({ silent: true });
  const inner = x.fetch;
  x.fetch = async (url, init) => { const response = await inner(url, init); return new URL(url).pathname === '/stream' ? new Response(new ReadableStream({ start() {} }), { status: 200, headers: response.headers }) : response; };
  await assert.rejects(x.runStream({ fetchImpl: x.fetch }), /stream: \/stream did not open with retry: 3000 \(it sent nothing\)/);
});

test('stream, the Lease is refused by the CLI: fails with what it said, the (unknown) id is released anyway', async () => {
  const w = streamWorld({ leaseRefused: true });
  await assert.rejects(w.runStream(), error => error.step === 'stream' && /^HUB_SMOKE_FAILED stream: the Lease smoke-x-s on smoke-x was refused \(exit 76: HUB_LOCK_TIMEOUT busy\)/.test(error.message));
  assert.ok(w.retired);
});

test('stream, never idle: a frame every 10 s with keepalive 15 s fails after 3 windows, the Lease already released', async () => {
  const w = streamWorld({ neverIdle: true });
  const start = w.clock;
  await assert.rejects(w.runStream(), error => error.step === 'stream' && /^HUB_SMOKE_FAILED stream: the stream was never idle: a frame arrived in each of 3 windows of 20 s/.test(error.message));
  assert.ok(w.clock - start >= 30_000 && w.clock - start < 40_000, `three windows, not more (${w.clock - start} ms)`);
  assert.ok(!w.lines.some(text => text.startsWith('HUB_SMOKE cleanup: released smoke-x-s')), 'already released: nothing to undo');
  assert.ok(w.retired);
});

test('stream, no keepalive and no frame within keepalive + 5 s fails, naming the window', async () => {
  const w = streamWorld({ silent: true });
  const start = w.clock;
  await assert.rejects(w.runStream(), error => error.step === 'stream' && error.message === 'HUB_SMOKE_FAILED stream: no keepalive arrived within 20 s of the last item');
  assert.equal(w.clock - start, 20_000, 'the window is exactly 20 s of the fake clock');
  assert.ok(w.retired);
});

test('stream, a stream that ends under the check fails and releases the Lease', async () => {
  const w = streamWorld({ streamEnds: true });
  await assert.rejects(w.runStream(), error => error.step === 'stream' && /^HUB_SMOKE_FAILED stream: the stream ended while waiting for a status frame that shows smoke-x-s/.test(error.message));
  assert.ok(w.retired && w.srv.held === null);
});

test('restart, happy: the unit restarts, the old stream ends, /health answers again, the Lease is held, the reconnect (Last-Event-ID = last id) gets reset of a new boot', async () => {
  const w = streamWorld();
  const line = await w.runStream({ restart: true });
  assert.match(line, /^HUB_SMOKE_OK /);
  assert.deepEqual(streamLines(w), [
    'HUB_SMOKE stream: status frame 0 ms after the lease, keepalive after 15000 ms idle',
    `HUB_SMOKE restart: ${LEASE} held across the restart; the reconnect got reset (boot ${BOOT_A} -> ${BOOT_B})`,
  ]);
  assert.equal(w.srv.restarts, 1);
  assert.deepEqual(w.srv.requests, [undefined, `${BOOT_A}-1`], 'the second connection resumes from the last frame id seen');
  assert.equal(w.fetchLog.filter(call => call.path === '/health').length, 1 + 2, 'one health at the start, then one refused try and one answer');
  const order = verbs(w);
  assert.deepEqual(order, ['registry list', 'registry add', 'lease', 'status', 'release', 'lease', 'status', 'release', 'registry retire', 'lease', 'status']);
  assert.equal(w.srv.held, null);
  assert.ok(w.retired && w.srv.closed);
});

test('restart, the health retry is one try every 500 ms within 30 s, then it fails and releases the Lease', async () => {
  const w = streamWorld({ healthAfterTries: 1000 });
  const statusReads = () => w.log.filter(args => args[0] === 'status').length;
  const before = w.clock;
  await assert.rejects(w.runStream({ restart: true }), error => error.step === 'restart' && /^HUB_SMOKE_FAILED restart: \/health did not answer as mobile-deploy-hub-api v1\.2\.53, contract 1 within 30 s of the restart \(last: ECONNREFUSED\)/.test(error.message));
  assert.ok(w.clock - before >= RESTART_WITHIN_MS && w.clock - before < RESTART_WITHIN_MS + 2 * TRY_EVERY_MS + 20_000);
  const healthTries = w.fetchLog.filter(call => call.path === '/health').length - 1;
  assert.ok(healthTries > 10 && healthTries <= Math.ceil(RESTART_WITHIN_MS / 500) + 2, `${healthTries} tries`);
  assert.equal(statusReads(), 1, 'only the smoke\'s own listed() read, none after the deadline');
  assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LEASE}`) && w.retired);
});

test('restart, /health that answers another hub_version or contract is not an answer', async () => {
  for (const wrong of [{ hub_version: 'v1.2.52' }, { contract: 2 }, { service: 'x' }, { ok: false }]) {
    const w = streamWorld({ healthAfterTries: 0 });
    const inner = w.fetch;
    let calls = 0;
    w.fetch = async (url, init) => { if (new URL(url).pathname === '/health' && w.srv.restarted) { calls += 1; if (calls <= 2) return health(wrong)(); } return inner(url, init); };
    const line = await w.runStream({ restart: true, fetchImpl: w.fetch });
    assert.match(line, /^HUB_SMOKE_OK /, JSON.stringify(wrong));
    assert.equal(calls, 3);
  }
});

test('restart, the Lease did not survive: HUB_SMOKE_FAILED restart naming what status shows; release attempted, phone retired', async () => {
  const w = streamWorld({ leaseLostOnRestart: true });
  await assert.rejects(w.runStream({ restart: true }), error => error.step === 'restart' && /^HUB_SMOKE_FAILED restart: smoke-x-s did not survive the restart: status shows smoke-x held free/.test(error.message));
  assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LEASE}`) && w.retired);
});

test('restart, the reconnect opens ready, or reset with the same boot: both fail naming it', async () => {
  const ready = streamWorld({ reconnect: 'ready' });
  await assert.rejects(ready.runStream({ restart: true }), error => error.step === 'restart' && new RegExp(`^HUB_SMOKE_FAILED restart: the reconnect opened with a ready frame ${BOOT_B}-0, not a reset frame`).test(error.message));
  assert.ok(ready.retired && ready.srv.held === null);
  const same = streamWorld();
  const inner = same.restartUnit;
  same.restartUnit = async () => { const answer = await inner(); same.srv.boot = BOOT_A; return answer; };
  await assert.rejects(same.runStream({ restart: true, restartUnit: same.restartUnit }), error => error.step === 'restart' && new RegExp(`the reconnect got reset, but its boot is still ${BOOT_A}`).test(error.message));
  assert.ok(same.retired && same.srv.held === null);
});

test('restart, the old stream never ends: fails after 30 s; a systemctl failure fails at once; neither skips the cleanup', async () => {
  const stuck = streamWorld({ restartEndsStream: false, silent: true });
  const before = stuck.clock;
  await assert.rejects(stuck.runStream({ restart: true }), error => error.step === 'restart' && /^HUB_SMOKE_FAILED restart: the old stream did not end within 30 s of the restart/.test(error.message));
  assert.ok(stuck.clock - before >= RESTART_WITHIN_MS);
  assert.ok(stuck.retired && stuck.srv.held === null);
  const broken = streamWorld({ restartCode: 5 });
  await assert.rejects(broken.runStream({ restart: true }), error => error.step === 'restart' && /restarting mobile-deploy-hub-api\.service failed \(exit 5: Failed to restart\)/.test(error.message));
  assert.ok(broken.retired && broken.srv.held === null);
});

test('stream, arguments: restart needs stream, both are booleans; the default seam is never reached by the tests', async () => {
  await assert.rejects(hubSmoke({ ref: 'v1', cli: async () => out(0), restart: true }), TypeError);
  await assert.rejects(hubSmoke({ ref: 'v1', cli: async () => out(0), stream: 'yes' }), TypeError);
  await assert.rejects(hubSmoke({ ref: 'v1', cli: async () => out(0), stream: true, restart: 1 }), TypeError);
  await assert.rejects(streamCheck({ ref: 'v1', cli: async () => out(0) }), TypeError);
  await assert.rejects(streamCheck({ tag: 'x', cli: async () => out(0) }), TypeError);
  await assert.rejects(streamCheck({ tag: 'x', ref: 'v1' }), TypeError);
  await assert.rejects(streamCheck({ tag: 'x', ref: 'v1', cli: async () => out(0), policy: { api: { hub_api_port: 1 } } }), /stream: policy\.api\.stream_keepalive_s/);
});

test('the CLI arguments: the stream phase is on by default, --no-stream skips it, --restart turns the restart on, both together are a usage failure', () => {
  assert.deepEqual(parseSmokeArgs(['--no-stream']), { hubDevice: 'hub-device', ref: undefined, holds: true, stream: false, restart: false, lanes: false, history: false, signals: true, capacity: true, probe: true });
  assert.deepEqual(parseSmokeArgs(['--restart']), { hubDevice: 'hub-device', ref: undefined, holds: true, stream: true, restart: true, lanes: false, history: false, signals: true, capacity: true, probe: true });
  assert.deepEqual(parseSmokeArgs(['--no-holds', '--restart', '--ref', 'v1.2.57']), { hubDevice: 'hub-device', ref: 'v1.2.57', holds: false, stream: true, restart: true, lanes: false, history: false, signals: true, capacity: true, probe: true });
  assert.throws(() => parseSmokeArgs(['--restart', '--no-stream']), /--restart and --no-stream exclude each other/);
  assert.throws(() => parseSmokeArgs(['--no-stream', '--restart']), /exclude each other/);
  assert.throws(() => parseSmokeArgs(['--stream']), /unknown: --stream/);
});

test('runEntry forwards stream and restart to hubSmoke; --restart with --no-stream never reaches it', async () => {
  const calls = [];
  const seams = { smoke: async options => { calls.push(options); }, makeCli: command => `cli:${command}`, defaultRef: () => 'v-default' };
  assert.equal(await runEntry(['--no-stream'], seams), 0);
  assert.equal(await runEntry(['--restart'], seams), 0);
  assert.deepEqual(calls.map(({ stream, restart }) => ({ stream, restart })), [{ stream: false, restart: false }, { stream: true, restart: true }]);
  assert.equal(await runEntry(['--restart', '--no-stream'], seams), 1);
  assert.equal(calls.length, 2, 'a usage failure never reaches hubSmoke');
});

test('the CLI entry: --restart with --no-stream fails with exit 1 and never calls hub-device', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-smoke-stream-entry-'));
  try {
    const stub = join(dir, 'stub.mjs');
    const called = join(dir, 'called');
    writeFileSync(stub, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(called)}, 'yes');\n`);
    const entry = fileURLToPath(new URL('./smoke.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [entry, '--restart', '--no-stream', '--hub-device', `${process.execPath} ${stub}`], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^HUB_SMOKE_FAILED --restart and --no-stream exclude each other/);
    assert.equal(result.stdout, '');
    assert.throws(() => readFileSync(called), { code: 'ENOENT' }, 'hub-device was never called');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sseReader reads what the real createStream writes: retry 3000, ready, a status frame, then the keepalive comment, in that order', async () => {
  const intervals = [];
  const timers = { setInterval: callback => { intervals.push(callback); return { unref() {} }; }, clearInterval: () => {} };
  const stream = createStream({ boot: 'abcdef012345', timers, keepaliveMs: 15_000 });
  const written = [];
  const sink = { write: text => { written.push(text); return true; }, on() {}, destroy() {}, writableLength: 0 };
  const opening = { hosts: { linux: { phones: [] } } };
  stream.attach(sink, { kind: 'ready', after: stream.cursor(), status: opening });
  stream.status({ hosts: { linux: { phones: [{ device: NAME, lease_id: null }] } } });
  intervals.at(-1)();
  const body = new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(written.join(''))); controller.close(); } });
  const reader = sseReader(body, { race: work => work, now: () => 0 });
  const items = [];
  for (let index = 0; index < 4; index += 1) items.push(await reader.next(1000));
  assert.deepEqual(items.map(item => item.kind), ['retry', 'frame', 'frame', 'comment']);
  assert.equal(items[0].ms, 3000);
  assert.deepEqual([items[1].type, ID_PATTERN.test(items[1].id), items[1].data.status], ['ready', true, opening]);
  assert.deepEqual([items[2].type, ID_PATTERN.test(items[2].id), items[2].data.status.hosts.linux.phones[0].device], ['status', true, NAME]);
  assert.equal(items[3].text, 'keepalive');
  assert.equal((await reader.next(1000)).kind, 'end');
});

// ---------------------------------------------------------------------------------------------------- Story 9.8: the lanes phase

const LANE_ID = `${NAME}-l-ios-lane`;
const MAC_LANES = host => (host === 'mac' ? [{ device: 'ios-lane', lock: 'mac-ios', words: ['ipad', 'mac'] }] : []);
const jobRow = { lock: 'mac-ios', device: 'ios-lane', kind: 'job', stale: false, lease_id: null, holder: null, repo: 'o/r', run: '1', started_at: '2026-11-26T15:00:00.000Z' };

// A fake pair: `hub-device status --json` on big-chungus (its own phones and `locks`, plus `remote_hosts.mac.view`, the Mac's own), a forwarded
// `lease ios-lane` and `release <id> --resource ios-lane`. The Mac's clock runs `skewMs` ahead of the fake clock; the lane shows after
// `showAfterMs` and frees `freeAfterMs` after the release, each seen at the next 500 ms read.
function laneWorld(knobs = {}) {
  const {
    remote = null, busy = null, waiter = null, leaseAnswer = null, showAfterMs = 0, freeAfterMs = 0, neverShown = false, localWrite = false,
    neverFreed = false, releaseAnswer = null, skewMs = 120, startedAt = undefined, otherId = null, lanes = [{ device: 'ios-lane', lock: 'mac-ios' }],
    shownAs = null, takenAfter = null,
  } = knobs;
  // One state per lane; `srv` is the first lane's (and carries the status reads).
  const by = Object.fromEntries(lanes.map(lane => [lane.device, { held: null, answeredAt: null, releasedAt: null, seen: null }]));
  const srv = Object.assign(by[lanes[0].device], { reads: [], by });
  const view = () => {
    const locks = busy ? [busy] : [];
    for (const lane of lanes) {
      const st = by[lane.device];
      const shownNow = st.held !== null && !neverShown && w.clock >= st.answeredAt + showAfterMs;
      const lingering = st.held === null && st.releasedAt !== null && (neverFreed || w.clock < st.releasedAt + freeAfterMs);
      if (shownNow || lingering) {
        locks.push({ lock: lane.lock, device: lane.device, kind: 'lease', stale: false, lease_id: st.seen, holder: HOLDER_NAME, why: 'x', started_at: startedAt === undefined ? new Date(st.answeredAt + skewMs).toISOString() : startedAt, ...(shownNow ? shownAs ?? {} : {}) });
      } else if (st.held === null && st.releasedAt !== null && takenAfter) locks.push({ ...takenAfter, lock: lane.lock });
    }
    return { phones: [], locks, waiters: waiter ? [waiter] : [], reservations: [] };
  };
  const w = world({
    status: wd => {
      if (srv.answeredAt !== null) srv.reads.push(wd.clock);
      return out(0, JSON.stringify({
        phones: [{ device: 's24' }, ...(wd.registered && !wd.retired ? [{ device: NAME }] : [])],
        locks: localWrite ? Object.values(by).filter(st => st.held !== null).map(st => ({ lock: 'mac-ios', kind: 'lease', lease_id: st.held })) : [],
        waiters: [],
        remote_hosts: remote ?? { mac: { state: 'available', reason: null, view: view(), stale: null } },
      }));
    },
  });
  w.srv = srv;
  const base = w.cli;
  w.cli = async args => {
    if (args[0] === 'lease' && args.includes('--id')) {
      w.log.push(args);
      const refused = leaseAnswer?.(args[1]);
      if (refused) return refused;
      const st = by[args[1]];
      st.held = args[args.indexOf('--id') + 1];
      st.seen = st.held;
      st.answeredAt = w.clock;
      return out(0, JSON.stringify({ lease_id: otherId ?? st.held, device: args[1], holder: 'hosts:smoke', why: 'x', expires_at: 'x', env: {} }));
    }
    if (args[0] === 'release' && args.includes('--resource')) {
      w.log.push(args);
      if (releaseAnswer) return releaseAnswer();
      const st = by[args[args.indexOf('--resource') + 1]];
      st.held = null;
      st.releasedAt = w.clock;
      return out(0, `HUB_DEVICE_RELEASED ${args[args.indexOf('--resource') + 1]} ${args[1]}\n`);
    }
    return base(args);
  };
  w.runLanes = (extra = {}) => w.run({ lanes: true, lanesOf: MAC_LANES, ...extra });
  w.check = (extra = {}) => laneCheck({ tag: NAME, ref: 'v1.2.53', cli: w.cli, lanesOf: MAC_LANES, now: w.now, sleep: w.sleep, log: line => w.lines.push(line), ...extra });
  return w;
}
const HOLDER_NAME = 'hosts:smoke';
const laneCalls = w => w.log.filter(args => args.includes('--id') || args.includes('--resource'));
const laneLines = w => w.lines.filter(line => /^HUB_SMOKE lanes:/.test(line));

test('lanes, happy: the forwarded Lease shows in the Mac view with the Mac clock, nothing local, the release frees it; the line, then retire and the unchanged OK line', async () => {
  const w = laneWorld({ showAfterMs: 800, freeAfterMs: 400 });
  const line = await w.runLanes();
  assert.equal(line, 'HUB_SMOKE_OK v1.2.53 res-smoke-x leasable after 0 ms');
  assert.deepEqual(laneLines(w), [`HUB_SMOKE lanes: ios-lane on mac held as ${LANE_ID} (mac clock started_at ${new Date(w.srv.answeredAt + 120).toISOString()}, 120 ms from this host), shown in 1000 ms, free again in 500 ms`]);
  assert.deepEqual(laneCalls(w), [
    ['lease', 'ios-lane', '--no-connect', '--wait', '0', '--for', '2m', '--id', LANE_ID, '--why', 'hosts:smoke v1.2.53 lanes', '--holder', 'hosts:smoke', '--json'],
    ['release', LANE_ID, '--resource', 'ios-lane'],
  ]);
  assert.deepEqual(verbs(w).filter(verb => verb !== 'status'), ['registry list', 'registry add', 'lease', 'release', 'lease', 'release', 'registry retire', 'lease']);
  const at = text => w.lines.findIndex(entry => entry.startsWith(text));
  assert.ok(at('HUB_SMOKE lanes:') > at('HUB_SMOKE release:') && at('HUB_SMOKE lanes:') < at('HUB_SMOKE retire:'), 'between release and retire');
  assert.equal(w.lines.at(-1), line);
  assert.ok(w.retired && w.srv.held === null);
});

test('lanes: false is the 8.7 world: the exact existing call list, no lane lease and no extra status', async () => {
  const w = laneWorld();
  await w.run({ lanesOf: MAC_LANES });
  assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'registry retire', 'lease', 'status']);
  assert.deepEqual(laneCalls(w), []);
  assert.deepEqual(laneLines(w), []);
});

test('lanes, no other host in status: fails, nothing is taken, the phone is retired', async () => {
  const w = laneWorld({ remote: {} });
  await assert.rejects(w.runLanes(), error => error.step === 'lanes' && /^HUB_SMOKE_FAILED lanes: no other host in status \(run it on big-chungus\)$/.test(error.message));
  assert.deepEqual(laneCalls(w), []);
  assert.ok(w.retired);
  const bare = laneWorld();
  bare.cli = async args => (args[0] === 'status' ? out(0, JSON.stringify({ phones: [] })) : out(0));
  await assert.rejects(bare.check(), /HUB_SMOKE_FAILED lanes: no other host in status/);
});

test('lanes, a spoke with no lane: fails naming the hosts, nothing is taken', async () => {
  const w = laneWorld();
  await assert.rejects(w.runLanes({ lanesOf: () => [] }), error => /^HUB_SMOKE_FAILED lanes: no lane on mac$/.test(error.message));
  assert.deepEqual(laneCalls(w), []);
  assert.ok(w.retired);
});

test('lanes, the Mac is unavailable: fails naming the state and reason, nothing is taken, the phone is retired', async () => {
  const w = laneWorld({ remote: { mac: { state: 'unavailable', reason: 'not-served', view: null, stale: null } } });
  await assert.rejects(w.runLanes(), error => /^HUB_SMOKE_FAILED lanes: mac is unavailable \(not-served\): nothing was taken on ios-lane$/.test(error.message));
  assert.deepEqual(laneCalls(w), []);
  assert.ok(w.retired);
});

test('lanes, the lane is busy (a deploy lock) or has a waiter: fails naming it, nothing is taken, the phone is retired', async () => {
  const busy = laneWorld({ busy: jobRow });
  await assert.rejects(busy.runLanes(), error => /^HUB_SMOKE_FAILED lanes: ios-lane \(mac-ios\) on mac is held \(job by o\/r\): nothing was taken$/.test(error.message));
  assert.deepEqual(laneCalls(busy), []);
  assert.ok(busy.retired);
  const queued = laneWorld({ waiter: { lock: 'mac-ios', device: 'ios-lane', holder: 'deploy-x', lease_id: 'l-9', position: 1 } });
  await assert.rejects(queued.runLanes(), error => /^HUB_SMOKE_FAILED lanes: ios-lane \(mac-ios\) on mac has a waiter \(deploy-x\): nothing was taken$/.test(error.message));
  assert.deepEqual(laneCalls(queued), []);
  assert.ok(queued.retired);
});

test('lanes, the take is refused (the Mac is away): fails with what the CLI said, the id is released anyway and logged, the phone is retired', async () => {
  const w = laneWorld({ leaseAnswer: () => out(75, '', 'HUB_DEVICE_AWAY mac host-unreachable: ssh timed out') });
  await assert.rejects(w.runLanes(), error => /^HUB_SMOKE_FAILED lanes: the Lease smoke-x-l-ios-lane on ios-lane \(mac\) was refused \(exit 75: HUB_DEVICE_AWAY mac host-unreachable/.test(error.message));
  assert.deepEqual(laneCalls(w).map(args => args[0]), ['lease', 'release']);
  assert.deepEqual(laneCalls(w)[1], ['release', LANE_ID, '--resource', 'ios-lane']);
  assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LANE_ID}`));
  assert.ok(w.retired);
});

test('lanes, the CLI answers another lease id: refused, and released', async () => {
  const w = laneWorld({ otherId: 'l-other' });
  await assert.rejects(w.runLanes(), /HUB_SMOKE_FAILED lanes: the Lease smoke-x-l-ios-lane on ios-lane \(mac\) was refused/);
  assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LANE_ID}`));
});

test('lanes, never shown in the Mac view: fails at 10 s by the fake clock, no read after the deadline, released and logged, the phone is retired', async () => {
  const w = laneWorld({ neverShown: true });
  await assert.rejects(w.runLanes(), error => /^HUB_SMOKE_FAILED lanes: ios-lane held as smoke-x-l-ios-lane was not shown in mac's view within 10 s/.test(error.message));
  const from = w.srv.answeredAt;
  assert.ok(w.srv.reads.length > 1 && w.srv.reads.length <= LANE_SHOWS_WITHIN_MS / 500 + 3, 'bounded');
  assert.ok(w.srv.reads.every(at => at < from + LANE_SHOWS_WITHIN_MS), 'no read at or after the deadline');
  assert.ok(w.clock >= from + LANE_SHOWS_WITHIN_MS);
  assert.deepEqual(laneCalls(w).at(-1), ['release', LANE_ID, '--resource', 'ios-lane']);
  assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LANE_ID}`));
  assert.ok(w.retired);
});

test('lanes, shown later than 10 s after the answer is too late; a row without an ISO started_at is not the row', async () => {
  const late = laneWorld({ showAfterMs: 10_000 });
  await assert.rejects(late.runLanes(), /was not shown in mac's view within 10 s/);
  const bad = laneWorld({ startedAt: 'yesterday' });
  await assert.rejects(bad.runLanes(), /was not shown in mac's view within 10 s/);
  const none = laneWorld({ startedAt: null });
  await assert.rejects(none.runLanes(), /was not shown in mac's view within 10 s/);
});

test('lanes, big-chungus wrote the lane lock: fails, released', async () => {
  const w = laneWorld({ localWrite: true });
  await assert.rejects(w.runLanes(), error => /^HUB_SMOKE_FAILED lanes: big-chungus wrote the lane's lock/.test(error.message));
  assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LANE_ID}`));
  assert.ok(w.retired);
});

test('lanes, a release that does not answer HUB_DEVICE_RELEASED fails, and the cleanup releases again (logged, a failure too)', async () => {
  const w = laneWorld({ releaseAnswer: () => out(0, 'HUB_DEVICE_NOT_HELD ios-lane x\n') });
  await assert.rejects(w.runLanes(), /HUB_SMOKE_FAILED lanes: the release of smoke-x-l-ios-lane on ios-lane did not answer HUB_DEVICE_RELEASED/);
  assert.equal(laneCalls(w).filter(args => args[0] === 'release').length, 2);
  assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LANE_ID}`));
  const stuck = laneWorld({ releaseAnswer: () => out(1, '', 'HUB_DEVICE_AWAY mac host-unreachable') });
  await assert.rejects(stuck.runLanes(), /did not answer HUB_DEVICE_RELEASED \(exit 1: HUB_DEVICE_AWAY mac host-unreachable\)/);
  assert.ok(stuck.lines.some(line => line.startsWith(`HUB_SMOKE cleanup: release of ${LANE_ID} failed (exit 1: HUB_DEVICE_AWAY`)));
});

test('lanes, never freed: the row stays for 10 s after the release: fails, no read after the deadline, the id is not released twice', async () => {
  const w = laneWorld({ neverFreed: true });
  await assert.rejects(w.runLanes(), error => /^HUB_SMOKE_FAILED lanes: ios-lane \(mac-ios\) on mac is still held in mac's view 10 s after the release of smoke-x-l-ios-lane$/.test(error.message));
  assert.equal(laneCalls(w).filter(args => args[0] === 'release').length, 1);
  assert.ok(w.srv.reads.at(-1) < w.srv.releasedAt + LANE_SHOWS_WITHIN_MS, 'no read at or after the deadline');
  assert.ok(w.clock >= w.srv.releasedAt + LANE_SHOWS_WITHIN_MS);
  assert.ok(w.retired);
});

test('lanes, a clock that never advances still ends (bounded reads), and a view that goes away never counts as shown or free', async () => {
  const w = laneWorld({ neverShown: true });
  await assert.rejects(w.runLanes({ sleep: async () => {} }), /was not shown in mac's view/);
  assert.ok(w.srv.reads.length <= LANE_SHOWS_WITHIN_MS / 500 + 3);
  const gone = laneWorld();
  gone.cli = (inner => async args => {
    const result = await inner(args);
    if (args[0] !== 'status' || gone.srv.answeredAt === null) return result;
    const body = JSON.parse(result.stdout);
    body.remote_hosts.mac = { state: 'unavailable', reason: 'api-down', view: null, stale: null };
    return out(0, JSON.stringify(body));
  })(gone.cli);
  await assert.rejects(gone.runLanes(), /was not shown in mac's view within 10 s/);
});

test('lanes, a status that gives no document is a failure of lanes', async () => {
  const broken = laneWorld();
  broken.cli = async () => out(1, '', 'HUB_API_DOWN nope');
  await assert.rejects(broken.check(), /HUB_SMOKE_FAILED lanes: status --json gave no document \(exit 1: HUB_API_DOWN nope\)/);
});

test('lanes, the default lanesOf is the seed: the Mac owns the ios-lane (mac-ios)', async () => {
  const w = laneWorld({ remote: { mac: { state: 'unavailable', reason: 'not-served', view: null, stale: null } } });
  await assert.rejects(w.check({ lanesOf: undefined }), /HUB_SMOKE_FAILED lanes: mac is unavailable \(not-served\): nothing was taken on ios-lane$/);
});

test('lanes, arguments are checked: laneCheck wants a tag, a ref, a cli and a lanesOf function; hubSmoke wants a boolean', async () => {
  await assert.rejects(laneCheck({ ref: 'v1', cli: async () => out(0) }), TypeError);
  await assert.rejects(laneCheck({ tag: 'x', cli: async () => out(0) }), TypeError);
  await assert.rejects(laneCheck({ tag: 'x', ref: 'v1' }), TypeError);
  await assert.rejects(laneCheck({ tag: 'x', ref: 'v1', cli: async () => out(0), lanesOf: 'mac' }), TypeError);
  await assert.rejects(hubSmoke({ ref: 'v1', cli: async () => out(0), lanes: 'yes' }), TypeError);
  await assert.rejects(hubSmoke({ ref: 'v1', cli: async () => out(0), lanes: 1 }), TypeError);
});

test('the CLI arguments: --lanes turns the lanes phase on, the default is off, and it combines with the other flags', () => {
  assert.equal(parseSmokeArgs([]).lanes, false);
  assert.equal(parseSmokeArgs(['--lanes']).lanes, true);
  assert.deepEqual(parseSmokeArgs(['--lanes', '--restart', '--no-holds', '--ref', 'v1.2.58']), { hubDevice: 'hub-device', ref: 'v1.2.58', holds: false, stream: true, restart: true, lanes: true, history: false, signals: true, capacity: true, probe: true });
  assert.throws(() => parseSmokeArgs(['--lane']), /\[--lanes \[--history\]\] \[--no-signals\] \[--no-capacity\] \[--no-probe\] \(unknown: --lane\)/);
});

test('runEntry forwards lanes to hubSmoke (false by default)', async () => {
  const calls = [];
  const seams = { smoke: async options => { calls.push(options); }, makeCli: command => `cli:${command}`, defaultRef: () => 'v-default' };
  assert.equal(await runEntry([], seams), 0);
  assert.equal(await runEntry(['--lanes'], seams), 0);
  assert.deepEqual(calls.map(({ lanes }) => lanes), [false, true]);
});

const TWO_LANES = [{ device: 'ios-lane', lock: 'mac-ios' }, { device: 'x-lane', lock: 'mac-x' }];
const TWO_ON_MAC = host => (host === 'mac' ? TWO_LANES.map(lane => ({ ...lane, words: [] })) : []);
const X_ID = `${NAME}-l-x-lane`;

test('lanes, a freed lane that a deploy takes right after the release still passes: only a row with this run\'s id counts as held', async () => {
  const w = laneWorld({ takenAfter: { ...jobRow, device: 'ios-lane' } });
  assert.equal(await w.runLanes(), 'HUB_SMOKE_OK v1.2.53 res-smoke-x leasable after 0 ms');
  assert.equal(laneLines(w).length, 1);
  const other = laneWorld({ takenAfter: { lock: 'mac-ios', device: 'ios-lane', kind: 'lease', lease_id: 'l-someone-else', holder: 'deploy-x', started_at: '2026-11-26T15:00:00.000Z' } });
  await other.runLanes();
  assert.equal(laneLines(other).length, 1);
});

test('lanes, two lanes: both are taken and released in order, two lines, ids per lane', async () => {
  const w = laneWorld({ lanes: TWO_LANES });
  const { lanes } = await w.check({ lanesOf: TWO_ON_MAC });
  assert.deepEqual(lanes.map(({ host, device, id }) => [host, device, id]), [['mac', 'ios-lane', LANE_ID], ['mac', 'x-lane', X_ID]]);
  assert.deepEqual(laneCalls(w).map(args => [args[0], args[0] === 'lease' ? args[args.indexOf('--id') + 1] : args[1], args[1] === 'x-lane' || args.at(-1) === 'x-lane' ? 'x-lane' : 'ios-lane']), [
    ['lease', LANE_ID, 'ios-lane'], ['release', LANE_ID, 'ios-lane'], ['lease', X_ID, 'x-lane'], ['release', X_ID, 'x-lane'],
  ]);
  assert.equal(laneLines(w).length, 2);
  assert.match(laneLines(w)[0], new RegExp(`^HUB_SMOKE lanes: ios-lane on mac held as ${LANE_ID} `));
  assert.match(laneLines(w)[1], new RegExp(`^HUB_SMOKE lanes: x-lane on mac held as ${X_ID} `));
  assert.ok(Object.values(w.srv.by).every(st => st.held === null));
});

test('lanes, lane 2 fails after lane 1 passed: only lane 2\'s id is released by the cleanup, lane 1 is not touched again', async () => {
  const w = laneWorld({ lanes: TWO_LANES, leaseAnswer: device => (device === 'x-lane' ? out(75, '', 'HUB_DEVICE_AWAY mac host-unreachable') : null) });
  await assert.rejects(w.runLanes({ lanesOf: TWO_ON_MAC }), error => new RegExp(`^HUB_SMOKE_FAILED lanes: the Lease ${X_ID} on x-lane \\(mac\\) was refused`).test(error.message));
  assert.equal(laneLines(w).length, 1, 'lane 1 passed');
  const releases = laneCalls(w).filter(args => args[0] === 'release').map(args => args[1]);
  assert.deepEqual(releases, [LANE_ID, X_ID], 'lane 1 once (its own release), then lane 2 by the cleanup');
  assert.deepEqual(w.lines.filter(line => line.startsWith('HUB_SMOKE cleanup: ') && /ios-lane|x-lane/.test(line)), [`HUB_SMOKE cleanup: released ${X_ID}`]);
  assert.ok(w.retired);
});

test('lanes, a foreign row on the lane is not the Lease: another lease id, or a row that is not a lease, with a valid started_at, is never shown', async () => {
  const foreign = laneWorld({ shownAs: { lease_id: 'l-someone-else' } });
  await assert.rejects(foreign.runLanes(), /was not shown in mac's view within 10 s/);
  const job = laneWorld({ shownAs: { kind: 'job' } });
  await assert.rejects(job.runLanes(), /was not shown in mac's view within 10 s/);
  for (const w of [foreign, job]) {
    assert.ok(w.lines.includes(`HUB_SMOKE cleanup: released ${LANE_ID}`));
    assert.ok(w.retired);
  }
});

// ---------------------------------------------------------------------------------------------------- Story 10.5: the history phase

const SYNCED = '2026-11-26T15:00:01.400Z';
const HIST_LANES = [{ host: 'mac', device: 'ios-lane', id: LANE_ID }];
const histEvent = (host, id, event, offset) => ({ id: `${host === 'mac' ? 'm1' : 'l1'}/2026-11/${offset}`, host, event: { event, lock: 'mac-ios', lease_id: id, claimant: { kind: 'agent', holder: 'hosts:smoke' } } });
const bothEvents = (id = LANE_ID, host = 'mac') => [histEvent(host, id, 'acquire', 88210), histEvent(host, id, 'release', 88807)];
const histAnswer = (events, extra = {}) => ({ format: 1, events, cursor: 'c0', more: false, partial: false, synced_through: { linux: SYNCED, mac: SYNCED }, unreachable_ranges: [], cross_host_order: 'display-only', checked_at: SYNCED, ...extra });

// A fake `/history`: `script(call)` answers `{status, body}` for the n-th read (1-based); every call is recorded with the fake clock.
function historyWorld(script) {
  const w = { clock: 1_700_000_000_000, calls: [], lines: [] };
  w.now = () => w.clock;
  w.sleep = async ms => { w.clock += ms; };
  w.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    w.calls.push({ at: w.clock, method: init.method, path: parsed.pathname, query: parsed.searchParams, url });
    const { status, body } = script(w.calls.length, w);
    return { status, text: async () => JSON.stringify(body) };
  };
  w.check = (extra = {}) => historyCheck({ ref: 'v1.2.60', api: apiCaller(w.fetch, policy), lanes: HIST_LANES, now: w.now, sleep: w.sleep, log: line => w.lines.push(line), ...extra });
  return w;
}
const histOk = body => ({ status: 200, body });

test('history, happy: one GET /history read of the smoke claimant, the line names both event ids, partial false and the host synced_through', async () => {
  const w = historyWorld(() => histOk(histAnswer(bothEvents())));
  const start = w.clock;
  const { history } = await w.check();
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].method, 'GET');
  assert.equal(w.calls[0].path, '/history');
  assert.deepEqual([...w.calls[0].query.entries()], [['claimant', 'hosts:smoke'], ['from', new Date(start - 600_000).toISOString()], ['limit', '1000']]);
  assert.deepEqual(history, [{ host: 'mac', device: 'ios-lane', id: LANE_ID, eventIds: ['m1/2026-11/88210', 'm1/2026-11/88807'], syncedThrough: SYNCED, shownMs: 0 }]);
  assert.deepEqual(w.lines, [`HUB_SMOKE history: ios-lane on mac: acquire and release of ${LANE_ID} read back from mac's log (m1/2026-11/88210, m1/2026-11/88807), partial false, mac synced_through ${SYNCED}, in 0 ms`]);
});

test('history, shows late: the first reads lack the release, a later one has it, shownMs is the time to the passing read', async () => {
  const w = historyWorld(n => histOk(histAnswer(n < 3 ? bothEvents().slice(0, 1) : bothEvents())));
  const { history } = await w.check();
  assert.equal(w.calls.length, 3);
  assert.equal(history[0].shownMs, 1000);
  assert.match(w.lines[0], /, in 1000 ms$/);
});

test('history, never shown: the release is missing for 10 s by the fake clock; fails naming it, no read after the deadline', async () => {
  const w = historyWorld(() => histOk(histAnswer(bothEvents().slice(0, 1))));
  const start = w.clock;
  await assert.rejects(w.check(), error => error.step === 'history' && error.message === `HUB_SMOKE_FAILED history: the release of ${LANE_ID} is not in mac's history within 10 s`);
  assert.ok(w.calls.length > 1 && w.calls.length <= HISTORY_SHOWS_WITHIN_MS / 500 + 3, 'bounded');
  assert.ok(w.calls.every(call => call.at < start + HISTORY_SHOWS_WITHIN_MS), 'no read at or after the deadline');
  assert.ok(w.clock >= start + HISTORY_SHOWS_WITHIN_MS);
  const none = historyWorld(() => histOk(histAnswer([])));
  await assert.rejects(none.check(), /^Error: HUB_SMOKE_FAILED history: the acquire of smoke-x-l-ios-lane is not in mac's history within 10 s$/);
  assert.deepEqual(w.lines, []);
});

test('history, a clock that never advances still ends (bounded reads)', async () => {
  const w = historyWorld(() => histOk(histAnswer([])));
  await assert.rejects(w.check({ sleep: async () => {} }), /within 10 s/);
  assert.ok(w.calls.length <= HISTORY_SHOWS_WITHIN_MS / 500 + 2);
});

test('history, partial: the events are there but the answer is partial: true; fails after 10 s naming it, the ranges and synced_through', async () => {
  const ranges = [{ host: 'mac', from: '2026-11-26T14:00:00.000Z', to: '2026-11-26T15:00:00.000Z' }];
  const w = historyWorld(() => histOk(histAnswer(bothEvents(), { partial: true, unreachable_ranges: ranges, synced_through: { linux: SYNCED, mac: null } })));
  const start = w.clock;
  await assert.rejects(w.check(), error => {
    assert.match(error.message, /HUB_SMOKE_FAILED history: the answer is partial: true, /);
    assert.ok(error.message.includes(JSON.stringify({ unreachable_ranges: ranges, synced_through: { linux: SYNCED, mac: null } })));
    assert.match(error.message, / within 10 s$/);
    return true;
  });
  assert.ok(w.calls.length > 1 && w.calls.every(call => call.at < start + HISTORY_SHOWS_WITHIN_MS));
  const late = historyWorld(n => histOk(histAnswer(bothEvents(), n < 3 ? { partial: true, unreachable_ranges: ranges } : {})));
  assert.equal((await late.check()).history[0].shownMs, 1000, 'the gap closes and the same events then pass');
});

test('history, written locally: an event for the id in another host\'s log fails at once, with no more reads', async () => {
  const w = historyWorld(() => histOk(histAnswer([...bothEvents(), histEvent('linux', LANE_ID, 'acquire', 7)])));
  await assert.rejects(w.check(), error => error.message === `HUB_SMOKE_FAILED history: linux wrote an event for ${LANE_ID}: it is in linux's log`);
  assert.equal(w.calls.length, 1);
  const other = historyWorld(() => histOk(histAnswer([histEvent('linux', LANE_ID, 'release', 7)])));
  await assert.rejects(other.check(), /history: linux wrote an event for smoke-x-l-ios-lane/);
  assert.equal(other.calls.length, 1);
});

test('history, refused: a 503 HUB_HOST_UNKNOWN, a status 0 HUB_API_DOWN, a wrong format or a non-array fails at once naming status, code and detail', async () => {
  const cases = [
    [{ status: 503, body: { code: 'HUB_HOST_UNKNOWN', detail: 'no host key' } }, /HUB_SMOKE_FAILED history: \/history answered status 503 HUB_HOST_UNKNOWN: no host key$/],
    [{ status: 0, body: { code: 'HUB_API_DOWN', detail: 'connect ECONNREFUSED' } }, /^HUB_SMOKE_FAILED history: \/history answered status 0 HUB_API_DOWN: connect ECONNREFUSED$/],
    [{ status: 200, body: { ...histAnswer([]), format: 2 } }, /answered status 200: no format 1 answer with an events array/],
    [{ status: 200, body: { ...histAnswer([]), events: 'x' } }, /answered status 200: no format 1 answer/],
    [{ status: 500, body: null }, /answered status 500$/],
  ];
  for (const [answer, pattern] of cases) {
    const w = historyWorld(() => answer);
    if (answer.status === 0) w.fetch = async () => { throw new Error('connect ECONNREFUSED'); };
    await assert.rejects(w.check(), error => pattern.test(error.message) && error.step === 'history');
    assert.ok(w.calls.length <= 1, 'no second read');
  }
});

test('history, paged: the cursor is followed while more is true, at most 5 pages per read', async () => {
  const w = historyWorld(n => histOk(n === 1 ? histAnswer([], { more: true, cursor: 'p1/x=' }) : histAnswer(bothEvents(), { cursor: 'p2' })));
  await w.check();
  assert.equal(w.calls.length, 2);
  assert.equal(w.calls[0].query.get('cursor'), null);
  assert.equal(w.calls[1].query.get('cursor'), 'p1/x=');
  assert.equal(w.calls[1].query.get('claimant'), 'hosts:smoke');
  const endless = historyWorld(n => histOk(histAnswer([], { more: true, cursor: `c${n}` })));
  await assert.rejects(endless.check({ sleep: async () => { endless.clock += 11_000; } }), /acquire of smoke-x-l-ios-lane is not in mac's history within 10 s/);
  assert.equal(endless.calls.length, HISTORY_MAX_PAGES, 'one read is at most 5 pages');
  const partialPage = historyWorld(n => histOk(histAnswer(n === 1 ? [] : bothEvents(), n === 1 ? { more: true, cursor: 'a', partial: true } : { partial: false })));
  await assert.rejects(partialPage.check({ sleep: async () => { partialPage.clock += 11_000; } }), /partial: true/);
});

test('history, entry checks: an id that is not <host_id>/<YYYY-MM>/<offset> fails at once; a synced_through that is not ISO never passes', async () => {
  const badId = historyWorld(() => histOk(histAnswer([{ ...histEvent('mac', LANE_ID, 'acquire', 1), id: 'm1-2026-11-1' }])));
  await assert.rejects(badId.check(), /history: the acquire of smoke-x-l-ios-lane has the id m1-2026-11-1, not <host_id>\/<YYYY-MM>\/<offset>/);
  assert.equal(badId.calls.length, 1);
  for (const synced of [{ linux: SYNCED }, { linux: SYNCED, mac: null }, { linux: SYNCED, mac: 'yesterday' }]) {
    const w = historyWorld(() => histOk(histAnswer(bothEvents(), { synced_through: synced })));
    await assert.rejects(w.check(), /history: synced_through of mac is .*, not an ISO time within 10 s$/);
  }
  const unrelated = historyWorld(() => histOk(histAnswer([...bothEvents('someone-else-l-ios-lane', 'linux'), ...bothEvents()])));
  assert.equal((await unrelated.check()).history.length, 1, 'another id\'s events are not this lane\'s');
});

test('history, two lanes on two hosts: every lane must be satisfied under its own host, one line each', async () => {
  const lanes = [HIST_LANES[0], { host: 'pad', device: 'x-lane', id: X_ID }];
  const events = [...bothEvents(), histEvent('pad', X_ID, 'acquire', 5), histEvent('pad', X_ID, 'release', 9)];
  const synced = { linux: SYNCED, mac: SYNCED, pad: '2026-11-26T15:00:02.000Z' };
  const w = historyWorld(() => histOk(histAnswer(events, { synced_through: synced })));
  const { history } = await w.check({ lanes });
  assert.deepEqual(history.map(entry => [entry.host, entry.id, entry.syncedThrough]), [['mac', LANE_ID, SYNCED], ['pad', X_ID, '2026-11-26T15:00:02.000Z']]);
  assert.equal(w.lines.length, 2);
  const second = historyWorld(() => histOk(histAnswer(events.slice(0, 3), { synced_through: synced })));
  await assert.rejects(second.check({ lanes }), /the release of smoke-x-l-x-lane is not in pad's history within 10 s/);
});

test('history, arguments are checked: a ref, an api caller and a non-empty lanes array', async () => {
  const api = async () => ({ status: 200, body: histAnswer([]) });
  await assert.rejects(historyCheck({ api, lanes: HIST_LANES }), TypeError);
  await assert.rejects(historyCheck({ ref: 'v1', lanes: HIST_LANES }), TypeError);
  await assert.rejects(historyCheck({ ref: 'v1', api }), TypeError);
  await assert.rejects(historyCheck({ ref: 'v1', api, lanes: [] }), TypeError);
  await assert.rejects(historyCheck({ ref: 'v1', api, lanes: 'mac' }), TypeError);
});

// The whole smoke with `--lanes --history`: the fake Mac of `laneWorld`, plus a `/history` that answers from the lane's own id.
function historyPair(script, knobs = {}) {
  const w = laneWorld(knobs);
  const reads = [];
  w.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/health') return health()();
    reads.push({ method: init.method, url, at: w.clock });
    const { status, body } = script(reads.length, w);
    return { status, text: async () => JSON.stringify(body) };
  };
  w.reads = reads;
  w.runHistory = (extra = {}) => w.run({ lanes: true, history: true, lanesOf: MAC_LANES, fetchImpl: w.fetch, stream: false, holds: false, ...extra });
  return w;
}

test('history, in the smoke: after the lanes line and before retire; the OK line is unchanged', async () => {
  const w = historyPair(() => histOk(histAnswer(bothEvents())));
  const line = await w.runHistory();
  assert.equal(line, 'HUB_SMOKE_OK v1.2.53 res-smoke-x leasable after 0 ms');
  assert.equal(w.lines.at(-1), line);
  const at = text => w.lines.findIndex(entry => entry.startsWith(text));
  assert.ok(at('HUB_SMOKE lanes:') !== -1 && at('HUB_SMOKE history:') > at('HUB_SMOKE lanes:') && at('HUB_SMOKE history:') < at('HUB_SMOKE retire:'), 'lanes, history, retire');
  assert.match(w.lines[at('HUB_SMOKE history:')], new RegExp(`^HUB_SMOKE history: ios-lane on mac: acquire and release of ${LANE_ID} read back from mac's log \\(m1/2026-11/88210, m1/2026-11/88807\\), partial false, mac synced_through ${SYNCED}, in \\d+ ms$`));
  assert.equal(w.reads.length, 1);
  assert.equal(w.reads[0].method, 'GET');
  assert.ok(w.retired);
});

test('history: false is the lanes world: the exact call list, and /history is never fetched', async () => {
  const w = historyPair(() => { throw new Error('/history must not be fetched'); });
  await w.runHistory({ history: false });
  const noHistory = historyPair(() => { throw new Error('/history must not be fetched'); });
  await noHistory.run({ lanes: true, lanesOf: MAC_LANES, fetchImpl: noHistory.fetch, stream: false, holds: false });
  assert.deepEqual(verbs(w), verbs(noHistory), 'history: false is the same call list as leaving it out');
  assert.deepEqual(verbs(w).filter(verb => verb !== 'status'), ['registry list', 'registry add', 'lease', 'release', 'lease', 'release', 'registry retire', 'lease']);
  assert.deepEqual(w.reads, []);
  assert.deepEqual(w.lines.filter(line => line.startsWith('HUB_SMOKE history:')), []);
  const plain = historyPair(() => { throw new Error('no'); });
  await plain.run({ fetchImpl: plain.fetch });
  assert.deepEqual(plain.reads, []);
});

test('history, a failure in the smoke retires the phone: never shown, partial, written locally and a refusal each fail through step history', async () => {
  const never = historyPair(() => histOk(histAnswer(bothEvents().slice(0, 1))));
  await assert.rejects(never.runHistory(), error => error.step === 'history' && /^HUB_SMOKE_FAILED history: the release of smoke-x-l-ios-lane is not in mac's history within 10 s$/.test(error.message));
  assert.ok(never.retired);
  assert.ok(never.lines.some(line => /^HUB_SMOKE cleanup: retired res-smoke-x/.test(line)));
  assert.ok(!never.lines.some(line => line.startsWith('HUB_SMOKE_OK')));
  const partial = historyPair(() => histOk(histAnswer(bothEvents(), { partial: true, unreachable_ranges: [{ host: 'mac', from: SYNCED, to: SYNCED }] })));
  await assert.rejects(partial.runHistory(), /HUB_SMOKE_FAILED history: the answer is partial: true, /);
  assert.ok(partial.retired);
  const local = historyPair(() => histOk(histAnswer([...bothEvents(), histEvent('linux', LANE_ID, 'acquire', 3)])));
  await assert.rejects(local.runHistory(), /HUB_SMOKE_FAILED history: linux wrote an event for smoke-x-l-ios-lane/);
  assert.equal(local.reads.length, 1);
  assert.ok(local.retired);
  const refused = historyPair(() => ({ status: 503, body: { code: 'HUB_HOST_UNKNOWN', detail: 'no host key' } }));
  await assert.rejects(refused.runHistory(), /HUB_SMOKE_FAILED history: \/history answered status 503 HUB_HOST_UNKNOWN: no host key$/);
  assert.ok(refused.retired);
});

test('history, a lanes failure never reaches history, and history needs lanes: a TypeError before anything is registered', async () => {
  const w = historyPair(() => histOk(histAnswer(bothEvents())), { remote: {} });
  await assert.rejects(w.runHistory(), error => error.step === 'lanes');
  assert.deepEqual(w.reads, []);
  const bare = historyPair(() => histOk(histAnswer(bothEvents())));
  await assert.rejects(bare.run({ history: true, lanes: false, fetchImpl: bare.fetch }), error => error instanceof TypeError && /history needs lanes/.test(error.message));
  await assert.rejects(bare.run({ history: true, fetchImpl: bare.fetch }), /history needs lanes/);
  await assert.rejects(bare.run({ history: 'yes', lanes: true, fetchImpl: bare.fetch }), error => error instanceof TypeError && /history is a boolean/.test(error.message));
  await assert.rejects(bare.run({ history: 1, lanes: true, fetchImpl: bare.fetch }), TypeError);
  assert.deepEqual(bare.log, [], 'nothing was registered');
  assert.deepEqual(bare.reads, []);
});

test('the CLI arguments: --history turns the history phase on and needs --lanes; the default is off', () => {
  assert.equal(parseSmokeArgs([]).history, false);
  assert.equal(parseSmokeArgs(['--lanes']).history, false);
  assert.deepEqual(parseSmokeArgs(['--lanes', '--history']), { hubDevice: 'hub-device', ref: undefined, holds: true, stream: true, restart: false, lanes: true, history: true, signals: true, capacity: true, probe: true });
  assert.deepEqual(parseSmokeArgs(['--history', '--lanes', '--restart', '--ref', 'v1.2.60']), { hubDevice: 'hub-device', ref: 'v1.2.60', holds: true, stream: true, restart: true, lanes: true, history: true, signals: true, capacity: true, probe: true });
  assert.throws(() => parseSmokeArgs(['--history']), /^Error: --history needs --lanes/);
  assert.throws(() => parseSmokeArgs(['--history', '--no-holds']), /--history needs --lanes/);
});

test('runEntry forwards history (false by default); --history alone is a usage failure that never reaches hubSmoke', async () => {
  const calls = [];
  const seams = { smoke: async options => { calls.push(options); }, makeCli: command => `cli:${command}`, defaultRef: () => 'v-default' };
  assert.equal(await runEntry([], seams), 0);
  assert.equal(await runEntry(['--lanes', '--history'], seams), 0);
  assert.deepEqual(calls.map(({ lanes, history }) => [lanes, history]), [[false, false], [true, true]]);
  assert.equal(await runEntry(['--history'], seams), 1);
  assert.equal(calls.length, 2);
});

// ---------------------------------------------------------------------------------------------------- Story 11.10: the signals phase

const sigPolicy = { api: { hub_api_port: 8794, stream_keepalive_s: 15 }, signals: { starvation_wait_min: 15 } };
const T0 = Date.parse('2026-11-28T20:00:00.400Z');
const iso = ms => new Date(ms).toISOString();
const A_SIG = `${NAME}-a-sig`;
const B_SIG = `${NAME}-b-sig`;

// The Hold world plus the signals both surfaces serve: `GET /status` answers `{signals: {starving}}` and `hub-device status --json` carries the same
// list. A waiter is listed (agent kind, `starving_at` = since + 15 min) `showAfterMs` after it asked, and for `lingerMs` after it left the queue
// (`neverCleared` keeps it). Knobs bend one surface (`tweakApi`, `tweakCli`), add entries (`listHolder`), or change what is served.
function signalsWorld({ showAfterMs = 0, lingerMs = 0, neverCleared = false, neverListed = false, listHolder = false, tweakApi = entry => entry, tweakCli = entry => entry,
  apiAnswer = null, cliSignals = undefined, earlyB = false, minutes = 15, ...hold } = {}) {
  const w = holdsWorld(hold);
  w.clock = T0;
  w.apiReads = [];
  const joined = new Map();
  const gone = new Map();
  const entries = tweak => {
    const listed = [];
    const ids = new Set([...joined.keys()]);
    for (const id of ids) {
      const queued = w.hold.queue.some(item => item.id === id);
      if (!queued && !gone.has(id)) gone.set(id, w.clock);
      if (queued && gone.has(id)) gone.delete(id);
      const lingering = !queued && (neverCleared || w.clock < gone.get(id) + lingerMs);
      if (neverListed || !(queued || lingering) || w.clock < joined.get(id) + showAfterMs) continue;
      const since = iso(joined.get(id));
      listed.push(tweak({ host: 'linux', resource: NAME, pool: null, lock: NAME, lease_id: id, request: null, claimant: { kind: 'agent', holder: 'hosts:smoke', repo: null, run: null }, since, starving_at: iso(Date.parse(since) + minutes * 60_000) }));
    }
    if (listHolder && w.hold.lease === A_SIG) listed.push({ host: 'linux', lease_id: A_SIG, claimant: { kind: 'agent', holder: 'hosts:smoke' }, since: iso(T0), starving_at: iso(T0 + 900_000) });
    return listed;
  };
  const innerFetch = w.fetch;
  w.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/status') {
      w.apiReads.push(w.clock);
      if (apiAnswer) return { status: apiAnswer.status, text: async () => JSON.stringify(apiAnswer.body) };
      return { status: 200, text: async () => JSON.stringify({ hosts: {}, stale: {}, signals: { starving: entries(tweakApi), pending: [], away: [], retire: [] }, checked_at: iso(w.clock) }) };
    }
    if (path === '/leases' && init.body) {
      const body = JSON.parse(init.body);
      if (body.wait_ms > 0) {
        joined.set(body.id, w.clock);
        if (earlyB) return { status: 409, text: async () => JSON.stringify({ code: 'HUB_LOCK_TIMEOUT', reason: 'busy', detail: 'it gave up' }) };
      }
    }
    return innerFetch(url, init);
  };
  const innerCli = w.cli;
  w.cli = async args => {
    const answer = await innerCli(args);
    if (args[0] === 'status' && args.includes('--json') && answer.code === 0) {
      const body = JSON.parse(answer.stdout);
      return out(0, JSON.stringify({ ...body, signals: cliSignals === undefined ? { starving: entries(tweakCli), pending: [], away: [], retire: [] } : cliSignals }));
    }
    return answer;
  };
  w.signals = (extra = {}) => signalsCheck({ target: NAME, tag: NAME, ref: 'v1.2.63', cli: w.cli, api: apiCaller(w.fetch, sigPolicy), policy: sigPolicy, now: w.now, sleep: w.sleep, log: line => w.lines.push(line), ...extra });
  w.runSignals = (extra = {}) => w.run({ fetchImpl: w.fetch, policy: sigPolicy, signals: true, holds: false, stream: false, ...extra });
  return w;
}
const sigLines = w => w.lines.filter(line => line.startsWith('HUB_SMOKE signals:'));
const idle = w => { assert.ok(w.hold.lease === null && w.hold.queue.length === 0, 'nothing is left held or waiting'); };

test('signals, happy: B behind A is listed by /status and hub-device status as one entry, cleared after the release; the line, the result, then retire and the unchanged OK line', async () => {
  const w = signalsWorld({ showAfterMs: 520, lingerMs: 480 });
  w.registered = true;
  const result = await w.signals();
  assert.deepEqual(result, { target: NAME, id: B_SIG, host: 'linux', since: iso(T0), starvingAt: iso(T0 + 900_000), shownMs: 1000, clearedMs: 500 });
  assert.deepEqual(sigLines(w), [`HUB_SMOKE signals: ${B_SIG} waiting on ${NAME} listed under signals.starving by /status and hub-device status (host linux, since ${iso(T0)}, starving_at ${iso(T0 + 900_000)}, +15 min), in 1000 ms; cleared 500 ms after the release`]);
  assert.deepEqual(w.fetchLog.map(call => `${call.method} ${call.path}`).filter(call => !call.endsWith('/status')), ['POST /leases', 'POST /leases', `POST /leases/${A_SIG}/release`, `POST /leases/${B_SIG}/release`]);
  assert.deepEqual(w.fetchLog[0].body, { resource: NAME, for_ms: 120_000, holder: 'hosts:smoke', why: 'hosts:smoke v1.2.63 signals', id: A_SIG });
  assert.deepEqual(w.fetchLog[1].body, { resource: NAME, for_ms: 120_000, holder: 'hosts:smoke', why: 'hosts:smoke v1.2.63 signals', id: B_SIG, wait_ms: 30_000 });
  assert.deepEqual(w.fetchLog.find(call => call.path === `/leases/${A_SIG}/release`).body, { holder: 'hosts:smoke' });
  assert.ok(w.fetchLog.filter(call => call.method === 'GET').every(call => call.path === '/status'));
  idle(w);
});

test('signals, in the smoke: step 5f runs after release and before retire; the OK line is unchanged', async () => {
  const w = signalsWorld();
  const line = await w.runSignals();
  assert.equal(line, 'HUB_SMOKE_OK v1.2.53 res-smoke-x leasable after 0 ms');
  assert.equal(w.lines.at(-1), line);
  const at = text => w.lines.findIndex(entry => entry.startsWith(text));
  assert.ok(at('HUB_SMOKE release:') < at('HUB_SMOKE signals:') && at('HUB_SMOKE signals:') < at('HUB_SMOKE retire:'));
  assert.match(sigLines(w)[0], new RegExp(`^HUB_SMOKE signals: ${B_SIG} waiting on ${NAME} listed under signals\\.starving by /status and hub-device status \\(host linux, since \\S+, starving_at \\S+, \\+15 min\\), in \\d+ ms; cleared \\d+ ms after the release$`));
  assert.ok(w.retired);
  idle(w);
});

test('signals: false (the hubSmoke default) is the 6.12 world: the exact call list, no /status and no /leases', async () => {
  const w = signalsWorld();
  await w.run({ fetchImpl: w.fetch, policy: sigPolicy });
  assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'registry retire', 'lease', 'status']);
  assert.deepEqual(w.fetchLog, []);
  assert.deepEqual(w.apiReads, []);
  const v = signalsWorld();
  await v.run({ fetchImpl: v.fetch, policy: sigPolicy, signals: false });
  assert.deepEqual(verbs(v), verbs(w));
  assert.deepEqual(sigLines(v), []);
});

test('signals, shows late: the first reads lack B, a later pair has it; shownMs is the time to the passing pair', async () => {
  const w = signalsWorld({ showAfterMs: 2000 });
  w.registered = true;
  const result = await w.signals();
  assert.equal(result.shownMs, 2000);
  assert.ok(w.apiReads.length >= 5, 'one pair per 500 ms');
  idle(w);
});

test('signals, never listed: B is not in signals.starving for 10 s by the fake clock; no read after the deadline, B then A released, the phone retired', async () => {
  const w = signalsWorld({ neverListed: true });
  const start = w.clock;
  await assert.rejects(w.runSignals(), error => error.step === 'signals' && /^HUB_SMOKE_FAILED signals: smoke-x-b-sig waiting on smoke-x was not listed under signals\.starving within 10 s \(/.test(error.message));
  assert.ok(Math.max(...w.apiReads) - w.apiReads[0] < SIGNALS_SHOW_WITHIN_MS, 'no read at or after the deadline');
  assert.ok(w.apiReads.every(at => at < w.apiReads[0] + SIGNALS_SHOW_WITHIN_MS) && w.clock >= start);
  const cleanup = w.lines.filter(text => text.startsWith('HUB_SMOKE cleanup:'));
  assert.deepEqual(cleanup.slice(0, 2), [`HUB_SMOKE cleanup: released ${B_SIG}`, `HUB_SMOKE cleanup: released ${A_SIG}`]);
  assert.ok(w.retired && !w.lines.some(text => text.startsWith('HUB_SMOKE_OK')));
  idle(w);
});

test('signals, listed by one surface only: both must list B, so it is never listed', async () => {
  const cliOnly = signalsWorld({ cliSignals: { starving: [] } });
  cliOnly.registered = true;
  await assert.rejects(cliOnly.signals(), /not listed under signals\.starving within 10 s \(\/status lists 1, hub-device status lists 0\)/);
  idle(cliOnly);
});

test('signals, a clock that never advances still ends (bounded reads)', async () => {
  const w = signalsWorld({ neverListed: true });
  w.registered = true;
  await assert.rejects(w.signals({ sleep: async () => {} }), /not listed under signals\.starving within 10 s/);
  assert.ok(w.apiReads.length < 40);
  idle(w);
});

test('signals, the surfaces disagree: the CLI entry differs from the API entry; fails at once naming both, released, retired', async () => {
  const w = signalsWorld({ tweakCli: entry => ({ ...entry, starving_at: iso(Date.parse(entry.starving_at) + 1000) }) });
  await assert.rejects(w.runSignals(), error => error.step === 'signals' && /^HUB_SMOKE_FAILED signals: \/status and hub-device status list smoke-x-b-sig differently: \/status \{.*"starving_at":"2026-11-28T20:15:00\.400Z".*\}, hub-device status \{.*"starving_at":"2026-11-28T20:15:01\.400Z".*\}$/.test(error.message));
  assert.equal(w.apiReads.length, 1, 'at once: one pair');
  assert.ok(w.retired);
  idle(w);
});

test('signals, a wrong threshold: starving_at is not since + 15 min on either surface; fails at once naming both times', async () => {
  const wrong = entry => ({ ...entry, starving_at: iso(Date.parse(entry.since) + 600_000) });
  const w = signalsWorld({ tweakApi: wrong, tweakCli: wrong });
  await assert.rejects(w.runSignals(), error => error.step === 'signals' && new RegExp(`^HUB_SMOKE_FAILED signals: the entry for ${B_SIG} has starving_at "2026-11-28T20:10:00\\.400Z", not since 2026-11-28T20:00:00\\.400Z \\+ 15 min \\(2026-11-28T20:15:00\\.400Z\\)$`).test(error.message));
  assert.equal(w.apiReads.length, 1);
  assert.ok(w.retired);
  idle(w);
  const drift = signalsWorld({ minutes: 20 });
  drift.registered = true;
  await assert.rejects(drift.signals(), /not since .* \+ 15 min/);
  const policy30 = { ...sigPolicy, signals: { starvation_wait_min: 30 } };
  const v = signalsWorld({ minutes: 30 });
  v.registered = true;
  assert.equal((await v.signals({ api: apiCaller(v.fetch, policy30), policy: policy30 })).starvingAt, iso(T0 + 1_800_000), 'the policy value is what is checked, not 15');
});

test('signals, a wrong claimant or an unreadable since fails at once', async () => {
  const kind = signalsWorld({ tweakApi: entry => ({ ...entry, claimant: { ...entry.claimant, kind: 'deploy' } }), tweakCli: entry => ({ ...entry, claimant: { ...entry.claimant, kind: 'deploy' } }) });
  await assert.rejects(kind.runSignals(), error => /^HUB_SMOKE_FAILED signals: the entry for smoke-x-b-sig names the claimant kind "deploy" and holder "hosts:smoke", not agent and hosts:smoke$/.test(error.message));
  assert.ok(kind.retired);
  const holder = signalsWorld({ tweakApi: entry => ({ ...entry, claimant: { ...entry.claimant, holder: 'someone' } }), tweakCli: entry => ({ ...entry, claimant: { ...entry.claimant, holder: 'someone' } }) });
  holder.registered = true;
  await assert.rejects(holder.signals(), /holder "someone"/);
  const since = signalsWorld({ tweakApi: entry => ({ ...entry, since: 'yesterday' }), tweakCli: entry => ({ ...entry, since: 'yesterday' }) });
  since.registered = true;
  await assert.rejects(since.signals(), /has since "yesterday", not an ISO time/);
  idle(kind); idle(holder); idle(since);
});

test('signals, the holder A is listed as starving: fails at once, released', async () => {
  const w = signalsWorld({ listHolder: true });
  await assert.rejects(w.runSignals(), error => error.step === 'signals' && /^HUB_SMOKE_FAILED signals: \/status lists smoke-x-a-sig under signals\.starving: the holder of smoke-x is not waiting$/.test(error.message));
  assert.ok(w.retired);
  idle(w);
});

test('signals, no signals served: /status without signals, a non-200 /status, or a CLI signals of null fails at once', async () => {
  for (const [label, knobs, pattern] of [
    ['no signals key', { apiAnswer: { status: 200, body: { hosts: {} } } }, /^HUB_SMOKE_FAILED signals: the Hub API serves no signals: GET \/status gave no signals\.starving array$/],
    ['signals without starving', { apiAnswer: { status: 200, body: { signals: { pending: [] } } } }, /serves no signals/],
    ['503', { apiAnswer: { status: 503, body: { code: 'HUB_API_RESTARTING', detail: 'restarting' } } }, /serves no signals: GET \/status gave status 503 HUB_API_RESTARTING: restarting/],
    ['cli null', { cliSignals: null }, /^HUB_SMOKE_FAILED signals: hub-device status --json carries no signals\.starving list \(signals is null\)/],
    ['cli without starving', { cliSignals: { pending: [] } }, /hub-device status --json carries no signals\.starving/],
  ]) {
    const w = signalsWorld(knobs);
    await assert.rejects(w.runSignals(), error => error.step === 'signals' && pattern.test(error.message), label);
    assert.ok(w.retired, label);
    idle(w);
  }
  const down = signalsWorld();
  const inner = down.fetch;
  down.fetch = async (url, init) => { if (new URL(url).pathname === '/status') throw new Error('socket hang up'); return inner(url, init); };
  down.registered = true;
  await assert.rejects(down.signals(), /serves no signals: GET \/status gave status 0 HUB_API_DOWN: socket hang up/);
  idle(down);
});

test('signals, never cleared: B is still listed 10 s after the release; fails, B released, the phone retired', async () => {
  const w = signalsWorld({ neverCleared: true });
  await assert.rejects(w.runSignals(), error => error.step === 'signals' && /^HUB_SMOKE_FAILED signals: smoke-x-b-sig is still listed under signals\.starving 10 s after the release of smoke-x-a-sig \(/.test(error.message));
  assert.ok(w.lines.some(text => text === `HUB_SMOKE cleanup: released ${B_SIG}`), 'B is released by the cleanup');
  assert.ok(w.retired);
  idle(w);
  const slow = signalsWorld({ lingerMs: 3000 });
  slow.registered = true;
  assert.equal((await slow.signals()).clearedMs >= 3000, true, 'clearing within 10 s is fine, however late');
});

test('signals, the target is busy or has a waiter: fails, nothing taken, the phone is retired', async () => {
  const busy = signalsWorld({ busy: true });
  await assert.rejects(busy.runSignals(), error => error.step === 'signals' && /^HUB_SMOKE_FAILED signals: smoke-x is not free \(lease by somebody, 0 waiting\): nothing was taken$/.test(error.message));
  assert.deepEqual(busy.fetchLog, []);
  assert.deepEqual(busy.apiReads, []);
  assert.ok(busy.retired);
  const waiting = signalsWorld();
  waiting.hold.queue.push({ id: 'other-wait', holder: 'x', why: 'y', forMs: 1, waitMs: 1, settle: () => {} });
  await assert.rejects(waiting.runSignals(), /not free \(free, 1 waiting\): nothing was taken/);
  assert.deepEqual(waiting.fetchLog, []);
  const none = signalsWorld();
  none.registered = true;
  await assert.rejects(none.signals({ target: 'ghost' }), /^Error: HUB_SMOKE_FAILED signals: status does not list ghost$/);
  assert.deepEqual(none.fetchLog, []);
});

test('signals, B ends early: its wait answers before it is listed; fails naming the answer, released, retired', async () => {
  const w = signalsWorld({ earlyB: true, neverListed: true });
  await assert.rejects(w.runSignals(), error => error.step === 'signals' && /^HUB_SMOKE_FAILED signals: the wait of B \(smoke-x-b-sig\) ended before it was listed under signals\.starving \(status 409 HUB_LOCK_TIMEOUT: it gave up\)$/.test(error.message));
  assert.ok(w.retired);
  assert.ok(w.hold.lease === null);
});

test('signals, a refused take of A, or a refused release, fails and releases what is live', async () => {
  const w = signalsWorld();
  const inner = w.fetch;
  w.fetch = async (url, init) => (new URL(url).pathname === '/leases' && init?.body && JSON.parse(init.body).id === A_SIG ? { status: 409, text: async () => JSON.stringify({ code: 'HUB_LOCK_TIMEOUT', detail: 'busy' }) } : inner(url, init));
  await assert.rejects(w.runSignals(), error => /^HUB_SMOKE_FAILED signals: the take of A \(smoke-x-a-sig\) failed \(status 409 HUB_LOCK_TIMEOUT: busy\)/.test(error.message));
  assert.ok(w.retired);
  const v = signalsWorld();
  const base = v.fetch;
  v.fetch = async (url, init) => (new URL(url).pathname === `/leases/${A_SIG}/release` ? { status: 500, text: async () => JSON.stringify({ code: 'HUB_API_ERROR' }) } : base(url, init));
  v.registered = true;
  await assert.rejects(v.signals(), /the release of A \(smoke-x-a-sig\) failed \(status 500 HUB_API_ERROR\)/);
  idle(v);
  const u = signalsWorld();
  const base2 = u.fetch;
  u.fetch = async (url, init) => (new URL(url).pathname === `/leases/${B_SIG}/release` ? { status: 500, text: async () => JSON.stringify({ code: 'HUB_API_ERROR' }) } : base2(url, init));
  u.registered = true;
  await assert.rejects(u.signals(), /the release of B \(smoke-x-b-sig\) failed/);
  assert.ok(u.lines.includes(`HUB_SMOKE cleanup: released ${B_SIG}`));
  idle(u);
});

test('signals, a seam that throws still cleans up and fails at signals', async () => {
  const w = signalsWorld();
  w.registered = true;
  const inner = w.cli;
  let reads = 0;
  w.cli = async args => { if (args[0] === 'status' && (reads += 1) === 3) throw new Error('cli exploded'); return inner(args); };
  await assert.rejects(w.signals(), error => error.step === 'signals' && /gave no document \(exit 127: cli exploded\)/.test(error.message));
  idle(w);
});

test('signals, arguments are checked: a target, a tag, a ref, a cli and an api, and a positive finite starvation_wait_min', async () => {
  const base = { target: 'x', tag: 'x', ref: 'v1', cli: async () => out(0), api: async () => ({}), policy: sigPolicy };
  for (const missing of ['target', 'tag', 'ref', 'cli', 'api']) await assert.rejects(signalsCheck({ ...base, [missing]: undefined }), TypeError, missing);
  for (const bad of [undefined, null, 0, -1, NaN, Infinity, '15']) {
    await assert.rejects(signalsCheck({ ...base, policy: { signals: { starvation_wait_min: bad } } }), error => error instanceof TypeError && /starvation_wait_min must be a positive finite number/.test(error.message), String(bad));
  }
  await assert.rejects(signalsCheck({ ...base, policy: {} }), TypeError);
  await assert.rejects(signalsCheck({ ...base, policy: undefined }), TypeError);
  const bare = world();
  await assert.rejects(bare.run({ signals: 'yes' }), error => error instanceof TypeError && /signals is a boolean/.test(error.message));
  await assert.rejects(bare.run({ signals: 1 }), TypeError);
  assert.deepEqual(bare.log, [], 'nothing was registered');
});

test('the CLI arguments: the signals phase is on by default and --no-signals skips it, with the other flags', () => {
  assert.equal(parseSmokeArgs([]).signals, true);
  assert.equal(parseSmokeArgs(['--no-signals']).signals, false);
  assert.deepEqual(parseSmokeArgs(['--no-signals', '--lanes', '--history', '--no-holds', '--ref', 'v1.2.63']), { hubDevice: 'hub-device', ref: 'v1.2.63', holds: false, stream: true, restart: false, lanes: true, history: true, signals: false, capacity: true, probe: true });
  assert.deepEqual(parseSmokeArgs(['--ref', 'v1.2.63', '--no-signals']), { hubDevice: 'hub-device', ref: 'v1.2.63', holds: true, stream: true, restart: false, lanes: false, history: false, signals: false, capacity: true, probe: true });
  assert.throws(() => parseSmokeArgs(['--signals']), /\[--no-signals\] \[--no-capacity\] \[--no-probe\] \(unknown: --signals\)/);
});

test('runEntry forwards signals (true by default, false for --no-signals)', async () => {
  const calls = [];
  const seams = { smoke: async options => { calls.push(options); }, makeCli: command => `cli:${command}`, defaultRef: () => 'v-default' };
  assert.equal(await runEntry([], seams), 0);
  assert.equal(await runEntry(['--no-signals'], seams), 0);
  assert.deepEqual(calls.map(({ signals }) => signals), [true, false]);
});

// ---------------------------------------------------------------------------------------------------- Story 12.7: the capacity phase

const capPolicy = { api: { hub_api_port: 8794, stream_keepalive_s: 15 }, capacity: { default_window_days: 14 } };
const CAP_TO = Date.parse('2026-11-29T20:00:00.000Z');
const DAY = 86_400_000;
const capTarget = (extra = {}) => ({
  target: { kind: 'pool', id: 'phone', host: 'linux' }, members: ['res-s24', 'res-s26'], c: 2,
  sample: { arrivals: 41, holds: 38, flexible: 11, pinned: 30, censored: 0, excluded: { hub_job: 0, internal: 0, smoke: 0, admin: 0, match: 0 } },
  pinned_share: 0.73, low_data: true, method: { name: 'btr', warmup_h: 24, traces: 15, scenarios: 3, notes: 'x' }, flags: ['low-data'], model: null, ...extra,
});
const capBody = (extra = {}) => ({ format: 1, contract: 1, window: { from: iso(CAP_TO - 14 * DAY), to: iso(CAP_TO) }, checked_at: iso(CAP_TO + 5000), partial: false, synced_through: { linux: iso(CAP_TO + 5000) }, targets: [capTarget()], ...extra });

// A world with `GET /capacity` and `hub-device capacity`: each read is the base answer passed through `tweak(body, side, pair)` (`side` is 'api' or 'cli',
// `pair` is 1, 2, ... counted per side). `apiAnswer` and `cliAnswer` replace a side's raw answer.
function capacityWorld({ tweak = body => body, apiAnswer = null, cliAnswer = null, ...base } = {}) {
  const w = world(base);
  w.fetchLog = [];
  w.cliLog = [];
  const counts = { api: 0, cli: 0 };
  const innerCli = w.cli;
  w.fetch = async (url, init = {}) => {
    const path = `${new URL(url).pathname}${new URL(url).search}`;
    if (path === '/health') return health()();
    w.fetchLog.push({ method: init.method, path });
    if (apiAnswer) return { status: apiAnswer.status, text: async () => JSON.stringify(apiAnswer.body) };
    counts.api += 1;
    return { status: 200, text: async () => JSON.stringify(tweak(capBody(), 'api', counts.api)) };
  };
  w.cli = async args => {
    if (args[0] !== 'capacity') return innerCli(args);
    w.log.push(args);
    w.cliLog.push(args);
    if (cliAnswer) return cliAnswer;
    counts.cli += 1;
    return out(0, JSON.stringify(tweak(capBody(), 'cli', counts.cli)));
  };
  w.capacity = (extra = {}) => capacityCheck({ ref: 'v1.2.65', cli: w.cli, api: apiCaller(w.fetch, capPolicy), policy: capPolicy, now: w.now, sleep: w.sleep, log: line => w.lines.push(line), ...extra });
  w.runCapacity = (extra = {}) => w.run({ fetchImpl: w.fetch, policy: capPolicy, capacity: true, holds: false, stream: false, ...extra });
  return w;
}
const capLines = w => w.lines.filter(line => line.startsWith('HUB_SMOKE capacity:'));
const only = (side, change) => (body, at) => (at === side ? change(body) : body);

test('capacity, happy: GET /capacity and hub-device capacity serve one btr answer for the phone pool; the line, the result, pair 1', async () => {
  const w = capacityWorld({ tweak: (body, side) => ({ ...body, checked_at: iso(CAP_TO + (side === 'api' ? 5000 : 9000)), synced_through: { linux: side } }) });
  const result = await w.capacity();
  assert.deepEqual(result, { pool: 'phone', window: { from: iso(CAP_TO - 14 * DAY), to: iso(CAP_TO) }, c: 2, sample: capTarget().sample, flags: ['low-data'], pairs: 1, ms: 0 });
  assert.deepEqual(capLines(w), [`HUB_SMOKE capacity: pool phone over ${iso(CAP_TO - 14 * DAY)}/${iso(CAP_TO)}: /capacity and hub-device capacity agree (method btr, c 2, 41 arrivals: 30 pinned, 11 flexible, 38 held; flags low-data), pair 1, in 0 ms`]);
  assert.deepEqual(w.fetchLog, [{ method: 'GET', path: '/capacity?pool=phone' }]);
  assert.deepEqual(w.cliLog, [['capacity', '--pool', 'phone', '--days', '14', '--json']]);
});

test('capacity, no flags prints "flags none"; a policy of 30 days asks for 30 and judges 30', async () => {
  const w = capacityWorld({ tweak: body => ({ ...body, targets: [capTarget({ flags: [] })] }) });
  await w.capacity();
  assert.match(capLines(w)[0], /; flags none\), pair 1,/);
  const policy30 = { ...capPolicy, capacity: { default_window_days: 30 } };
  const v = capacityWorld({ tweak: body => ({ ...body, window: { from: iso(CAP_TO - 30 * DAY), to: iso(CAP_TO) } }) });
  await v.capacity({ api: apiCaller(v.fetch, policy30), policy: policy30 });
  assert.deepEqual(v.cliLog, [['capacity', '--pool', 'phone', '--days', '30', '--json']]);
  const bad = capacityWorld();
  await assert.rejects(bad.capacity({ policy: policy30 }), /window .* spans 14 days, not the policy's 30/);
});

test('capacity, in the smoke: step 5g runs after release and before retire; the OK line is unchanged; capacity is read-only', async () => {
  const w = capacityWorld();
  const line = await w.runCapacity();
  assert.equal(line, 'HUB_SMOKE_OK v1.2.53 res-smoke-x leasable after 0 ms');
  assert.equal(w.lines.at(-1), line);
  const at = text => w.lines.findIndex(entry => entry.startsWith(text));
  assert.ok(at('HUB_SMOKE release:') < at('HUB_SMOKE capacity:') && at('HUB_SMOKE capacity:') < at('HUB_SMOKE retire:'));
  assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'capacity', 'registry retire', 'lease', 'status']);
  assert.ok(w.retired);
});

test('capacity: false (the hubSmoke default) is the exact existing call list: no /capacity and no capacity call', async () => {
  const w = capacityWorld();
  await w.run({ fetchImpl: w.fetch, policy: capPolicy });
  assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'registry retire', 'lease', 'status']);
  assert.deepEqual(w.fetchLog, []);
  const v = capacityWorld();
  await v.run({ fetchImpl: v.fetch, policy: capPolicy, capacity: false });
  assert.deepEqual(verbs(v), verbs(w));
  assert.deepEqual(capLines(v), []);
});

test('capacity, a minute boundary: pair 1 differs in window, pair 2 agrees; passes with pairs 2 and no sleep', async () => {
  const w = capacityWorld({ tweak: (body, side, pair) => (side === 'cli' && pair === 1 ? { ...body, window: { from: iso(CAP_TO - 14 * DAY - 60_000), to: iso(CAP_TO - 60_000) } } : body) });
  let slept = 0;
  const result = await w.capacity({ sleep: async () => { slept += 1; } });
  assert.equal(result.pairs, 2);
  assert.equal(slept, 0);
  assert.equal(w.fetchLog.length, 2);
  assert.equal(w.cliLog.length, 2);
  assert.match(capLines(w)[0], /, pair 2, in 0 ms$/);
  const last = capacityWorld({ tweak: (body, side, pair) => (pair < CAPACITY_PAIRS && side === 'api' ? { ...body, partial: true } : body) });
  assert.equal((await last.capacity()).pairs, CAPACITY_PAIRS);
});

test('capacity, never agree: every pair differs in targets; fails naming the key and both values cut to 200 characters', async () => {
  const long = 'x'.repeat(400);
  const w = capacityWorld({ tweak: (body, side) => ({ ...body, targets: [capTarget({ members: [side === 'api' ? long : 'y'.repeat(400)] })] }) });
  await assert.rejects(w.runCapacity(), error => {
    assert.equal(error.step, 'capacity');
    assert.match(error.message, /^HUB_SMOKE_FAILED capacity: GET \/capacity and hub-device capacity differ in targets: \/capacity gave \[\{.*, hub-device capacity gave \[\{.* \(3 pairs read\)$/);
    const [, one, two] = /\/capacity gave (.*), hub-device capacity gave (.*) \(3 pairs read\)$/.exec(error.message);
    assert.ok(one.length <= 200 && two.length <= 200, 'both values are cut to 200 characters');
    return true;
  });
  assert.equal(w.fetchLog.length, CAPACITY_PAIRS);
  assert.equal(w.cliLog.length, CAPACITY_PAIRS);
  assert.ok(w.retired, 'the phone is retired');
  assert.equal(w.lines.at(-1).startsWith('HUB_SMOKE cleanup: retired'), true);
});

test('capacity, the per-call keys are never compared: checked_at and synced_through differ and the pair still agrees', async () => {
  const w = capacityWorld({ tweak: (body, side) => (side === 'cli' ? { ...body, checked_at: 'later', synced_through: { linux: null, mac: 'x' } } : body) });
  assert.equal((await w.capacity()).pairs, 1);
});

test('capacity, an old service: 404 HUB_NO_ROUTE fails at once naming status and code; the CLI is never asked', async () => {
  const w = capacityWorld({ apiAnswer: { status: 404, body: { code: 'HUB_NO_ROUTE', detail: 'no such route' } } });
  await assert.rejects(w.runCapacity(), error => error.step === 'capacity' && /^HUB_SMOKE_FAILED capacity: GET \/capacity\?pool=phone answered status 404 HUB_NO_ROUTE: no such route \(the installed service predates \/capacity\)$/.test(error.message));
  assert.equal(w.cliLog.length, 0);
  assert.equal(w.fetchLog.length, 1);
  assert.ok(w.retired);
  const down = capacityWorld({ apiAnswer: { status: 503, body: { code: 'HUB_API_RESTARTING', detail: 'restarting' } } });
  await assert.rejects(down.capacity(), /answered status 503 HUB_API_RESTARTING: restarting$/);
  const odd = capacityWorld({ apiAnswer: { status: 200, body: { format: 2, targets: [] } } });
  await assert.rejects(odd.capacity(), /answered status 200: no format 1 answer with a targets array/);
  const none = capacityWorld({ apiAnswer: { status: 200, body: { format: 1, contract: 1 } } });
  await assert.rejects(none.capacity(), /no format 1 answer with a targets array/);
});

test('capacity, the CLI is down or prints no JSON: fails at once naming the exit', async () => {
  const w = capacityWorld({ cliAnswer: out(1, '', 'HUB_API_DOWN the Hub API is not answering') });
  await assert.rejects(w.runCapacity(), error => error.step === 'capacity' && /^HUB_SMOKE_FAILED capacity: hub-device capacity failed \(exit 1: HUB_API_DOWN the Hub API is not answering\)$/.test(error.message));
  assert.equal(w.fetchLog.length, 1, 'no second pair');
  assert.ok(w.retired);
  const text = capacityWorld({ cliAnswer: out(0, 'capacity: nothing') });
  await assert.rejects(text.capacity(), /^Error: HUB_SMOKE_FAILED capacity: hub-device capacity --json gave no JSON document \(exit 0: capacity: nothing\)$/);
  const array = capacityWorld({ cliAnswer: out(0, '[]') });
  await assert.rejects(array.capacity(), /gave no JSON document/);
});

test('capacity, a wrong method, target, flag, sample or span fails naming it', async () => {
  const wrong = [
    ['method', body => ({ ...body, targets: [capTarget({ method: { name: 'x' } })] }), /^method\.name is "x", not "btr"$/],
    ['two targets', body => ({ ...body, targets: [capTarget(), capTarget()] }), /^the answer lists 2 targets, not the one phone Pool$/],
    ['no target', body => ({ ...body, targets: [] }), /^the answer lists 0 targets/],
    ['a resource', body => ({ ...body, targets: [capTarget({ target: { kind: 'resource', id: 'phone', host: 'linux' } })] }), /^the target is \{.*"kind":"resource".*\}, not \{"kind":"pool","id":"phone"\}$/],
    ['another pool', body => ({ ...body, targets: [capTarget({ target: { kind: 'pool', id: 'emulator', host: 'linux' } })] }), /^the target is .*"emulator".*, not/],
    ['a flag', body => ({ ...body, targets: [capTarget({ flags: ['low-data', 'weird'] })] }), /^flags carries "weird", which is not one of low-data, no-flexible-demand,/],
    ['flags', body => ({ ...body, targets: [capTarget({ flags: 'low-data' })] }), /^flags is "low-data", not an array$/],
    ['a negative count', body => ({ ...body, targets: [capTarget({ sample: { ...capTarget().sample, holds: -1 } })] }), /^sample\.holds is -1, not a non-negative integer$/],
    ['a fraction', body => ({ ...body, targets: [capTarget({ sample: { ...capTarget().sample, arrivals: 4.5 } })] }), /^sample\.arrivals is 4\.5, not a non-negative integer$/],
    ['no sample', body => ({ ...body, targets: [capTarget({ sample: undefined })] }), /^sample\.arrivals is undefined, not a non-negative integer$/],
    ['a 7-day span', body => ({ ...body, window: { from: iso(CAP_TO - 7 * DAY), to: iso(CAP_TO) } }), /^window .* spans 7 days, not the policy's 14$/],
    ['no window', body => ({ ...body, window: null }), /^window is null, not ISO from and to times$/],
  ];
  for (const [label, change, pattern] of wrong) {
    const w = capacityWorld({ tweak: change });
    await assert.rejects(w.runCapacity(), error => error.step === 'capacity' && pattern.test(error.message.replace(/^HUB_SMOKE_FAILED capacity: /, '')), label);
    assert.ok(w.retired, label);
  }
});

test('capacity, a seam that throws still fails at capacity', async () => {
  const w = capacityWorld();
  await assert.rejects(w.capacity({ cli: async () => { throw new Error('cli exploded'); } }), error => error.step === 'capacity' && /hub-device capacity failed \(exit 127: cli exploded\)/.test(error.message));
  const v = capacityWorld();
  await assert.rejects(v.capacity({ api: async () => { throw new Error('api exploded'); } }), error => error.step === 'capacity' && /unexpected: api exploded/.test(error.message));
});

test('capacity, arguments are checked: a ref, a cli, an api, a pool, and a positive whole default_window_days', async () => {
  const base = { ref: 'v1', cli: async () => out(0), api: async () => ({}), policy: capPolicy };
  for (const missing of ['ref', 'cli', 'api']) await assert.rejects(capacityCheck({ ...base, [missing]: undefined }), TypeError, missing);
  await assert.rejects(capacityCheck({ ...base, pool: '' }), TypeError);
  for (const bad of [undefined, null, 0, -1, 1.5, NaN, Infinity, '14']) {
    await assert.rejects(capacityCheck({ ...base, policy: { capacity: { default_window_days: bad } } }), error => error instanceof TypeError && /default_window_days must be a positive whole number/.test(error.message), String(bad));
  }
  await assert.rejects(capacityCheck({ ...base, policy: {} }), TypeError);
  await assert.rejects(capacityCheck({ ...base, policy: undefined }), TypeError);
  const bare = world();
  await assert.rejects(bare.run({ capacity: 'yes' }), error => error instanceof TypeError && /capacity is a boolean/.test(error.message));
  await assert.rejects(bare.run({ capacity: 1 }), TypeError);
  assert.deepEqual(bare.log, [], 'nothing was registered');
});

test('the CLI arguments: the capacity phase is on by default and --no-capacity skips it, with the other flags', () => {
  assert.equal(parseSmokeArgs([]).capacity, true);
  assert.equal(parseSmokeArgs(['--no-capacity']).capacity, false);
  assert.deepEqual(parseSmokeArgs(['--no-capacity', '--no-signals', '--lanes', '--ref', 'v1.2.65']), { hubDevice: 'hub-device', ref: 'v1.2.65', holds: true, stream: true, restart: false, lanes: true, history: false, signals: false, capacity: false, probe: true });
  assert.throws(() => parseSmokeArgs(['--capacity']), /\[--no-signals\] \[--no-capacity\] \[--no-probe\] \(unknown: --capacity\)/);
});

test('runEntry forwards capacity (true by default, false for --no-capacity)', async () => {
  const calls = [];
  const seams = { smoke: async options => { calls.push(options); }, makeCli: command => `cli:${command}`, defaultRef: () => 'v-default' };
  assert.equal(await runEntry([], seams), 0);
  assert.equal(await runEntry(['--no-capacity'], seams), 0);
  assert.deepEqual(calls.map(({ capacity }) => capacity), [true, false]);
});

// ---------------------------------------------------------------------------------------------------- Story 13.3: the probe phase

const PNOW = Date.parse('2026-11-29T20:00:00.000Z');
const probeStatus = (extra = {}) => ({
  format: 1, hosts: { linux: {}, mac: {} },
  stale: { mac: { since: iso(PNOW - 33_200), unreachable: null } },
  signals: { starving: [], pending: [{ host: 'linux' }], away: [], retire: [] }, ...extra,
});
const probeText = ({ at = PNOW - 30_000, up = true, status = probeStatus() } = {}) => metricsText({ status, up, now: at });

// A temp textfile directory holding `text` (when not null) at `mode`; `done()` removes it.
function probeDir(text = probeText(), mode = 0o644) {
  const dir = mkdtempSync(join(tmpdir(), 'probe-smoke-'));
  if (text !== null) {
    writeFileSync(join(dir, TEXTFILE_NAME), text);
    chmodSync(join(dir, TEXTFILE_NAME), mode);
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const probeRun = async (text, { mode, ...extra } = {}) => {
  const d = probeDir(text, mode);
  const lines = [];
  try { return { result: await probeCheck({ ref: 'v1.2.66', dir: d.dir, now: () => PNOW, log: line => lines.push(line), ...extra }), lines, dir: d.dir }; } finally { d.done(); }
};
const probeFails = async (text, pattern, options = {}) => {
  const d = probeDir(text, options.mode);
  try {
    await assert.rejects(probeCheck({ ref: 'v1.2.66', dir: d.dir, now: () => PNOW, ...options.extra }), error => {
      assert.equal(error.step, 'probe');
      assert.equal(error.smoke, true);
      assert.match(error.message, /^HUB_SMOKE_FAILED probe: /);
      assert.equal(error.message, `HUB_SMOKE_FAILED probe: ${error.detail}`);
      assert.match(error.message, pattern);
      return true;
    });
  } finally { d.done(); }
};

test('probe, a current file: the line, the result, read-only', async () => {
  const { result, lines, dir } = await probeRun(probeText());
  assert.equal(lines.length, 1);
  assert.equal(lines[0], `HUB_SMOKE probe: ${dir}/mobile-deploy-hub.prom written 30 s ago (mode 644): up 1, peer mac unreachable 0 view age 3.2 s, signals 1 (starving 0, pending 1, away 0, retire 0)`);
  assert.deepEqual(result, { path: `${dir}/mobile-deploy-hub.prom`, ageS: 30, peers: [{ host: 'mac', unreachable: 0, viewAgeS: 3.2 }], signals: { total: 1, starving: 0, pending: 1, away: 0, retire: 0 } });
});

test('probe, an unreachable peer with no view age and every kind counted', async () => {
  const at = PNOW - 30_000;
  const status = probeStatus({ stale: { mac: { since: null, unreachable: iso(at) } }, signals: { starving: [{ host: 'linux', starving_at: iso(at - 1) }], pending: [{ host: 'mac' }, { host: 'mac' }], away: [{ host: 'mac', flag_at: iso(at) }], retire: [{ host: 'linux', suggest_at: iso(at - 5) }] } });
  const { result, lines } = await probeRun(probeText({ status }));
  assert.match(lines[0], /: up 1, peer mac unreachable 1, signals 5 \(starving 1, pending 2, away 1, retire 1\)$/);
  assert.deepEqual(result.peers, [{ host: 'mac', unreachable: 1, viewAgeS: null }]);
});

test('probe, no file or not a regular file: names the path and the resume command', async () => {
  await probeFails(null, /\/mobile-deploy-hub\.prom is not there .*candybar resume mobile-deploy-hub-health/);
  const d = probeDir(null);
  try {
    mkdirSync(join(d.dir, TEXTFILE_NAME));
    await assert.rejects(probeCheck({ ref: 'v1.2.66', dir: d.dir, now: () => PNOW }), /is not a regular file.*candybar resume mobile-deploy-hub-health/);
  } finally { d.done(); }
});

test('probe, mode 0600: fails naming the mode and nobody; 0640 too, 0604 and 0755 pass', async () => {
  await probeFails(probeText(), /has mode 600, which lacks other-read: node-exporter reads it as nobody/, { mode: 0o600 });
  await probeFails(probeText(), /has mode 640/, { mode: 0o640 });
  for (const mode of [0o604, 0o755]) assert.equal((await probeRun(probeText(), { mode })).result.ageS, 30);
});

test('probe, stale: 400 s old fails naming the age and the 360 s bound; the bound itself passes', async () => {
  assert.equal(PROBE_FRESH_MS, 360_000);
  await probeFails(probeText({ at: PNOW - 400_000 }), /written 400 s ago, older than the 360 s bound.*candybar resume mobile-deploy-hub-health/);
  assert.equal((await probeRun(probeText({ at: PNOW - PROBE_FRESH_MS }))).result.ageS, 360);
  await probeFails(probeText({ at: PNOW - PROBE_FRESH_MS - 1000 }), /older than the 360 s bound/);
});

test('probe, a timestamp in the future: 120 s ahead fails, 30 s ahead passes at age 0', async () => {
  await probeFails(probeText({ at: PNOW + 120_000 }), /stamped 120 s in the future/);
  assert.equal((await probeRun(probeText({ at: PNOW + 30_000 }))).result.ageS, 0);
});

test('probe, a missing, non-finite or non-numeric timestamp fails', async () => {
  const text = probeText();
  await probeFails(text.replace(/^mobile_deploy_hub_probe_timestamp_seconds .*$/m, ''), /no mobile_deploy_hub_probe_timestamp_seconds sample/);
  await probeFails(text.replace(/^(mobile_deploy_hub_probe_timestamp_seconds) .*$/m, '$1 NaN'), /has a line that is not a sample/);
  await probeFails(text.replace(/^(mobile_deploy_hub_probe_timestamp_seconds) .*$/m, '$1 +Inf'), /has a line that is not a sample/);
  await probeFails(text.replace(/^(mobile_deploy_hub_probe_timestamp_seconds) .*$/m, '$1 soon'), /has a line that is not a sample/);
});

test('probe, an up 0 file says the last run saw the API down; a missing up sample fails too', async () => {
  await probeFails(probeText({ up: false, status: undefined }), /mobile_deploy_hub_service_up is 0: the last probe run saw the Hub API down.*rerun the smoke after the next fire/);
  await probeFails(probeText().replace(/^mobile_deploy_hub_service_up\{.*$/m, ''), /no mobile_deploy_hub_service_up\{service="hub-api"\} sample/);
});

test('probe, an unbounded label, a host outside the host keys or a kind outside the kinds fails naming it', async () => {
  const text = probeText();
  await probeFails(text.replace('mobile_deploy_hub_signals{host="linux",kind="starving"}', 'mobile_deploy_hub_signals{host="linux",kind="starving",lease_id="l-1"}'), /carries the label lease_id/);
  await probeFails(text.replace('mobile_deploy_hub_peer_unreachable{host="mac"}', 'mobile_deploy_hub_peer_unreachable{host="pixel"}'), /carries host="pixel"/);
  await probeFails(text.replace('kind="away"', 'kind="x"'), /carries kind="x"/);
});

test('probe, a missing or malformed peer sample fails naming the host', async () => {
  const text = probeText();
  await probeFails(text.replace(/^mobile_deploy_hub_peer_unreachable\{host="mac"\} .*$/m, ''), /no mobile_deploy_hub_peer_unreachable\{host="mac"\} sample of 0 or 1/);
  await probeFails(text.replace(/^(mobile_deploy_hub_peer_unreachable\{host="mac"\}) .*$/m, '$1 2'), /sample of 0 or 1 \(it is 2\)/);
  // The serving host has no peer sample of its own: serving 'mac' needs the linux one instead.
  await probeFails(text, /no mobile_deploy_hub_peer_unreachable\{host="linux"\} sample/, { extra: { serving: 'mac' } });
});

test('probe, a missing or malformed signals sample fails naming the pair', async () => {
  const text = probeText();
  await probeFails(text.replace(/^mobile_deploy_hub_signals\{host="mac",kind="retire"\} .*$/m, ''), /no mobile_deploy_hub_signals\{host="mac",kind="retire"\} sample/);
  await probeFails(text.replace(/^(mobile_deploy_hub_signals\{host="linux",kind="pending"\}) .*$/m, '$1 -1'), /is -1, not a non-negative integer/);
  await probeFails(text.replace(/^(mobile_deploy_hub_signals\{host="linux",kind="pending"\}) .*$/m, '$1 1.5'), /is 1.5, not a non-negative integer/);
});

test('probe, a foreign family or a line that is not a sample fails; comments and blank lines are skipped', async () => {
  await probeFails(`${probeText()}mobile_deploy_hub_other 1\n`, /carries the family mobile_deploy_hub_other/);
  await probeFails(`${probeText()}go_goroutines 4\n`, /carries the family go_goroutines/);
  await probeFails(`${probeText()}not a sample line\n`, /has a line that is not a sample: "not a sample line"/);
  await probeFails(`${probeText()}mobile_deploy_hub_signals{host=linux} 1\n`, /has a line that is not a sample/);
  assert.equal((await probeRun(`\n# a comment\n\n${probeText()}\n# trailing\n`)).result.ageS, 30);
});

test('probe, arguments are checked: a ref, a directory, a serving host key', async () => {
  await assert.rejects(probeCheck({ dir: '/x' }), TypeError);
  await assert.rejects(probeCheck({ ref: 'v1', dir: '' }), TypeError);
  await assert.rejects(probeCheck({ ref: 'v1', dir: '/x', serving: 'pixel' }), TypeError);
});

test('probe, a fake fs is honoured: the file is read through it and nothing is written', async () => {
  const text = probeText();
  const calls = [];
  const fs = {
    statSync: path => { calls.push(['stat', path]); return { isFile: () => true, mode: 0o100644 }; },
    readFileSync: path => { calls.push(['read', path]); return text; },
  };
  const result = await probeCheck({ ref: 'v1.2.66', dir: '/fake/dir/', fs, now: () => PNOW });
  assert.equal(result.path, '/fake/dir/mobile-deploy-hub.prom');
  assert.deepEqual(calls, [['stat', '/fake/dir/mobile-deploy-hub.prom'], ['read', '/fake/dir/mobile-deploy-hub.prom']]);
});

test('probe, in the smoke: step 5h runs after capacity and before retire; the OK line is unchanged; a failure retires the phone', async () => {
  const d = probeDir(probeText({ at: 1_000_000 - 5000 }));
  try {
    const w = world();
    const line = await w.run({ probe: true, probeDir: d.dir });
    assert.equal(line, 'HUB_SMOKE_OK v1.2.53 res-smoke-x leasable after 0 ms');
    const at = prefix => w.lines.findIndex(entry => entry.startsWith(prefix));
    assert.ok(at('HUB_SMOKE release:') < at('HUB_SMOKE probe:') && at('HUB_SMOKE probe:') < at('HUB_SMOKE retire:'));
    assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'registry retire', 'lease', 'status'], 'the probe phase takes nothing');
  } finally { d.done(); }
  const empty = probeDir(null);
  try {
    const w = world();
    await assert.rejects(w.run({ probe: true, probeDir: empty.dir }), error => error.step === 'probe' && /^HUB_SMOKE_FAILED probe: .*candybar resume mobile-deploy-hub-health/.test(error.message));
    assert.ok(w.retired, 'the phone is retired');
    assert.ok(w.lines.some(entry => entry.startsWith('HUB_SMOKE_FAILED probe:')));
  } finally { empty.done(); }
});

test('probe: false (the hubSmoke default) is the exact existing call list and reads no file', async () => {
  const w = world();
  await w.run({ probeDir: '/nonexistent/probe-dir' });
  assert.deepEqual(verbs(w), ['registry list', 'registry add', 'lease', 'status', 'release', 'registry retire', 'lease', 'status']);
  assert.ok(!w.lines.some(entry => entry.startsWith('HUB_SMOKE probe:')));
  const bare = world();
  await assert.rejects(bare.run({ probe: 'yes' }), error => error instanceof TypeError && /probe is a boolean/.test(error.message));
  await assert.rejects(bare.run({ probe: 1 }), TypeError);
  assert.deepEqual(bare.log, [], 'nothing was registered');
});

test('the CLI arguments: the probe phase is on by default and --no-probe skips it, with the other flags', () => {
  assert.equal(parseSmokeArgs([]).probe, true);
  assert.equal(parseSmokeArgs(['--no-probe']).probe, false);
  assert.deepEqual(parseSmokeArgs(['--no-probe', '--no-capacity', '--ref', 'v1.2.66']), { hubDevice: 'hub-device', ref: 'v1.2.66', holds: true, stream: true, restart: false, lanes: false, history: false, signals: true, capacity: false, probe: false });
  assert.throws(() => parseSmokeArgs(['--probe']), /\[--no-capacity\] \[--no-probe\] \(unknown: --probe\)/);
});

test('runEntry forwards probe (true by default, false for --no-probe)', async () => {
  const calls = [];
  const seams = { smoke: async options => { calls.push(options); }, makeCli: command => `cli:${command}`, defaultRef: () => 'v-default' };
  assert.equal(await runEntry([], seams), 0);
  assert.equal(await runEntry(['--no-probe'], seams), 0);
  assert.deepEqual(calls.map(({ probe }) => probe), [true, false]);
});
