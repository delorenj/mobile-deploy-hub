// MOBI-60: the enroll consumer's handler against the real enrollment path (enroll.mjs -> claims.registryWrite -> the Hub API's handle()
// over a temp lock dir, as enroll.test.mjs does), with the adb readback and the bus publisher as seams. No port is bound, no adb or bus is
// touched. The last tests hold the replies and facts it builds to Bloodbank's real contract through `bb-emit --check` (nothing published).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bbEmit, emittedIds } from '../ci/lib/announce.mjs';
import { loadDevices } from '../ci/lib/devices.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { ROUTES, handle as api } from '../hub-api/routes.mjs';
import { registryPath } from '../registry/store.mjs';
import * as claims from './claims.mjs';
import { enrollDevice } from './enroll.mjs';
import { replyId } from './enroll-consumer.mjs';
import { COMMAND_MAX_AGE_MS, CONSUMER_CONFIG, DURABLE, ENROLLED, MISMATCH, bloodbankVerifier, EXIT_JOURNAL_CORRUPT, JOURNAL_CORRUPT, SUBJECT, TYPE, factId, fingerprint, handle, oneLine, poisonOf, refusalReason, serve, uuid5 } from './enroll-consumer.mjs';
import { findEnrolled } from './enroll.mjs';
import { verifyAndroidIdentity, verifyDeviceIdentity } from './enroll-validation.mjs';
import { Journal, KEEP_MS } from './enroll-journal.mjs';

hermetic();

const policy = loadPolicy().policy;
const T0 = Date.parse('2026-12-10T12:00:00Z');
const SERIAL = 'QAENROLL001';
const CID = '4f6d8e2a-1b3c-4d5e-8f70-a1b2c3d4e5f6';
const KEY = uuid5(`${TYPE}|android|pixel-lab|${SERIAL}|`);
const CORR = '0b8a6c1e-5d2f-4c3a-9e7b-1f2a3b4c5d6e';

const command = (data = {}, extra = {}) => {
  const payload = { platform: 'android', device_name: 'pixel-lab', model: 'SM-S948U', serial: SERIAL, requested_by: 'holocene', ...data };
  return ({
  specversion: '1.0', id: CID, source: 'urn:33god:service:holocene', type: TYPE, subject: SUBJECT, time: new Date(T0).toISOString(),
  datacontenttype: 'application/json', dataschema: `apicurio://holyfields/${TYPE}/versions/1`, schemaref: `${TYPE}.v1`, correlationid: CORR, causationid: null, producer: 'holocene', service: 'holocene', domain: 'project',
  kind: 'command', command_id: CID, idempotency_key: uuid5(`${TYPE}|${payload.platform}|${payload.device_name}|${payload.serial ?? ''}|${payload.udid ?? ''}`), delivery: 'single_consumer', ordering_key: `device:${payload.device_name}`,
  actor: { type: 'operator', agent_id: 'holocene.operator' }, data: payload,
  ...extra,
  });
};

function scratch({ verify, publishFails = () => false, enrollThrows = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hub-enroll-consumer-'));
  const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_ENROLL_STATE_DIR: join(root, 'state') };
  let clock = T0 + 5000;
  const now = () => clock;
  const apiCtx = { env, policy, routes: ROUTES, now, hostId: 'test-host', devices: structuredClone(loadDevices({})), qaDevices: () => [], log: { out: () => {}, err: () => {} } };
  const writes = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    if (init.method === 'POST') writes.push(JSON.parse(init.body));
    const answer = await api({ method: init.method, url: target.pathname + target.search, body: init.body === undefined ? undefined : JSON.parse(init.body) }, apiCtx);
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.headers });
  };
  const context = { env, policy, qaDevices: () => [], fetchImpl };
  const verified = [];
  const verifySeam = verify ?? (async identity => {
    verified.push(identity);
    return identity.serial === SERIAL
      ? { verified: true, details: { serial: SERIAL, model: 'SM-S948U' }, errors: [] }
      : { verified: false, details: {}, errors: [`serial mismatch: expected ${identity.serial}, detected ${SERIAL}`] };
  });
  const published = [];
  let n = 0;
  const publish = message => {
    if (publishFails(message)) throw new Error('bb-emit --strict refused: NATS connection refused at /home/x/.local/bin/bb-emit');
    n += 1;
    const id = message.id ?? `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    published.push({ ...structuredClone(message), id });
    return { id };
  };
  const logs = [];
  const journal = new Journal({ file: join(root, 'state/journal.json'), now, log: line => logs.push(line) });
  const deps = {
    journal, hostKey: 'linux', now, log: line => logs.push(line), publish, verifyEnvelope: () => ({ ok: true }),
    enroll: (request, seams = {}) => { if (enrollThrows) throw enrollThrows(); return enrollDevice(request, context, { ...seams, verify: verifySeam }); },
    registryWrite: body => claims.registryWrite('add', { body }, context),
    registryList: () => claims.registryList({ audience: 'local' }, context).resources,
  };
  return {
    root, env, deps, published, writes, verified, logs, journal, context,
    tick: ms => { clock += ms; },
    replies: () => published.filter(message => message.type === TYPE),
    facts: () => published.filter(message => message.type !== TYPE),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('MOBI-97: hostport verification composes with independent consumer enrollment', async () => {
  const endpoint = '192.0.2.10:5555';
  const properties = serial => `[ro.serialno]: [${serial}]\n[ro.product.model]: [SM-S948U]\n`;
  const identity = { serial: SERIAL, model: 'SM-S948U' };
  const preliminary = await verifyAndroidIdentity(identity, { transportId: endpoint, wire: {
    devices: async () => [{ id: endpoint, state: 'device' }], shell: async () => properties(SERIAL),
  } });
  assert.equal(preliminary.verified, true);
  const calls = [];
  const run = async (_bin, args, options) => {
    calls.push({ args, timeout: options.timeout });
    if (args[0] === 'devices') return `${endpoint}\tdevice\n192.0.2.11:5555\tdevice\n`;
    if (args[1] === endpoint) return properties(SERIAL);
    if (args[1] === '192.0.2.11:5555') return properties('PRIVATEOTHER');
    throw Error('not found');
  };
  const s = scratch({ verify: requested => verifyDeviceIdentity(requested, { adbPath: 'fake', run }) });
  try {
    assert.equal((await handle(command({ kind: 'tablet' }), s.deps)).why, 'confirmed');
    assert.equal(s.writes.length, 1);
    assert.equal(s.deps.registryList().find(r => r.name === 'pixel-lab').kind, 'tablet');
    assert.deepEqual(calls.map(c => c.timeout), [10000, 1000, 1000, 10000]);
    assert.doesNotMatch(JSON.stringify([s.published, s.logs, s.writes]), /PRIVATEOTHER|192\.0\.2/);
  } finally { s.cleanup(); }
});

test('MOBI-97: endpoint resolution fails closed without leaking unrelated identities', async () => {
  const endpoint = '192.0.2.10:5555';
  const props = (serial, model = 'SM-S948U') => `[ro.serialno]: [${serial}]\n[ro.product.model]: [${model}]\n`;
  for (const mode of ['stale', 'model', 'missing', 'unauthorized', 'error', 'changed', 'ambiguous', 'overflow', 'direct-mismatch', 'direct-error']) {
    let reads = 0;
    const calls = [];
    const run = async (_bin, args, options) => {
      calls.push({ args, timeout: options.timeout });
      if (args[0] === 'devices') {
        if (mode === 'overflow') return Array.from({ length: 9 }, (_, i) => `host${i}:5555\tdevice`).join('\n');
        if (mode.startsWith('direct')) return `${SERIAL}\tdevice\n${endpoint}\tdevice`;
        if (mode === 'unauthorized') return `${endpoint}\tunauthorized`;
        if (mode === 'ambiguous') return `${endpoint}\tdevice\nhost2:5555\tdevice`;
        return `${endpoint}\tdevice`;
      }
      if (mode === 'direct-error' || mode === 'error') throw Error('PRIVATEOTHER');
      if (args[1] === SERIAL) return mode === 'direct-mismatch' ? props('PRIVATEOTHER') : Promise.reject(Error('not found'));
      reads++;
      if (mode === 'stale' || (mode === 'changed' && reads > 1)) return props('PRIVATEOTHER');
      if (mode === 'model') return props(SERIAL, 'WrongModel');
      if (mode === 'missing') return `[ro.serialno]: [${SERIAL}]\n`;
      return props(SERIAL);
    };
    const s = scratch({ verify: requested => verifyDeviceIdentity(requested, { adbPath: 'fake', run }) });
    try {
      assert.equal((await handle(command(), s.deps)).why, 'failed', mode);
      assert.equal(s.writes.length, 0, mode);
      assert.doesNotMatch(JSON.stringify([s.published, s.logs]), /PRIVATEOTHER|192\.0\.2/, mode);
      if (mode === 'direct-mismatch' || mode === 'direct-error') assert.equal(calls.length, 2, mode);
      if (mode === 'overflow') assert.equal(calls.length, 1);
      assert.ok(calls.every(c => c.timeout <= 10000));
    } finally { s.cleanup(); }
  }
});

test('MOBI-97: resolved endpoint requires a fresh serial before exposing readback', async () => {
  const endpoint = '198.51.100.10:5555';
  for (const serialProperty of ['', '[ro.serialno]: []\n', '[ro.serialno]: [   ]\n', '[ro.serialno]: [PRIVATEFOREIGNSERIAL]\n']) {
    let reads = 0;
    const run = async (_bin, args) => {
      if (args[0] === 'devices') return `${endpoint}\tdevice\n`;
      assert.equal(args[1], endpoint);
      return ++reads === 1 ? `[ro.serialno]: [${SERIAL}]\n[ro.product.model]: [SM-S948U]\n`
        : `${serialProperty}[ro.product.model]: [PRIVATEFOREIGNMODEL]\n[ro.product.manufacturer]: [PRIVATEFOREIGNMAKER]\n`;
    };
    const s = scratch({ verify: requested => verifyDeviceIdentity(requested, { adbPath: 'fake', run }) });
    try {
      assert.equal((await handle(command({ kind: 'tablet' }), s.deps)).why, 'failed');
      assert.equal(reads, 2);
      assert.equal(s.writes.length, 0);
      assert.equal(s.replies().at(-1).data.error.code, 'device_unreachable');
      assert.deepEqual(s.facts(), []);
      const journal = readFileSync(join(s.root, 'state/journal.json'), 'utf8');
      assert.doesNotMatch(JSON.stringify([s.replies(), s.facts(), s.logs, s.writes]) + journal, /PRIVATEFOREIGN|198\.51\.100/);
    } finally { s.cleanup(); }
  }
});

test('MOBI-97: a resolved endpoint with matching serial still reports a real model mismatch', async () => {
  const endpoint = '198.51.100.10:5555';
  let reads = 0;
  const run = async (_bin, args) => {
    if (args[0] === 'devices') return `${endpoint}\tdevice\n`;
    reads++;
    return `[ro.serialno]: [${SERIAL}]\n[ro.product.model]: [WrongModel]\n`;
  };
  const s = scratch({ verify: requested => verifyDeviceIdentity(requested, { adbPath: 'fake', run }) });
  try {
    assert.equal((await handle(command(), s.deps)).why, 'failed');
    assert.equal(reads, 2);
    assert.equal(s.writes.length, 0);
    assert.equal(s.replies().at(-1).data.error.code, 'identity_mismatch');
    assert.deepEqual(s.facts().map(f => f.data.mismatches), [[{ field: 'model', expected: 'SM-S948U', observed: 'WrongModel' }]]);
  } finally { s.cleanup(); }
});

test('MOBI-60: a new android device is verified, registered, announced, then confirmed, in that order, and acked', async () => {
  const s = scratch();
  try {
    const answer = await handle(command({ display_name: 'Pixel lab bench', why: 'bench phone' }), s.deps);
    assert.deepEqual(answer, { verdict: 'ack', why: 'confirmed' });
    assert.deepEqual(s.published.map(message => [message.type, message.kind ?? 'event', message.data.state ?? '-']), [
      [TYPE, 'reply', 'pending'], ['bloodbank.project.device.enrolled', 'event', '-'], ['bloodbank.project.device.verified', 'event', '-'], [TYPE, 'reply', 'confirmed'],
    ]);
    for (const message of s.published) {
      assert.equal(message.correlation, CORR, 'every answer carries the command correlation');
      assert.equal(message.causation, CID, 'and is caused by the command');
    }
    const [pending, fact, verified, confirmed] = s.published;
    assert.equal(verified.data.result, 'success');
    assert.deepEqual(Object.keys(pending.data).sort(), ['command_id', 'device_name', 'host', 'idempotency_key', 'state', 'timestamp']);
    assert.equal(fact.data.device_name, 'pixel-lab');
    assert.equal(fact.data.serial, SERIAL);
    assert.match(fact.data.device_id, /^res-pixel-lab/);
    assert.deepEqual({ ...confirmed.data, timestamp: 'x' }, {
      command_id: CID, idempotency_key: KEY, device_name: 'pixel-lab', host: 'linux', state: 'confirmed',
      device_id: fact.data.device_id, already_enrolled: false, event_ids: [fact.id, verified.id], timestamp: 'x',
    });
    assert.equal(s.writes.length, 1);
    assert.deepEqual(s.writes[0].actor, { holder: 'holocene', via: 'control-surface' });
    assert.equal(s.writes[0].display_name, 'Pixel lab bench');
    assert.equal(s.writes[0].why, 'bench phone');
    const record = s.deps.registryList().find(entry => entry.name === 'pixel-lab');
    assert.equal(record.identity.serial, SERIAL);
    const entry = s.journal.get(`correlation:${CORR}`);
    assert.equal(entry.state, 'done');
    assert.equal(entry.reply.published, true);
    assert.equal(Object.hasOwn(entry, 'data'), false, 'the journal keeps no command data');
  } finally { s.cleanup(); }
});

test('MOBI-60: a redelivered command is answered from the journal: nothing runs or publishes again', async () => {
  const s = scratch();
  try {
    await handle(command(), s.deps);
    const before = s.published.length;
    s.tick(COMMAND_MAX_AGE_MS * 2);
    assert.deepEqual(await handle(command(), s.deps), { verdict: 'ack', why: 'confirmed' });
    assert.equal(s.published.length, before);
    assert.equal(s.writes.length, 1);
    assert.equal(s.verified.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-60: a reply the bus refused is naked and published on the next delivery; the fact already out is not sent twice', async () => {
  let refuse = true;
  const s = scratch({ publishFails: message => refuse && message.type === TYPE && message.data.state === 'confirmed' });
  try {
    const first = await handle(command(), s.deps);
    assert.equal(first.verdict, 'nak');
    assert.ok(first.delayMs > 0);
    assert.doesNotMatch(first.why, /\/home/, 'no path reaches a log line');
    assert.equal(s.facts().length, 2);
    refuse = false;
    assert.equal((await handle(command(), s.deps)).verdict, 'ack');
    assert.equal(s.facts().length, 2, 'the facts are not republished');
    assert.deepEqual(s.replies().map(reply => reply.data.state), ['pending', 'confirmed']);
    assert.equal(s.writes.length, 1, 'the Registry is written once');
  } finally { s.cleanup(); }
});

test('MOBI-60: a delivery that stopped after its Registry add is answered from the record its request id names, with no adb call', async () => {
  let phoneHere = true;
  const s = scratch({ verify: async () => (phoneHere ? { verified: true, details: {}, errors: [] } : assert.fail('no adb call once the add is found')) });
  try {
    // The first delivery got as far as the Registry add (request_id = command_id), then the process died before its outcome was recorded,
    // and the phone left before the redelivery.
    s.journal.put(CID, { protocol: 2, command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: new Date(T0 + 1000).toISOString(), state: 'working', pending: true, facts: [], reply: null });
    await enrollDevice({ name: 'pixel-lab', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'holocene', why: 'x', via: 'control-surface', request_id: CID }, s.context);
    phoneHere = false;
    s.tick(COMMAND_MAX_AGE_MS * 2);
    assert.equal((await handle(command(), s.deps)).verdict, 'ack', 'a started command is finished, never answered expired');
    const confirmed = s.replies().at(-1).data;
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.already_enrolled, false);
    assert.deepEqual(s.facts().map(fact => fact.id), [factId(CID, ENROLLED)]);
    assert.equal(s.replies().filter(reply => reply.data.state === 'pending').length, 0, 'pending was already said');
  } finally { s.cleanup(); }
});

test('MOBI-60: another writer enrolling the same phone meanwhile is already_enrolled, never claimed as this command\'s add', async () => {
  const s = scratch();
  try {
    s.journal.put(CID, { protocol: 2, command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: new Date(T0 + 1000).toISOString(), state: 'working', pending: true, facts: [], reply: null });
    s.tick(60_000);
    await enrollDevice({ name: 'pixel-lab', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'tester', why: 'x', via: 'cli' }, s.context);
    await handle(command(), s.deps);
    assert.equal(s.replies().at(-1).data.already_enrolled, true);
    assert.deepEqual(s.facts().map(f => f.type), ['bloodbank.project.device.verified']);
  } finally { s.cleanup(); }
});

test('MOBI-60: a fact that reached the bus before a crash is sent again with the same id; the add asked again makes no second record', async () => {
  let refuse = true;
  const s = scratch({ publishFails: message => refuse && message.type === TYPE && message.data.state === 'confirmed' });
  try {
    await handle(command(), s.deps);
    const [first] = s.facts();
    // The crash: the journal never heard that the fact went out.
    const entry = s.journal.get(`correlation:${CORR}`);
    s.journal.put(`correlation:${CORR}`, { ...entry, facts: entry.facts.map(fact => ({ ...fact, published: false })) });
    refuse = false;
    await handle(command(), s.deps);
    assert.deepEqual(s.facts().filter(f => f.type === ENROLLED).map(fact => fact.id), [first.id, first.id], 'the same id both times');
    assert.equal(first.id, factId(CID, ENROLLED));
    assert.deepEqual(s.replies().at(-1).data.event_ids, [first.id, factId(CID, 'bloodbank.project.device.verified')]);
    const again = await enrollDevice({ name: 'pixel-lab', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'holocene', why: 'x', via: 'control-surface', request_id: CID }, s.context, { verify: async () => ({ verified: true, details: {}, errors: [] }), registryList: () => [] });
    assert.equal(again.resource.id, 'res-pixel-lab', 'the Registry answers the record the request id made');
    assert.equal(s.deps.registryList().filter(record => record.name.startsWith('pixel-lab')).length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-60 review: missing model readback is not verified', async () => {
  const result = await verifyDeviceIdentity({ model: 'SM-S948U', serial: SERIAL }, {
    adbPath: 'fake-adb', run: async () => `[ro.serialno]: [${SERIAL}]\n`,
  });
  assert.equal(result.verified, false);
  assert.ok(result.errors.includes('model readback missing'));
});

test('MOBI-60 review: platform fields are closed and foreign host is not echoed', async () => {
  for (const data of [{ udid: 'IOS-UDID' }, { host: '482915' }]) {
    const s = scratch();
    try {
      await handle(command(data), s.deps);
      assert.equal(s.verified.length, 0);
      assert.doesNotMatch(JSON.stringify(s.published) + readFileSync(join(s.root, 'state/journal.json'), 'utf8'), /482915|IOS-UDID/);
      assert.equal(s.replies().at(-1).data.error.code, data.udid ? 'invalid_request' : 'host_unavailable');
    } finally { s.cleanup(); }
  }
});

test('MOBI-60: late real Registry commit after UNKNOWN stays unresolved, then reconciles without adb', async () => {
  const s = scratch();
  try {
    let queued;
    const actualWrite = s.deps.registryWrite;
    const baseEnroll = s.deps.enroll;
    let checks = 0;
    s.deps.enroll = (request, seams) => {
      checks++;
      return enrollDevice(request, s.context, { ...seams,
        verify: async () => ({ verified: true, details: {}, errors: [] }),
        registryWrite: async body => { queued = structuredClone(body); throw Object.assign(new Error('synthetic timeout'), { code: 'HUB_API_UNKNOWN' }); },
      });
    };
    assert.equal((await handle(command(), s.deps)).verdict, 'nak');
    assert.equal(s.replies().at(-1).data.state, 'pending');
    assert.equal(s.journal.get(`correlation:${CORR}`).awaiting_registry, true);
    const transient = s.deps.registryWrite;
    s.deps.registryWrite = async () => { throw Object.assign(new Error('offline'), { code: 'HUB_API_DOWN' }); };
    assert.equal((await handle(command(), s.deps)).verdict, 'nak');
    assert.deepEqual(s.replies().map(r => r.data.state), ['pending']);
    assert.equal(checks, 1);
    const late = await actualWrite(queued);
    assert.equal(late.status, 201);
    s.deps.registryWrite = transient;
    s.deps.enroll = () => assert.fail('phone may be gone');
    assert.equal((await handle(command(), s.deps)).why, 'confirmed');
    assert.deepEqual(s.facts().map(f => f.type), [ENROLLED, 'bloodbank.project.device.verified']);
    assert.equal(s.deps.registryList().filter(r => r.request_id === CID).length, 1);
    assert.equal(queued.request_id, CID);
    void baseEnroll;
  } finally { s.cleanup(); }
});

test('MOBI-60: legacy in-flight operation without a verified write marker remains unresolved', async () => {
  const s = scratch();
  try {
    s.journal.put(CID, { command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, state: 'working', pending: true, facts: [], reply: null });
    s.deps.enroll = () => assert.fail('legacy unknown must not reverify or issue a contradictory refusal');
    assert.equal((await handle(command(), s.deps)).verdict, 'nak');
    assert.equal(s.journal.get(CID).legacy_uncertain, true);
    assert.equal(s.replies().length, 0);
  } finally { s.cleanup(); }
});

test('MOBI-60: retry of ambiguous add uses the identical body and original request id without another verification', async () => {
  const s = scratch();
  try {
    let original;
    const real = s.deps.registryWrite;
    s.deps.enroll = (request, seams) => enrollDevice(request, s.context, { ...seams,
      verify: async () => ({ verified: true, details: {}, errors: [] }),
      registryWrite: async body => { original = structuredClone(body); throw Object.assign(new Error('timeout'), { code: 'HUB_API_UNKNOWN' }); },
    });
    assert.equal((await handle(command({ why: 'bench' }), s.deps)).verdict, 'nak');
    s.deps.enroll = () => assert.fail('must not reverify');
    s.deps.registryWrite = body => { assert.deepEqual(body, original); return real(body); };
    assert.equal((await handle(command({ why: 'bench' }), s.deps)).why, 'confirmed');
    assert.equal(s.writes.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-60: correlation replays failed outcome for a new command and rejects conflicting content', async () => {
  const s = scratch();
  const next = 'b8f1f7d1-2244-4d22-8a01-112233445566';
  const third = 'b8f1f7d1-2244-4d22-8a01-112233445577';
  try {
    await handle(command({ serial: 'OTHER999' }), s.deps);
    const first = s.replies().at(-1);
    // Distinct ids do not permit a second outcome under the same correlation, even after restart.
    s.deps.journal = new Journal({ file: join(s.root, 'state/journal.json'), now: s.deps.now });
    const secondCommand = command({ serial: 'OTHER999' }, { command_id: next, id: next });
    assert.equal((await handle(secondCommand, s.deps)).why, 'failed');
    const second = s.replies().at(-1);
    assert.deepEqual(second.data.error, first.data.error);
    assert.equal(second.data.command_id, next);
    assert.equal(second.causation, next);
    assert.equal(second.correlation, CORR);
    assert.equal(s.verified.length, 1);
    const conflict = command({ serial: 'OTHER999', model: 'Other' }, { command_id: third, id: third });
    assert.equal((await handle(conflict, s.deps)).why, 'invalid_request');
    assert.equal(s.replies().at(-1).data.error.code, 'invalid_request');
    assert.equal(s.replies().at(-1).causation, third);
    const count = s.replies().length;
    assert.equal((await handle(conflict, s.deps)).why, 'invalid_request');
    assert.equal(s.replies().length, count);
    assert.equal(s.verified.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-60: a second command resumes an ambiguous operation with first request id and its own reply', async () => {
  const s = scratch();
  const other = 'b8f1f7d1-2244-4d22-8a01-112233445566';
  try {
    let original;
    s.deps.enroll = (request, seams) => enrollDevice(request, s.context, { ...seams,
      verify: async () => ({ verified: true, details: {}, errors: [] }),
      registryWrite: async body => { original = structuredClone(body); throw Object.assign(new Error('timeout'), { code: 'HUB_API_UNKNOWN' }); },
    });
    assert.equal((await handle(command(), s.deps)).verdict, 'nak');
    const invalid = command({}, { id: other, command_id: other, time: 'invalid' });
    assert.equal((await handle(invalid, s.deps)).why, 'failed');
    assert.equal(s.replies().at(-1).data.error.code, 'invalid_request');
    assert.equal(s.writes.length, 0);
    const third = 'c8f1f7d1-2244-4d22-8a01-112233445566';
    const write = s.deps.registryWrite;
    s.deps.registryWrite = body => { assert.deepEqual(body, original); return write(body); };
    assert.equal((await handle(command({}, { id: third, command_id: third }), s.deps)).why, 'confirmed');
    assert.equal(s.replies().at(-1).causation, third);
    assert.equal(s.facts()[0].causation, CID);
    assert.equal(s.writes[0].request_id, CID);
    assert.equal((await handle(command(), s.deps)).why, 'confirmed');
    assert.equal(s.replies().at(-1).causation, CID);
    assert.equal(s.writes.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-60: failure verifying an existing resource emits a correlated verified failure', async () => {
  const s = scratch({ verify: async () => ({ verified: false, errors: ['model mismatch: private diagnostics'], details: {} }) });
  try {
    await enrollDevice({ name: 'pixel-lab', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'tester', why: 'x', via: 'cli' }, s.context);
    assert.equal((await handle(command(), s.deps)).why, 'failed');
    const [mismatch, fact] = s.facts();
    assert.equal(mismatch.type, MISMATCH);
    assert.deepEqual(mismatch.data.mismatches, [{ field: 'model', expected: 'SM-S948U', observed: null }], 'nothing reported is null, never the diagnostics');
    assert.equal(mismatch.data.device_id, fact.data.device_id, 'the Registry record involved');
    assert.equal(fact.type, 'bloodbank.project.device.verified');
    assert.equal(fact.data.result, 'failure');
    for (const each of [mismatch, fact]) {
      assert.equal(each.correlation, CORR);
      assert.equal(each.causation, CID);
    }
    assert.deepEqual(s.replies().at(-1).data.event_ids, [mismatch.id, fact.id]);
    assert.doesNotMatch(JSON.stringify(s.published), /private diagnostics/);
  } finally { s.cleanup(); }
});

test('MOBI-60 review: invalid first time is isolated across journal restart and a corrected command enrolls', async () => {
  let fail = true;
  const s = scratch({ publishFails: message => fail && message.data.state === 'failed' });
  const other = 'b8f1f7d1-2244-4d22-8a01-112233445566';
  try {
    assert.equal((await handle(command({}, { time: 'bad' }), s.deps)).verdict, 'nak');
    assert.equal(s.writes.length, 0);
    s.deps.journal = new Journal({ file: join(s.root, 'state/journal.json'), now: s.deps.now });
    fail = false;
    assert.equal((await handle(command({}, { time: 'bad' }), s.deps)).why, 'failed');
    assert.equal((await handle(command({}, { id: other, command_id: other }), s.deps)).why, 'confirmed');
    assert.deepEqual(s.replies().filter(m => m.data.state !== 'pending').map(m => m.data.state), ['failed', 'confirmed']);
    assert.equal(s.writes.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-60 re-review: one command id gets one terminal outcome whichever of its resends carries a broken or corrected time', async () => {
  const s = scratch();
  try {
    // Broken time first: failed invalid_request. The same command resent with a valid time is answered from that record, never run.
    assert.equal((await handle(command({}, { time: 'bad' }), s.deps)).why, 'failed');
    const count = s.replies().length;
    s.deps.journal = new Journal({ file: join(s.root, 'state/journal.json'), now: s.deps.now });
    assert.equal((await handle(command(), s.deps)).verdict, 'ack');
    assert.equal(s.replies().length, count, 'no pending and no second terminal reply');
    assert.deepEqual([s.writes.length, s.verified.length], [0, 0], 'the corrected resend never ran');
  } finally { s.cleanup(); }
  let reads = 0;
  const t = scratch({ verify: async () => { reads += 1; return { verified: false, details: {}, errors: ['device not found'] }; } });
  try {
    // Valid time first: failed device_unreachable. A resend with a broken time is not a second (invalid_request) outcome.
    assert.equal((await handle(command(), t.deps)).why, 'failed');
    const terminal = t.replies().filter(m => m.data.state !== 'pending');
    assert.equal(terminal.length, 1);
    assert.equal((await handle(command({}, { time: 'bad' }), t.deps)).verdict, 'ack');
    assert.deepEqual(t.replies().filter(m => m.data.state !== 'pending').map(m => m.data.error.code), ['device_unreachable']);
    assert.equal(reads, 1, 'the phone was read once');
  } finally { t.cleanup(); }
});

test('MOBI-60 re-review: request-id recovery of a record since retired is not confirmed', async () => {
  const s = scratch({ verify: async () => assert.fail('no adb call once the add is found') });
  try {
    s.journal.put(`correlation:${CORR}`, { protocol: 2, command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: new Date(T0 + 1000).toISOString(), state: 'working', pending: true, awaiting_registry: true, verified_before_write: true, facts: [], reply: null, replies: {}, pending_replies: { [CID]: { data: {}, published: true } } });
    await enrollDevice({ name: 'pixel-lab', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'holocene', why: 'x', via: 'control-surface', request_id: CID }, s.context);
    const list = s.deps.registryList;
    s.deps.registryList = () => list().map(record => (record.request_id === CID ? { ...record, retired_at: '2026-12-10T12:01:00Z' } : record));
    assert.equal((await handle(command(), s.deps)).why, 'failed');
    const { state, error } = s.replies().at(-1).data;
    assert.equal(state, 'failed');
    assert.equal(error.code, 'registry_refused');
    assert.equal(error.retryable, false);
    assert.deepEqual(s.facts(), [], 'no enrolled or verified fact for a retired device');
  } finally { s.cleanup(); }
});

test('MOBI-60 re-review: started is durable before pending reaches the bus, so a crash after pending never expires', async () => {
  let crash = true;
  const s = scratch({ publishFails: message => crash && message.data.state === 'pending' });
  try {
    // The pending publication fails as a crash would leave it: the journal already says started.
    assert.equal((await handle(command(), s.deps)).verdict, 'nak');
    const entry = s.journal.get(`correlation:${CORR}`);
    assert.equal(entry.pending, true);
    assert.equal(entry.state, 'received', 'no Registry write is in flight yet');
    crash = false;
    s.tick(COMMAND_MAX_AGE_MS * 2);
    s.deps.journal = new Journal({ file: join(s.root, 'state/journal.json'), now: s.deps.now });
    assert.equal((await handle(command(), s.deps)).why, 'confirmed', 'a started command finishes, never expired');
    // A journal from before this fix: pending said (pending_replies) but entry.pending never saved.
    const legacy = s.deps.journal.get(`correlation:${CORR}`);
    assert.equal(legacy.state, 'done');
  } finally { s.cleanup(); }
  const t = scratch();
  try {
    t.journal.put(`correlation:${CORR}`, { command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: new Date(T0 + 1000).toISOString(), state: 'received', pending: false, facts: [], reply: null, replies: {}, pending_replies: { [CID]: { data: { state: 'pending' }, published: true } } });
    t.tick(COMMAND_MAX_AGE_MS * 2);
    assert.equal((await handle(command(), t.deps)).why, 'confirmed', 'pending already said counts as started');
  } finally { t.cleanup(); }
});

test('MOBI-60 re-review: an upper-cased resend of a command id is the same command: no second outcome, no second run', async () => {
  let reads = 0;
  const s = scratch({ verify: async () => { reads += 1; return { verified: false, details: {}, errors: ['device not found'] }; } });
  const B = 'b8f1f7d1-2244-4d22-8a01-1122334455aa';
  try {
    assert.equal((await handle(command(), s.deps)).why, 'failed');
    const upper = CID.toUpperCase();
    assert.equal((await handle(command({}, { id: upper, command_id: upper, time: 'bad' }), s.deps)).verdict, 'ack');
    assert.deepEqual(s.replies().filter(m => m.data.state !== 'pending').map(m => m.data.error.code), ['device_unreachable'], 'one terminal outcome');
    // A retry B under the same correlation, then B upper-cased under another correlation: a conflict, never a second run.
    await handle(command({}, { id: B, command_id: B }), s.deps);
    const count = s.replies().length;
    const other = '0b8a6c1e-5d2f-4c3a-9e7b-1f2a3b4c5d70';
    assert.equal((await handle(command({}, { id: B.toUpperCase(), command_id: B.toUpperCase(), correlationid: other }), s.deps)).why, 'command_id reused with another correlation');
    assert.equal(s.replies().length, count);
    assert.equal(reads, 1, 'the phone was read once for the whole correlation');
  } finally { s.cleanup(); }
});

test('MOBI-60 re-review: a legacy record whose pending publication failed is still started, never an uncertain write', async () => {
  let down = true;
  const s = scratch({ publishFails: message => down && message.data.state === 'pending' });
  try {
    s.journal.put(CID, { command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: new Date(T0 + 1000).toISOString(), state: 'received', pending: false, facts: [], reply: null });
    assert.equal((await handle(command(), s.deps)).verdict, 'nak');
    down = false;
    assert.equal((await handle(command(), s.deps)).why, 'confirmed');
    assert.equal(s.writes.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-60 re-review 3: a retired record the add itself answers (request-id replay) is never confirmed', async () => {
  const s = scratch();
  try {
    const retired = { id: 'res-pixel-lab', name: 'pixel-lab', host: 'linux', identity: { model: 'SM-S948U', serial: SERIAL }, request_id: CID, retired_at: '2026-12-10T12:01:00Z' };
    let reads = 0;
    s.deps.registryList = () => { reads += 1; if (reads === 1) throw new Error('registry blip'); return [retired]; };
    s.deps.enroll = async (_request, seams) => { await seams.beforeWrite({}, { verified: true }); return { outcome: 'enrolled', resource: retired, verification: { verified: true } }; };
    assert.equal((await handle(command(), s.deps)).why, 'failed');
    assert.equal(s.replies().at(-1).data.error.code, 'registry_refused');
    assert.deepEqual(s.facts(), []);
  } finally { s.cleanup(); }
});

test('MOBI-60 re-review 3: a retry command with its terminal answer never resumes the shared operation', async () => {
  const s = scratch();
  const B = 'b8f1f7d1-2244-4d22-8a01-1122334455bb';
  try {
    s.journal.put(`correlation:${CORR}`, { protocol: 2, command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: new Date(T0 + 1000).toISOString(), state: 'working', pending: true, awaiting_registry: true, verified_before_write: true, facts: [], reply: null,
      pending_replies: { [CID]: { data: {}, published: true }, [B]: { data: {}, published: true } },
      replies: { [B]: { fingerprint: fingerprint(command()), data: { command_id: B, state: 'failed', error: { code: 'invalid_request', message: 'x', retryable: false } }, published: true } } });
    s.deps.registryWrite = () => assert.fail('a command already answered never writes');
    s.deps.enroll = () => assert.fail('nor enrolls');
    assert.deepEqual(await handle(command({}, { id: B, command_id: B }), s.deps), { verdict: 'ack', why: 'failed' });
    assert.equal(s.replies().length, 0, 'its answer was already published');
    assert.equal(s.journal.get(`correlation:${CORR}`).state, 'working', 'the operation is left to its own command');
  } finally { s.cleanup(); }
});

test('MOBI-60 re-review 3: a broken-time resend of an unfinished first command waits for the original, then is acked', async () => {
  let down = true;
  const s = scratch({ publishFails: message => down && message.data.state === 'pending' });
  try {
    assert.equal((await handle(command(), s.deps)).verdict, 'nak');
    down = false;
    assert.deepEqual((await handle(command({}, { time: 'bad' }), s.deps)), { verdict: 'nak', delayMs: 30_000, why: 'waiting for the original delivery' });
    assert.equal(s.replies().length, 0);
    assert.equal((await handle(command(), s.deps)).why, 'confirmed');
    const count = s.replies().length;
    assert.equal((await handle(command({}, { time: 'bad' }), s.deps)).verdict, 'ack');
    assert.equal(s.replies().length, count, 'no second terminal answer');
  } finally { s.cleanup(); }
});

test('MOBI-60 re-review 3: a journal whose entries are not records is corrupt', () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-enroll-journal-'));
  try {
    const file = join(root, 'journal.json');
    for (const entries of [{ bad: null }, { bad: [] }, { bad: { replies: { x: null } } }, { bad: { pending_replies: 3 } }, { bad: { facts: {} } }]) {
      writeFileSync(file, JSON.stringify({ version: 1, entries }));
      assert.throws(() => new Journal({ file }), error => error.code === JOURNAL_CORRUPT, JSON.stringify(entries));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('MOBI-60 re-review 4: a reply retried after a lost PubAck carries the same id', async () => {
  let lose = true;
  const s = scratch({ verify: async () => ({ verified: false, details: {}, errors: ['device not found'] }) });
  const publish = s.deps.publish;
  // The bus took the terminal reply but its PubAck was lost: the publisher saw a failure.
  s.deps.publish = message => { const ids = publish(message); if (lose && message.data.state === 'failed') { lose = false; throw new Error('no PubAck'); } return ids; };
  try {
    assert.equal((await handle(command(), s.deps)).verdict, 'nak');
    s.deps.journal = new Journal({ file: join(s.root, 'state/journal.json'), now: s.deps.now });
    assert.equal((await handle(command(), s.deps)).why, 'failed');
    const terminal = s.replies().filter(m => m.data.state === 'failed');
    assert.equal(terminal.length, 2);
    // bb-emit derives the id from (command_id, state): the same pair is the same message, which JetStream dedupes.
    assert.deepEqual(terminal[0].data, terminal[1].data, 'the journaled reply is sent again unchanged');
    assert.equal(replyId(terminal[0].data.command_id, terminal[0].data.state), replyId(terminal[1].data.command_id, terminal[1].data.state));
    assert.notEqual(replyId(CID, 'pending'), replyId(CID, 'failed'));
  } finally { s.cleanup(); }
});

test('MOBI-60 re-review: a corrupt journal alerts once, stays fail-closed and exits for RestartPreventExitStatus', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-enroll-corrupt-'));
  try {
    const env = { HOME: root, HUB_ENROLL_STATE_DIR: join(root, 'state'), PATH: process.env.PATH };
    rmSync(env.HUB_ENROLL_STATE_DIR, { recursive: true, force: true });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(env.HUB_ENROLL_STATE_DIR, { recursive: true });
    writeFileSync(join(env.HUB_ENROLL_STATE_DIR, 'journal.json'), '{torn');
    mkdirSync(join(root, '.config/mobile-deploy-hub'), { recursive: true });
    writeFileSync(join(root, '.config/mobile-deploy-hub/host-key'), 'linux\n');
    const alerts = [];
    const logs = [];
    await assert.rejects(serve({ env, log: line => logs.push(line), alert: line => alerts.push(line), connect: () => assert.fail('never connects without its journal') }), error => error.code === JOURNAL_CORRUPT);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /HUB_ENROLL_JOURNAL_CORRUPT .*journal\.json.*A corrupt journal/);
    assert.deepEqual(logs, alerts);
    assert.equal(readFileSync(join(env.HUB_ENROLL_STATE_DIR, 'journal.json'), 'utf8'), '{torn', 'the evidence is left in place');
    const unit = readFileSync(new URL('../hosts/units/mobile-deploy-hub-enroll.service', import.meta.url), 'utf8');
    assert.match(unit, new RegExp(`^RestartPreventExitStatus=${EXIT_JOURNAL_CORRUPT}$`, 'm'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('MOBI-60 review: an existing stale model does not earn a success fact or a Registry mutation', async () => {
  const s = scratch({ verify: async identity => ({ verified: true, details: { model: identity.model, serial: identity.serial }, errors: [] }) });
  try {
    await enrollDevice({ name: 'pixel-lab', identity: { model: 'OldModel', serial: SERIAL }, host: 'linux', holder: 'tester', why: 'x', via: 'cli' }, s.context);
    const before = structuredClone(s.deps.registryList().find(r => r.name === 'pixel-lab'));
    const count = s.writes.length;
    assert.equal((await handle(command({ model: 'NewModel' }), s.deps)).why, 'failed');
    assert.equal(s.replies().at(-1).data.error.code, 'identity_mismatch');
    assert.deepEqual(s.deps.registryList().find(r => r.name === 'pixel-lab'), before);
    assert.equal(s.writes.length, count);
    assert.deepEqual(s.facts().map(f => [f.type, f.data.result]), [[MISMATCH, undefined], ['bloodbank.project.device.verified', 'failure']]);
    const [mismatch] = s.facts();
    assert.deepEqual({ ...mismatch.data, timestamp: 'x' }, {
      device_name: 'pixel-lab', timestamp: 'x', command_id: CID, against: 'registry', device_id: before.id, host: 'linux',
      mismatches: [{ field: 'model', expected: 'NewModel', observed: 'OldModel' }],
    });
    for (const fact of s.facts()) {
      assert.equal(fact.correlation, CORR);
      assert.equal(fact.causation, CID);
    }
  } finally { s.cleanup(); }
});

test('MOBI-60: uuid5 matches Python\'s uuid5 over the URL namespace', () => {
  // python3 -c 'import uuid; print(uuid.uuid5(uuid.NAMESPACE_URL, "bloodbank.project.device.enroll|reply|x|pending"))'
  assert.equal(uuid5('bloodbank.project.device.enroll|reply|x|pending'), '7275af40-d8c7-55ea-9545-7d2c745119bd');
});

test('MOBI-60: a retired record is not an enrollment', () => {
  const live = { id: 'res-a', name: 'a', identity: { serial: 'S1' } };
  assert.equal(findEnrolled({ name: 'a', identity: { serial: 'S1' } }, [live]), live);
  assert.equal(findEnrolled({ name: 'a', identity: { serial: 'S1' } }, [{ ...live, retired_at: '2026-12-01T00:00:00Z' }]), undefined);
  assert.equal(findEnrolled({ name: 'a', identity: { serial: 'S1' } }, [{ ...live, seed_missing: true }]), undefined);
});

test('MOBI-60: the same name and identity already enrolled is confirmed with already_enrolled and no fact', async () => {
  const s = scratch();
  try {
    await enrollDevice({ name: 'pixel-lab', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'tester', why: 'x', via: 'cli' }, s.context);
    await handle(command(), s.deps);
    const confirmed = s.replies().at(-1).data;
    assert.equal(confirmed.already_enrolled, true);
    assert.deepEqual(confirmed.event_ids, [s.facts()[0].id]);
    assert.deepEqual(s.facts().map(f => f.type), ['bloodbank.project.device.verified']);
  } finally { s.cleanup(); }
});

test('MOBI-60: a phone that reads back as another is failed identity_mismatch before anything is written, with a correlated mismatch fact', async () => {
  const s = scratch();
  try {
    await handle(command({ serial: 'OTHER999' }), s.deps);
    const failed = s.replies().at(-1).data;
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.error, { code: 'identity_mismatch', message: 'device identity did not match', retryable: false });
    assert.equal(s.writes.length, 0);
    const [mismatch, ...rest] = s.facts();
    assert.deepEqual(rest, []);
    assert.equal(mismatch.type, MISMATCH);
    assert.equal(mismatch.id, factId(CID, MISMATCH));
    assert.equal(mismatch.correlation, CORR, 'the command correlation');
    assert.equal(mismatch.causation, CID, 'caused by the command');
    assert.deepEqual({ ...mismatch.data, timestamp: 'x' }, {
      device_name: 'pixel-lab', timestamp: 'x', command_id: CID, against: 'device', host: 'linux',
      mismatches: [{ field: 'serial', expected: 'OTHER999', observed: SERIAL }],
    });
    assert.deepEqual(failed.event_ids, [mismatch.id]);
  } finally { s.cleanup(); }
});

test('MOBI-60: a phone adb cannot read is device_unreachable and retryable; the error is one line with no path', async () => {
  const s = scratch({ verify: async () => ({ verified: false, details: {}, errors: ['device verification failed: /usr/bin/adb: device \'QAENROLL001\' not found\nmore stderr'] }) });
  try {
    await handle(command(), s.deps);
    const { error } = s.replies().at(-1).data;
    assert.equal(error.code, 'device_unreachable');
    assert.equal(error.retryable, true);
    assert.equal(error.message, 'device identity could not be read');
  } finally { s.cleanup(); }
});

test('MOBI-60: iOS and another host are unavailable before any adb call or Registry read; nothing says pending', async () => {
  for (const [data, code] of [[{ platform: 'ios', serial: undefined, udid: '00008110-001A2B3C4D5E' }, 'platform_unavailable'], [{ host: 'mac' }, 'host_unavailable']]) {
    const s = scratch();
    try {
      s.deps.registryList = () => assert.fail('the Registry is not read');
      await handle(JSON.parse(JSON.stringify(command(data))), s.deps);
      assert.deepEqual(s.replies().map(reply => [reply.data.state, reply.data.error.code, reply.data.error.retryable]), [['unavailable', code, false]]);
      assert.equal(s.verified.length, 0);
      assert.equal(s.writes.length, 0);
    } finally { s.cleanup(); }
  }
});

test('MOBI-60: a command older than the staleness bound is failed expired (retryable) and not run', async () => {
  const s = scratch();
  try {
    s.tick(COMMAND_MAX_AGE_MS + 1000);
    await handle(command(), s.deps);
    const { state, error } = s.replies().at(-1).data;
    assert.equal(state, 'failed');
    assert.equal(error.code, 'expired');
    assert.equal(error.retryable, true);
    assert.equal(s.verified.length, 0);
    assert.equal(s.writes.length, 0);
    assert.equal(COMMAND_MAX_AGE_MS, 900_000, 'the bound bloodbank streams.json declares');
  } finally { s.cleanup(); }
});

test('MOBI-60: a pairing code (or any field outside the contract) is refused and never written down', async () => {
  const s = scratch();
  try {
    await handle(command({ pairing_code: '482915' }), s.deps);
    const { error } = s.replies().at(-1).data;
    assert.equal(error.code, 'invalid_request');
    assert.doesNotMatch(JSON.stringify(s.published), /482915/);
    assert.doesNotMatch(readFileSync(join(s.root, 'state/journal.json'), 'utf8'), /482915|pairing/);
    assert.doesNotMatch(s.logs.join('\n'), /482915/);
    assert.equal(s.verified.length, 0);
  } finally { s.cleanup(); }
});

test('MOBI-60: a serial a live device already has is failed registry_collision with a collision fact naming that device', async () => {
  const s = scratch();
  try {
    await enrollDevice({ name: 'old-pixel', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'tester', why: 'x', via: 'cli' }, s.context);
    await handle(command(), s.deps);
    const [fact] = s.facts();
    assert.equal(fact.type, 'bloodbank.project.device.collision');
    assert.deepEqual(fact.data.collisions, [{ type: 'serial', value: SERIAL, existing_device_id: 'res-old-pixel', existing_device_name: 'old-pixel', severity: 'conflict' }]);
    const failed = s.replies().at(-1).data;
    assert.equal(failed.error.code, 'registry_collision');
    assert.equal(failed.error.retryable, false);
    assert.deepEqual(failed.event_ids, [fact.id]);
  } finally { s.cleanup(); }
});

test('MOBI-60: a Hub API that does not answer is registry_unavailable and retryable; one whose add landed anyway is confirmed', async () => {
  const down = scratch({ enrollThrows: () => Object.assign(new Error('the Hub API is down'), { code: 'HUB_API_DOWN' }) });
  try {
    await handle(command(), down.deps);
    assert.deepEqual(down.replies().at(-1).data.error, { code: 'registry_unavailable', message: 'the Registry did not answer (HUB_API_DOWN)', retryable: true });
  } finally { down.cleanup(); }
  const unknown = scratch();
  try {
    unknown.deps.enroll = async request => {
      await enrollDevice(request, unknown.context, { verify: async () => ({ verified: true, details: {}, errors: [] }) });
      throw Object.assign(new Error('the write may have applied'), { code: 'HUB_API_UNKNOWN' });
    };
    assert.equal((await handle(command(), unknown.deps)).verdict, 'nak');
    assert.equal((await handle(command(), unknown.deps)).verdict, 'ack');
    const confirmed = unknown.replies().at(-1).data;
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.already_enrolled, false);
    assert.equal(unknown.facts().length, 1);
  } finally { unknown.cleanup(); }
});

test('MOBI-60: a message that cannot be answered is terminated; a reused command_id with other content changes nothing', async () => {
  assert.match(poisonOf(null), /not a JSON object/);
  assert.match(poisonOf({ ...command(), command_id: undefined }), /command_id/);
  assert.match(poisonOf({ ...command(), type: 'bloodbank.project.device.enrolled' }), /is not a bloodbank\.project\.device\.enroll command/);
  assert.match(poisonOf(command({ device_name: 'has space' })), /device_name/);
  const s = scratch();
  try {
    assert.deepEqual(await handle({ ...command(), command_id: 'nope' }, s.deps), { verdict: 'term', why: 'command_id is not a uuid' });
    await handle(command(), s.deps);
    const before = s.published.length;
    assert.deepEqual(await handle(command({ serial: 'OTHER999' }), s.deps), { verdict: 'ack', why: 'command_id reused with other content' });
    assert.equal(s.published.length, before);
    assert.ok(s.logs.some(line => line.startsWith(`HUB_ENROLL_CONFLICT ${CID}`)));
  } finally { s.cleanup(); }
});

test('MOBI-60: the fingerprint ignores the envelope time and sees the data', () => {
  assert.equal(fingerprint(command()), fingerprint({ ...command(), time: '2026-12-10T13:00:00Z' }));
  assert.notEqual(fingerprint(command()), fingerprint(command({ why: 'other' })));
  assert.equal(oneLine('first\nsecond'), 'first');
  assert.equal(oneLine('at /home/x/y.mjs:3 (/tmp/z)'), 'at <path> (<path>)');
});

test('MOBI-60: the durable pulls only the enroll subject, one at a time, with explicit acks', () => {
  assert.equal(DURABLE, 'mobile-deploy-hub-enroll');
  assert.equal(CONSUMER_CONFIG.filter_subject, 'bloodbank.cmd.project.device.enroll');
  assert.equal(CONSUMER_CONFIG.max_ack_pending, 1);
  assert.equal(CONSUMER_CONFIG.max_deliver, -1, 'retries have no delivery-count limit while the command remains in the stream');
});

test('MOBI-60 journal: a corrupt journal fails closed; finished records age out', () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-enroll-journal-'));
  try {
    const file = join(root, 'journal.json');
    writeFileSync(file, '{not json');
    let clock = T0;
    assert.throws(() => new Journal({ file, now: () => clock }), /HUB_ENROLL_JOURNAL_CORRUPT/);
    assert.equal(readFileSync(file, 'utf8'), '{not json');
    rmSync(file);
    const journal = new Journal({ file, now: () => clock });
    journal.put('done-one', { state: 'done', reply: { published: true } });
    journal.put('open-one', { state: 'working', reply: null });
    clock += KEEP_MS + 1;
    journal.put('fresh', { state: 'received', reply: null });
    assert.equal(journal.get('done-one'), null);
    assert.equal(journal.get('open-one').state, 'working', 'an unfinished record is never dropped');
    const reread = new Journal({ file, now: () => clock });
    assert.deepEqual(Object.keys(reread.entries()).sort(), ['fresh', 'open-one']);
    assert.equal(existsSync(`${file}.part`), false);
    const many = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [String(i), { state: 'done', reply: { published: true }, updated_at: new Date(clock).toISOString() }]));
    writeFileSync(file, JSON.stringify({ version: 1, entries: many }));
    const large = new Journal({ file, now: () => clock });
    large.put('new', { state: 'received' });
    assert.equal(Object.keys(large.entries()).length, 2002, 'no count-based eviction during retention');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// MOBI-60 return (2026-12-10 15:48): Bloodbank-invalid commands are rejected before anything is recorded, an invalid first command never
// holds its correlation, and a corrected command under that correlation is acted on.
const OTHER = 'b8f1f7d1-2244-4d22-8a01-112233445566';
const corrected = (data = {}) => command(data, { id: OTHER, command_id: OTHER });

test('MOBI-60 return: a Bloodbank-invalid command is refused before registration and a corrected one under its correlation enrolls', async () => {
  const s = scratch();
  try {
    const checked = [];
    s.deps.verifyEnvelope = envelope => { checked.push(envelope.command_id); return envelope.command_id === CID ? { ok: false, reason: "envelope failed JSON Schema validation against device.enroll.json at traceparent: 'bad' does not match" } : { ok: true }; };
    assert.deepEqual(await handle(command(), s.deps), { verdict: 'ack', why: 'failed' });
    const refused = s.replies().at(-1).data;
    assert.deepEqual(refused.error, { code: 'invalid_request', message: 'Bloodbank refused the command: the JSON Schema refused traceparent', retryable: false });
    assert.equal(s.replies().length, 1, 'no pending: nothing started');
    assert.equal(s.verified.length, 0, 'no adb read');
    assert.equal(s.writes.length, 0, 'no Registry write');
    assert.equal(s.journal.get(`correlation:${CORR}`), null, 'the invalid command never claims its correlation');
    assert.equal(s.journal.get(`invalid:${CID}`).outcome.error.code, 'invalid_request');
    assert.doesNotMatch(JSON.stringify(s.published), /'bad'/, 'no command value is echoed');

    assert.deepEqual(await handle(corrected(), s.deps), { verdict: 'ack', why: 'confirmed' });
    assert.equal(s.writes.length, 1);
    const confirmed = s.replies().at(-1).data;
    assert.equal(confirmed.command_id, OTHER);
    assert.equal(s.journal.get(`correlation:${CORR}`).command_id, OTHER);

    const before = s.published.length;
    assert.deepEqual(await handle(command(), s.deps), { verdict: 'ack', why: 'failed' }, 'the invalid command keeps its one answer');
    assert.equal(s.published.length, before);
    assert.equal(s.writes.length, 1);
    assert.deepEqual(checked, [CID, OTHER, CID]);
  } finally { s.cleanup(); }
});

test('MOBI-60 return: a command outside this consumer\'s rules no longer blocks the corrected command under its correlation', async () => {
  const s = scratch();
  try {
    await handle(command({ pairing_code: '482915' }), s.deps);
    assert.equal(s.replies().at(-1).data.error.code, 'invalid_request');
    assert.equal(s.journal.get(`correlation:${CORR}`), null);
    assert.deepEqual(await handle(corrected(), s.deps), { verdict: 'ack', why: 'confirmed' });
    assert.equal(s.facts().filter(fact => fact.type === ENROLLED).length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-60 return: an expired first command never started, so a fresh resend under its correlation enrolls', async () => {
  const s = scratch();
  try {
    s.tick(COMMAND_MAX_AGE_MS + 1000);
    await handle(command(), s.deps);
    assert.equal(s.replies().at(-1).data.error.code, 'expired');
    const fresh = command({}, { id: OTHER, command_id: OTHER, time: new Date(T0 + COMMAND_MAX_AGE_MS + 2000).toISOString() });
    assert.deepEqual(await handle(fresh, s.deps), { verdict: 'ack', why: 'confirmed' }, 'retryable: true means a resend can act');
    assert.equal(s.writes.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-60 return: a correlation an earlier release recorded with a refusal is released to a corrected command', async () => {
  const s = scratch();
  try {
    // What v1.2.87 wrote for an invalid first command: the refusal under the correlation itself.
    s.journal.put(`correlation:${CORR}`, {
      command_id: CID, fingerprint: fingerprint(command({ pairing_code: '1' })), device_name: 'pixel-lab', correlation: CORR, received_at: new Date(T0).toISOString(),
      state: 'done', pending: false, facts: [], reply: null,
      outcome: { state: 'failed', error: { code: 'invalid_request', message: 'data carries field(s) outside the contract (1); the payload is closed', retryable: false }, timestamp: new Date(T0).toISOString() },
      replies: { [CID]: { fingerprint: fingerprint(command({ pairing_code: '1' })), data: { command_id: CID, state: 'failed', error: { code: 'invalid_request', message: 'data carries field(s) outside the contract (1); the payload is closed', retryable: false } }, published: true } },
    });
    assert.deepEqual(await handle(corrected(), s.deps), { verdict: 'ack', why: 'confirmed' });
    assert.ok(s.logs.some(line => line.startsWith(`HUB_ENROLL_RELEASED ${CID}`)));
    assert.equal(s.journal.get(`invalid:${CID}`).outcome.error.code, 'invalid_request', 'the old answer is kept under its own command id');
    const before = s.published.length;
    assert.deepEqual(await handle(command({ pairing_code: '1' }), s.deps), { verdict: 'ack', why: 'failed' });
    assert.equal(s.published.length, before, 'its command is still answered from its record, never run');
  } finally { s.cleanup(); }
});

test('MOBI-60 return: a command Bloodbank cannot check waits in the stream and nothing is recorded', async () => {
  const s = scratch();
  try {
    s.deps.verifyEnvelope = () => { throw new Error('bb is not installed at /home/x/.local/bin/bb'); };
    assert.deepEqual(await handle(command(), s.deps), { verdict: 'nak', delayMs: 30_000, why: 'Bloodbank could not check the command' });
    assert.deepEqual(s.published, []);
    assert.deepEqual(s.journal.entries(), {});
    assert.ok(s.logs.some(line => line === `HUB_ENROLL_VALIDATOR ${CID}: bb is not installed at <path>`));
    delete s.deps.verifyEnvelope;
    assert.equal((await handle(command(), s.deps)).verdict, 'nak', 'no verifier wired is no check, never a pass');
  } finally { s.cleanup(); }
});

const BB = process.env.HUB_TEST_BB ?? join(process.env.HOME ?? '', 'code/33GOD/bloodbank/bin/bb');
test('MOBI-60 return: the real Bloodbank check refuses what the consumer\'s own rules miss, end to end', { skip: !existsSync(BB) && 'no bloodbank checkout' }, async () => {
  const verify = bloodbankVerifier({ env: { PATH: process.env.PATH, HUB_BB: BB } });
  assert.deepEqual(verify(command()), { ok: true });
  const badTrace = verify(command({}, { traceparent: 'bad' }));
  assert.equal(badTrace.ok, false);
  assert.match(badTrace.reason, /traceparent/);
  assert.equal(verify(command({ pairing_code: '1' })).ok, false);
  assert.throws(() => bloodbankVerifier({ env: { HUB_BB: '/nonexistent/bb' } })(command()), /bb is not installed/);
  const s = scratch();
  try {
    s.deps.verifyEnvelope = verify;
    assert.deepEqual(await handle(command({}, { traceparent: 'bad' }), s.deps), { verdict: 'ack', why: 'failed' });
    assert.equal(s.replies().at(-1).data.error.message, 'Bloodbank refused the command: the JSON Schema refused traceparent');
    assert.equal(s.writes.length + s.verified.length, 0);
    assert.deepEqual(await handle(corrected(), s.deps), { verdict: 'ack', why: 'confirmed' });
  } finally { s.cleanup(); }
});

// MOBI-60 return review (2026-12-10): seven confirmed findings, one regression each.
test('MOBI-60 return review: an in-flight command a stricter check now refuses still finishes its Registry write', async () => {
  const s = scratch({ verify: async () => assert.fail('no adb read: the write was already verified') });
  try {
    s.journal.put(`correlation:${CORR}`, { protocol: 2, command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: new Date(T0 + 1000).toISOString(), state: 'working', pending: true, awaiting_registry: true, verified_before_write: true, facts: [], reply: null, replies: {}, pending_replies: { [CID]: { data: {}, published: true } } });
    s.deps.verifyEnvelope = () => ({ ok: false, reason: "envelope failed JSON Schema validation against device.enroll.json at traceparent: 'bad' does not match" });
    assert.deepEqual(await handle(command(), s.deps), { verdict: 'ack', why: 'confirmed' });
    assert.equal(s.writes.length, 1, 'the journaled add is repeated once, never stranded');
    assert.ok(s.logs.some(line => line.startsWith(`HUB_ENROLL_ACCEPTED_EARLIER ${CID}`)));
  } finally { s.cleanup(); }
});

test('MOBI-60 return review: a retry that joined an unresolved operation is never refused by a stricter check', async () => {
  const s = scratch();
  try {
    s.journal.put(`correlation:${CORR}`, { protocol: 2, command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: new Date(T0 + 1000).toISOString(), state: 'working', pending: true, awaiting_registry: true, verified_before_write: true, facts: [], reply: null, replies: {},
      pending_replies: { [CID]: { data: {}, published: true }, [OTHER]: { data: { command_id: OTHER, state: 'pending' }, published: true } } });
    s.deps.registryWrite = async () => { throw Object.assign(new Error('down'), { code: 'HUB_API_DOWN' }); };
    s.deps.verifyEnvelope = envelope => (envelope.command_id === OTHER ? { ok: false, reason: "envelope failed JSON Schema validation against device.enroll.json at traceparent: 'bad'" } : { ok: true });
    assert.equal((await handle(corrected(), s.deps)).verdict, 'nak', 'it waits with its operation');
    assert.deepEqual(s.replies(), [], 'no terminal refusal beside an unresolved write');
  } finally { s.cleanup(); }
});

test('MOBI-60 return review: a correlation is released only when every record under it is a refusal', async () => {
  const THIRD = 'b8f1f7d1-2244-4d22-8a01-112233445577';
  const s = scratch();
  try {
    const at = new Date(T0).toISOString();
    s.journal.put(CID, { command_id: CID, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: at, state: 'done', pending: false, facts: [], reply: null, replies: {},
      outcome: { state: 'failed', error: { code: 'expired', message: 'x', retryable: true }, timestamp: at } });
    s.journal.put(THIRD, { command_id: THIRD, fingerprint: fingerprint(command({ model: 'Other' })), device_name: 'pixel-lab', correlation: CORR, received_at: at, state: 'working', pending: true, awaiting_registry: true, facts: [], reply: null, replies: {} });
    await handle(corrected(), s.deps);
    assert.ok(!s.logs.some(line => line.startsWith('HUB_ENROLL_RELEASED')), 'a started legacy operation keeps the correlation');
    assert.equal(s.writes.length + s.verified.length, 0, 'no second operation starts beside it');
    assert.notEqual(s.journal.get(CID), null);
  } finally { s.cleanup(); }
});

const BB_HERE = process.env.HUB_TEST_BB ?? join(process.env.HOME ?? '', 'code/33GOD/bloodbank/bin/bb');
test('MOBI-60 legacy ownership: a refused record never hides the accepted operation in either insertion order', async () => {
  const FIRST = 'c8f1f7d1-2244-4d22-8a01-112233445566';
  for (const reverse of [false, true]) {
    const s = scratch();
    try {
      const at = new Date(T0).toISOString();
      const refused = { command_id: CID, fingerprint: fingerprint(command({ model: 'Other' })), device_name: 'pixel-lab', correlation: CORR, received_at: at, state: 'done', pending: false, facts: [], reply: null,
        replies: { [CID]: { fingerprint: fingerprint(command({ model: 'Other' })), data: { state: 'failed', error: { code: 'expired' } }, published: true } },
        outcome: { state: 'failed', error: { code: 'expired', message: 'old', retryable: true }, timestamp: at } };
      const started = { protocol: 2, command_id: FIRST, fingerprint: fingerprint(command()), device_name: 'pixel-lab', correlation: CORR, received_at: at, state: 'working', pending: true, awaiting_registry: true, verified_before_write: true, facts: [], reply: null, replies: {}, pending_replies: { [FIRST]: { data: {}, published: true } } };
      const records = [[CID, refused], [FIRST, started]];
      if (reverse) records.reverse();
      for (const [key, value] of records) s.journal.put(key, value);
      assert.deepEqual(await handle(corrected(), s.deps), { verdict: 'ack', why: 'confirmed' });
      assert.equal(s.writes.length, 1);
      assert.equal(s.writes[0].request_id, FIRST);
      assert.equal(s.verified.length, 0, 'the verified operation resumes without another device read');
      assert.equal(s.replies().at(-1).data.command_id, OTHER);
      assert.equal(s.replies().at(-1).data.state, 'confirmed');
      assert.equal(s.journal.get(CID).outcome.error.code, 'expired');
      assert.deepEqual(await handle(command({ model: 'Other' }), s.deps), { verdict: 'ack', why: 'failed' });
      assert.equal(s.writes.length, 1);
    } finally { s.cleanup(); }
  }
});

test('MOBI-60 legacy ownership: distinct accepted operations fail closed regardless of matching fingerprint', async () => {
  const FIRST = 'c8f1f7d1-2244-4d22-8a01-112233445566';
  const SECOND = 'b8f1f7d1-2244-4d22-8a01-112233445577';
  for (const sameFingerprint of [false, true]) for (const reverse of [false, true]) {
    const s = scratch();
    try {
      const at = new Date(T0).toISOString();
      const working = (id, payload) => ({ protocol: 2, command_id: id, fingerprint: fingerprint(payload), device_name: 'pixel-lab', correlation: CORR, received_at: at, state: 'working', pending: true, awaiting_registry: true, verified_before_write: true, facts: [], reply: null, replies: {}, pending_replies: { [id]: { data: {}, published: true } } });
      const records = [[`correlation:${CORR}`, working(FIRST, command())], [SECOND, working(SECOND, command(sameFingerprint ? {} : { model: 'Other' }))]];
      if (reverse) records.reverse();
      for (const [key, value] of records) s.journal.put(key, value);
      const before = s.journal.entries();
      assert.equal((await handle(corrected(), s.deps)).verdict, 'nak');
      assert.equal((await handle(command({}, { id: FIRST, command_id: FIRST }), s.deps)).verdict, 'nak');
      assert.deepEqual(s.journal.entries(), before);
      assert.deepEqual(s.published, []);
      assert.equal(s.writes.length + s.verified.length, 0);
    } finally { s.cleanup(); }
  }
});

test('MOBI-60 return review: a missing registered schema is "cannot check", so the command waits', { skip: !existsSync(BB_HERE) && 'no bloodbank checkout' }, async () => {
  const verify = bloodbankVerifier({ env: { PATH: process.env.PATH, HUB_BB: BB_HERE, BLOODBANK_SCHEMAS_DIR: '/nonexistent-bloodbank-schemas' } });
  assert.throws(() => verify(command()), /could not check/);
  const s = scratch();
  try {
    s.deps.verifyEnvelope = verify;
    assert.equal((await handle(command(), s.deps)).verdict, 'nak');
    assert.deepEqual(s.published, []);
  } finally { s.cleanup(); }
});

test('MOBI-60 return review: a refusal never carries the command\'s keys or values', { skip: !existsSync(BB_HERE) && 'no bloodbank checkout' }, async () => {
  assert.equal(refusalReason('envelope failed JSON Schema validation against device.enroll.json at data/482915: Additional properties'), 'the JSON Schema refused data/…');
  assert.equal(refusalReason("project data.482915 contains an absolute filesystem path ('/tmp/')"), 'a value carries an absolute filesystem path');
  const verify = bloodbankVerifier({ env: { PATH: process.env.PATH, HUB_BB: BB_HERE } });
  const s = scratch();
  try {
    s.deps.verifyEnvelope = verify;
    await handle(command({ 482915: '/tmp/x' }), s.deps);
    const text = JSON.stringify([s.published, s.journal.entries(), s.logs]);
    assert.doesNotMatch(text, /482915|\/tmp\/x/);
    assert.equal(s.replies().at(-1).data.error.code, 'invalid_request');
  } finally { s.cleanup(); }
});

test('MOBI-60 return review: a phone that reports no model is a mismatch with a correlated fact (observed null)', async () => {
  const s = scratch({ verify: async () => ({ verified: false, details: { serial: SERIAL, model: null }, errors: ['model readback missing'] }) });
  try {
    await handle(command(), s.deps);
    const reply = s.replies().at(-1).data;
    assert.equal(reply.error.code, 'identity_mismatch');
    const [fact] = s.facts();
    assert.equal(fact.type, MISMATCH);
    assert.deepEqual(fact.data.mismatches, [{ field: 'model', expected: 'SM-S948U', observed: null }]);
    assert.deepEqual(reply.event_ids, [fact.id]);
  } finally { s.cleanup(); }
});

test('MOBI-60 return review: an adb failure that says "mismatch" is unreachable, not an identity mismatch', async () => {
  const s = scratch({ verify: async () => ({ verified: false, details: {}, errors: ['device verification failed: adb server version mismatch'] }) });
  try {
    await handle(command(), s.deps);
    const { error } = s.replies().at(-1).data;
    assert.equal(error.code, 'device_unreachable');
    assert.equal(error.retryable, true);
    assert.deepEqual(s.facts(), []);
  } finally { s.cleanup(); }
});

test('MOBI-60 return review: a readback carrying a path is published without it', async () => {
  const s = scratch({ verify: async () => ({ verified: false, details: { serial: SERIAL, model: '[/home/example] ~/x' }, errors: ['model mismatch: expected SM-S948U, detected [/home/example] ~/x'] }) });
  try {
    await handle(command(), s.deps);
    const [fact] = s.facts();
    assert.equal(fact.data.mismatches[0].observed, '[<path>] <path>');
    assert.doesNotMatch(JSON.stringify(s.published), /\/home\/|~\//);
  } finally { s.cleanup(); }
});

// The contract itself: what the consumer publishes must pass Bloodbank's bb-emit --check (schema + stdlib contract). Skipped where no
// bloodbank checkout is present (a CI runner without one).
const BB_EMIT = process.env.HUB_TEST_BB_EMIT ?? join(process.env.HOME ?? '', 'code/33GOD/bloodbank/bin/bb-emit');
test('MOBI-60 contract: every reply and fact the consumer builds passes bb-emit --check', { skip: !existsSync(BB_EMIT) && 'no bloodbank checkout' }, async () => {
  const cases = [
    ['confirmed new', s => handle(command(), s.deps)],
    ['already', async s => { await enrollDevice({ name: 'pixel-lab', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'tester', why: 'x', via: 'cli' }, s.context); await handle(command(), s.deps); }],
    ['mismatch', s => handle(command({ serial: 'OTHER999' }), s.deps)],
    ['verified failure', async s => { await enrollDevice({ name: 'pixel-lab', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'tester', why: 'x', via: 'cli' }, s.context); s.deps.enroll = (r, seams) => enrollDevice(r, s.context, { ...seams, verify: async () => ({ verified: false, details: {}, errors: ['model mismatch'] }) }); await handle(command(), s.deps); }],
    ['correlation replay', async s => { const other = 'b8f1f7d1-2244-4d22-8a01-112233445566'; const third = 'b8f1f7d1-2244-4d22-8a01-112233445577'; await handle(command({ serial: 'OTHER999' }), s.deps); await handle(command({ serial: 'OTHER999' }, { id: other, command_id: other }), s.deps); await handle(command({ serial: 'OTHER999', model: 'Other' }, { id: third, command_id: third }), s.deps); }],
    ['collision', async s => { await enrollDevice({ name: 'old-pixel', identity: { model: 'SM-S948U', serial: SERIAL }, host: 'linux', holder: 'tester', why: 'x', via: 'cli' }, s.context); await handle(command(), s.deps); }],
    ['kind conflict', async s => { await handle(command({ kind: 'phone' }), s.deps); await handle(again(1, { kind: 'tablet' }), s.deps); await handle(again(2, { kind: 'tablet' }, CORR), s.deps); }],
    ['ios', s => handle(command({ platform: 'ios', serial: undefined }), s.deps)],
    ['expired', s => { s.tick(COMMAND_MAX_AGE_MS + 1000); return handle(command(), s.deps); }],
    ['pairing code', s => handle(command({ pairing_code: '1' }), s.deps)],
    ['missing model readback', async s => { s.deps.enroll = (r, seams) => enrollDevice(r, s.context, { ...seams, verify: async () => ({ verified: false, details: { serial: SERIAL, model: null }, errors: ['model readback missing'] }) }); await handle(command(), s.deps); }],
    ['path in readback', async s => { s.deps.enroll = (r, seams) => enrollDevice(r, s.context, { ...seams, verify: async () => ({ verified: false, details: { serial: SERIAL, model: '[/home/example]' }, errors: ['model mismatch'] }) }); await handle(command(), s.deps); }],
    ['bloodbank-invalid then corrected', async s => { s.deps.verifyEnvelope = e => (e.command_id === CID ? { ok: false, reason: 'x' } : { ok: true }); await handle(command(), s.deps); await handle(corrected(), s.deps); }],
    ['registry mismatch', async s => { await enrollDevice({ name: 'pixel-lab', identity: { model: 'OldModel', serial: SERIAL }, host: 'linux', holder: 'tester', why: 'x', via: 'cli' }, s.context); s.deps.enroll = (r, seams) => enrollDevice(r, s.context, { ...seams, verify: async identity => ({ verified: true, details: { model: identity.model, serial: identity.serial }, errors: [] }) }); await handle(command({ model: 'NewModel' }), s.deps); }],
    ['upper-cased resend of an unfinished command', async s => {
      const publish = s.deps.publish;
      let down = true;
      s.deps.publish = message => { if (down && message.data.state === 'pending') { down = false; throw new Error('bus down'); } return publish(message); };
      await handle(command(), s.deps);
      const upper = CID.toUpperCase();
      await handle(command({}, { id: upper, command_id: upper }), s.deps);
      assert.ok(s.replies().every(reply => reply.data.command_id === reply.causation), 'every reply names its causation');
    }],
  ];
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, HUB_BB_EMIT: BB_EMIT };
  let checked = 0;
  for (const [name, act] of cases) {
    const s = scratch();
    try {
      await act(s);
      for (const message of s.published) {
        const detail = bbEmit({ type: message.type, kind: message.kind, id: message.kind ? undefined : message.id, data: message.data, correlation: message.correlation, causation: message.causation, printIds: true, check: true, env });
        const ids = emittedIds(detail);
        assert.ok(ids, `${name}: ${message.type} printed ids`);
        assert.match(detail, /schema {6}yes/, `${name}: ${message.type} ${message.data.state ?? ''} was held to its JSON Schema`);
        if (message.type === TYPE) assert.equal(ids.subject, 'bloodbank.rpy.project.device.enroll');
        if (message.kind === 'reply') assert.equal(ids.id, replyId(message.data.command_id, message.data.state), `${name}: bb-emit derives the reply id replyId names`);
        checked += 1;
      }
    } finally { s.cleanup(); }
  }
  assert.ok(checked >= 12, `checked ${checked}`);
});

// MOBI-99: the optional data.kind. Another command is a new id, and unless it says otherwise a new correlation.
const again = (n, data = {}, correlationid = `0b8a6c1e-5d2f-4c3a-9e7b-00000000000${n}`) => {
  const id = `b8f1f7d1-2244-4d22-8a01-00000000000${n}`;
  return command(data, { id, command_id: id, correlationid });
};
const registryBytes = s => readFileSync(registryPath(s.env), 'utf8');
const kindOf = s => claims.registryList({ audience: 'local' }, s.context).resources.find(record => record.name === 'pixel-lab').kind;

test('MOBI-99: a tablet is written once, read back from the Registry file, and an identical or a kindless repeat keeps it', async () => {
  const s = scratch();
  try {
    assert.equal((await handle(command({ kind: 'tablet' }), s.deps)).why, 'confirmed');
    assert.equal(s.writes[0].kind, 'tablet');
    assert.equal(kindOf(s), 'tablet');
    const before = registryBytes(s);
    assert.equal(JSON.parse(before).resources.find(record => record.name === 'pixel-lab').kind, 'tablet');
    for (const repeat of [again(1, { kind: 'tablet' }), again(2)]) {
      assert.equal((await handle(repeat, s.deps)).why, 'confirmed');
      assert.equal(s.replies().at(-1).data.already_enrolled, true);
    }
    assert.equal(registryBytes(s), before);
    assert.equal(s.writes.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-99: with no kind a new device is a phone, and an explicit phone is the same device', async () => {
  const s = scratch();
  try {
    await handle(command(), s.deps);
    assert.equal(s.writes[0].kind, 'phone');
    assert.equal((await handle(again(1, { kind: 'phone' }), s.deps)).why, 'confirmed');
    assert.equal(kindOf(s), 'phone');
    assert.equal(s.writes.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-99: the other kind is kind_conflict with both kinds and no write, on a new correlation, on the same one, and on redelivery', async () => {
  for (const [stored, requested] of [['phone', 'tablet'], ['tablet', 'phone']]) {
    const s = scratch();
    try {
      await handle(command({ kind: stored }), s.deps);
      const before = registryBytes(s);
      const facts = s.facts().length;
      for (const conflict of [again(1, { kind: requested }), again(2, { kind: requested }, CORR)]) {
        assert.equal(conflict.idempotency_key, KEY, 'the key leaves the kind out');
        const answer = await handle(conflict, s.deps);
        assert.equal(answer.verdict, 'ack');
        const { data } = s.replies().at(-1);
        assert.equal(data.command_id, conflict.command_id);
        assert.equal(data.state, 'failed');
        assert.deepEqual({ ...data.error, message: 'x' }, { code: 'kind_conflict', message: 'x', retryable: false, stored_kind: stored, requested_kind: requested });
        assert.equal(Object.hasOwn(data, 'device_id') || Object.hasOwn(data, 'already_enrolled'), false);
        const count = s.published.length;
        await handle(conflict, s.deps);
        assert.equal(s.published.length, count, 'a redelivery says nothing new');
      }
      assert.equal(s.facts().length, facts);
      assert.equal(registryBytes(s), before);
      assert.equal(s.writes.length, 1);
    } finally { s.cleanup(); }
  }
});

test('MOBI-99: under a used correlation, other content is still a taken correlation even with another kind', async () => {
  const s = scratch();
  try {
    await handle(command(), s.deps);
    assert.equal((await handle(again(1, { kind: 'tablet', serial: 'OTHER999' }, CORR), s.deps)).why, 'invalid_request');
    assert.equal(s.replies().at(-1).data.error.message, 'correlation already belongs to another request');
  } finally { s.cleanup(); }
});

test('MOBI-99: a kind outside phone and tablet is refused before anything runs', async () => {
  for (const kind of ['ios-lane', 'Tablet', '', null, 7]) {
    const s = scratch();
    try {
      await handle(command({ kind }), s.deps);
      assert.deepEqual(s.replies().map(reply => [reply.data.state, reply.data.error.code, reply.data.error.message]), [['failed', 'invalid_request', 'invalid data.kind']]);
      assert.equal(s.writes.length + s.verified.length, 0);
    } finally { s.cleanup(); }
  }
});

test('MOBI-99 contract: the real Bloodbank check takes both kinds and refuses any other', { skip: !existsSync(BB) && 'no bloodbank checkout' }, () => {
  const verify = bloodbankVerifier({ env: { PATH: process.env.PATH, HUB_BB: BB } });
  for (const kind of ['phone', 'tablet']) assert.deepEqual(verify(command({ kind })), { ok: true });
  assert.equal(verify(command({ kind: 'watch' })).ok, false);
});
