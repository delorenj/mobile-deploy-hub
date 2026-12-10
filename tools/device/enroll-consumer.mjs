// The enroll consumer (MOBI-60): Bloodbank's one door for enrolling a device from any producer (Holocene first, HOLOC-83). It pulls
// `bloodbank.cmd.project.device.enroll` from BLOODBANK_COMMANDS on its own durable (`mobile-deploy-hub-enroll`), enrolls through the same
// handler as `hub-device enroll` (tools/device/enroll.mjs: adb readback first, then the Registry's one writer, the Hub API), and answers on
// `bloodbank.rpy.project.device.enroll`. Contract: bloodbank schemas/bloodbank/project/device.enroll.json and docs/event-naming.md.
//
// Scope is authorized-only: the phone must already be authorized for adb on this host. Pairing fields and secret references as separate
// fields are refused; permitted string values cannot be generically classified for secrets. Pairing is MOBI-82. iOS is
// answered unavailable before any adb call or Registry read.
//
// Delivery: one command at a time. The journal (enroll-journal.mjs) records each command before the consumer acts and its outcome before
// anything is published; a redelivered command is answered from it, and a fact or reply that did not reach the bus is published again.
// Every publication waits for JetStream's PubAck (bb-emit --ack) and carries an id fixed before it is sent (a reply's per command and
// state, a fact's per command and type), so one published twice across a crash is deduplicated by JetStream (Nats-Msg-Id) or by its
// reader. The Registry add carries the command_id as its request_id: a crash after the add is found again by that id, before any adb
// call, and asking the add again answers the same record. The message is acked only after its terminal reply is acknowledged; a bus
// failure naks it for a later retry, with no delivery limit while the command remains in the seven-day stream. A command older than
// COMMAND_MAX_AGE_MS is answered failed/expired and not run (docs/command-staleness.md in bloodbank). A command reusing a known
// command_id with other content changes nothing: the first one's answer stands, and the reuse is logged and acked.
//
// Run as the event-driven user service mobile-deploy-hub-enroll.service (tools/hosts/units), which `mise run hosts:install` enables on
// big-chungus. No timer: it is a consumer, not a schedule. A lost bus connection exits; systemd restarts it.
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bbEmit, emittedIds } from '../ci/lib/announce.mjs';
import * as claims from './claims.mjs';
import { enrollDevice, findRequested } from './enroll.mjs';
import { createEnrollmentEvent } from './enroll-events.mjs';
import { Journal, stateDir } from './enroll-journal.mjs';
import { Nats } from './lib/nats.mjs';

export const TYPE = 'bloodbank.project.device.enroll';
export const ENROLLED = 'bloodbank.project.device.enrolled';
export const COLLISION = 'bloodbank.project.device.collision';
export const STREAM = 'BLOODBANK_COMMANDS';
export const DURABLE = 'mobile-deploy-hub-enroll';
export const SUBJECT = 'bloodbank.cmd.project.device.enroll';
export const COMMAND_MAX_AGE_MS = 900_000; // declared in bloodbank compose/nats/streams.json (staleness)
export const RETRY_MS = 30_000;
export const COMMAND_KEYS = Object.freeze(['platform', 'device_name', 'display_name', 'model', 'serial', 'udid', 'host', 'why', 'requested_by']);
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

// A name-based (v5, RFC 4122 URL namespace) uuid: the same name gives the same id, in Python's uuid5 as here.
export function uuid5(name) {
  const hash = createHash('sha1').update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex')).update(name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// The id of the fact of `type` a command caused: one per (command, type), fixed before it is first published.
export const factId = (commandId, type) => uuid5(`${type}|fact|${commandId}`);

// One line for the bus: the first line, no absolute path, at most 300 characters. Never a stderr dump.
export function oneLine(text) {
  const line = String(text ?? '').split('\n').map(part => part.trim()).find(Boolean) ?? 'no detail';
  return line.replace(/(^|[\s(=:])\/[^\s):]+(?::\d+(?::\d+)?)?/g, '$1<path>').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300);
}

// What identifies a command's content: sha256 over its type, idempotency key and data, keys sorted. The envelope time is left out, so a
// producer that resends the same command through bb-emit (which stamps a new time) is the same command.
export function fingerprint(envelope) {
  const sorted = value => Array.isArray(value) ? value.map(sorted)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
  return createHash('sha256').update(JSON.stringify(sorted({ type: envelope.type, idempotency_key: envelope.idempotency_key, data: envelope.data }))).digest('hex');
}

// Whether the envelope is a command this consumer can answer at all. One it cannot reply to (no command_id, no device name to bucket on,
// another type) is poison: terminated and logged, since a reply could not be built for it.
export function poisonOf(envelope) {
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) return 'the message is not a JSON object';
  if (envelope.type !== TYPE || envelope.kind !== 'command') return `message is not a ${TYPE} command`;
  if (typeof envelope.command_id !== 'string' || !UUID.test(envelope.command_id)) return 'command_id is not a uuid';
  if (typeof envelope.idempotency_key !== 'string' || !UUID.test(envelope.idempotency_key)) return 'idempotency_key is not a uuid';
  if (typeof envelope.correlationid !== 'string' || !UUID.test(envelope.correlationid)) return 'correlationid is not a uuid';
  if (envelope.data === null || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) return 'data is not an object';
  if (typeof envelope.data.device_name !== 'string' || !NAME.test(envelope.data.device_name)) return 'data.device_name is not a device name';
  return null;
}

const failed = (code, message, retryable) => ({ state: 'failed', error: { code, message: oneLine(message), retryable } });
const unavailable = (code, message) => ({ state: 'unavailable', error: { code, message: oneLine(message), retryable: false } });

// The answer a command gets before anything is read or written, or null when it is to be run.
// `started` is true once a delivery got past this check and said pending: the age rule is for starting, so a command redelivered after
// a crash mid-enrollment is finished, never answered expired.
function refusal(envelope, { now, hostKey }, started) {
  const { data } = envelope;
  const extra = Object.keys(data).filter(key => !COMMAND_KEYS.includes(key));
  if (extra.length > 0) return failed('invalid_request', `data carries field(s) outside the contract (${extra.length}); the payload is closed`, false);
  const sent = typeof envelope.time === 'string' && RFC3339.test(envelope.time) ? Date.parse(envelope.time) : NaN;
  if (!Number.isFinite(sent)) return failed('invalid_request', 'the command time is missing or not an RFC 3339 date-time', false);
  if (!started && now() - sent > COMMAND_MAX_AGE_MS) return failed('expired', `the command is ${Math.round((now() - sent) / 1000)} s old; this hub acts on one at most ${COMMAND_MAX_AGE_MS / 1000} s old, so send it again`, true);
  const fields = {
    model: [128, /^[A-Za-z0-9\s_-]+$/], serial: [128, /^[A-Za-z0-9]+$/], udid: [128, /^[A-Za-z0-9-]+$/],
    host: [120, /^[A-Za-z0-9_.-]+$/], requested_by: [120, /^[A-Za-z0-9_.@:-]+$/],
    display_name: [80, /^[^\u0000-\u001f\u007f]+$/], why: [200, /^[^\u0000-\u001f\u007f]+$/],
  };
  for (const [key, [max, pattern]] of Object.entries(fields)) {
    const value = data[key];
    if ((key === 'requested_by' && value === undefined) || (value !== undefined && (typeof value !== 'string' || value.length > max || !pattern.test(value)))) {
      return failed('invalid_request', `invalid data.${key}`, false);
    }
  }
  if (data.platform === 'android' && data.udid !== undefined) return failed('invalid_request', 'android cannot include udid', false);
  if (data.platform === 'ios' && data.serial !== undefined) return failed('invalid_request', 'ios cannot include serial', false);
  if (data.platform === 'ios') return unavailable('platform_unavailable', 'iOS enrollment is not available on this hub');
  if (data.platform !== 'android') return failed('invalid_request', 'platform must be android or ios', false);
  if (data.host !== undefined && data.host !== hostKey) return unavailable('host_unavailable', 'this consumer cannot enroll devices on the requested host');
  for (const key of ['serial', 'model', 'requested_by']) {
    if (typeof data[key] !== 'string' || data[key] === '') return failed('invalid_request', `an android enrollment needs data.${key}`, false);
  }
  for (const key of ['display_name', 'why']) {
    if (data[key] !== undefined && typeof data[key] !== 'string') return failed('invalid_request', `data.${key} must be a string`, false);
  }
  return null;
}

// The Registry's refusal or a Hub API that did not answer, as an outcome (and the collision fact a clash with a live device earns).
function registryOutcome(error, envelope, { registryList, now }) {
  const { data } = envelope;
  if (error?.code === 'HUB_REGISTRY_DUPLICATE') {
    const value = data[error.reason];
    const holder = (() => { try { return registryList().find(record => record.id === error.holder); } catch { return undefined; } })();
    const facts = ['serial', 'udid'].includes(error.reason) && typeof value === 'string' && holder && holder.id === error.holder ? [{
      type: COLLISION,
      data: {
        device_name: data.device_name, timestamp: new Date(now()).toISOString(),
        collisions: [{ type: error.reason, value, existing_device_id: error.holder, ...(holder?.name ? { existing_device_name: holder.name } : {}), severity: 'conflict' }],
      },
    }] : [];
    return { outcome: failed('registry_collision', 'the Registry reports an identity collision', false), facts };
  }
  if (error?.code === 'HUB_REGISTRY_NAME') return { outcome: failed('registry_refused', 'the Registry refused the device name', false), facts: [] };
  if (error?.code === 'HUB_USAGE') return { outcome: failed('invalid_request', 'the Registry refused the request', false), facts: [] };
  if (error?.code === 'HUB_API_DOWN' || error?.code === 'HUB_API_UNKNOWN' || error?.code === 'HUB_API_RESTARTING') {
    return { outcome: failed('registry_unavailable', `the Registry did not answer (${error.code})`, true), facts: [] };
  }
  return { outcome: failed('internal', 'the hub could not complete enrollment', true), facts: [] };
}

const enrolledFact = (resource, now) => {
  const { published } = createEnrollmentEvent(resource);
  return { type: ENROLLED, data: JSON.parse(JSON.stringify({ ...published, timestamp: new Date(now()).toISOString() })) };
};

// The record this command's own add made, read from the Registry by request id, or undefined (also when the Registry cannot be read:
// the enrollment that follows meets the same Registry and answers for it).
const requested = (requestId, deps) => { try { return findRequested(requestId, deps.registryList()); } catch { return undefined; } };

// Runs one command: `{outcome, facts}`. A record whose request id is this command's was this command's add (an earlier delivery made it
// and stopped before recording that): it is answered as enrolled, with its fact, before any adb call, since the phone may be gone by now.
async function run(envelope, deps) {
  const { data } = envelope;
  const { now, hostKey } = deps;
  const requestId = envelope.command_id.toLowerCase();
  const mine = requested(requestId, deps);
  if (mine) return { outcome: { state: 'confirmed', device_id: mine.id, already_enrolled: false }, facts: [enrolledFact(mine, now)] };
  const request = {
    name: data.device_name, identity: { model: data.model, serial: data.serial }, host: hostKey, holder: data.requested_by,
    why: data.why ?? `enrolled over Bloodbank for ${data.requested_by}`, via: 'control-surface', verify: true, request_id: requestId,
    ...(data.display_name !== undefined ? { display_name: data.display_name } : {}),
  };
  let result;
  try {
    result = await deps.enroll(request);
  } catch (error) {
    if (error?.code === 'HUB_API_UNKNOWN') {
      // The add may have applied: the Registry, read again by request id, says whether it did.
      const landed = requested(requestId, deps);
      if (landed) return { outcome: { state: 'confirmed', device_id: landed.id, already_enrolled: false }, facts: [enrolledFact(landed, now)] };
    }
    return registryOutcome(error, envelope, deps);
  }
  if (result.outcome === 'invalid') return { outcome: failed('invalid_request', 'the enrollment request is invalid', false), facts: [] };
  if (result.outcome === 'unverified') {
    const errors = result.verification.errors ?? [];
    const mismatch = errors.some(error => /mismatch/.test(error));
    return { outcome: failed(mismatch ? 'identity_mismatch' : 'device_unreachable', mismatch ? 'device identity did not match' : 'device identity could not be read', !mismatch), facts: [] };
  }
  if (result.outcome === 'already') {
    const ours = result.resource.request_id === requestId;
    return { outcome: { state: 'confirmed', device_id: result.resource.id, already_enrolled: !ours }, facts: ours ? [enrolledFact(result.resource, now)] : [] };
  }
  return { outcome: { state: 'confirmed', device_id: result.resource.id, already_enrolled: false }, facts: [enrolledFact(result.resource, now)] };
}

const replyBase = (envelope, hostKey) => ({
  command_id: envelope.command_id, idempotency_key: envelope.idempotency_key, device_name: envelope.data.device_name, host: hostKey,
});

// Publishes through bb-emit, which holds the envelope to the contract; a refusal or a dead bus throws (the message is then naked).
function publisher(env) {
  return ({ type, kind, id, data, correlation, causation }) => {
    const detail = bbEmit({ type, kind, id, data, correlation, causation, printIds: true, ack: true, env });
    const ids = emittedIds(detail);
    if (!ids) throw new Error(`bb-emit printed no ids for ${type}`);
    return ids;
  };
}

// Handles one delivered command. Resolves {verdict: 'ack' | 'term' | 'nak', delayMs?, why}. `deps`: {journal, hostKey, now, enroll(request),
// registryList(), publish({type, kind, id?, data, correlation, causation}) -> {id}, log}.
export async function handle(envelope, deps) {
  const { journal, now, log = () => {} } = deps;
  const poison = poisonOf(envelope);
  if (poison) {
    log(`HUB_ENROLL_POISON ${poison}`);
    return { verdict: 'term', why: poison };
  }
  const id = envelope.command_id;
  const print = fingerprint(envelope);
  let entry = journal.get(id);
  if (entry && entry.fingerprint !== print) {
    log(`HUB_ENROLL_CONFLICT ${id}: this command_id was answered for other content; the first answer stands`);
    return { verdict: 'ack', why: 'command_id reused with other content' };
  }
  if (!entry) {
    entry = {
      command_id: id, fingerprint: print, device_name: envelope.data.device_name, correlation: envelope.correlationid,
      received_at: new Date(now()).toISOString(), state: 'received', pending: false, facts: [], reply: null,
    };
    journal.put(id, entry);
  }
  const publish = deps.publish;
  const reply = data => publish({ type: TYPE, kind: 'reply', data, correlation: envelope.correlationid, causation: id });
  try {
    if (entry.state !== 'done') {
      let decided = null;
      const refused = refusal(envelope, deps, entry.pending === true);
      if (refused) decided = { outcome: refused, facts: [] };
      else {
        if (!entry.pending) {
          reply({ ...replyBase(envelope, deps.hostKey), state: 'pending', timestamp: new Date(now()).toISOString() });
          entry = { ...entry, pending: true };
          journal.put(id, entry);
        }
        entry = { ...entry, state: 'working' };
        journal.put(id, entry);
        decided = await run(envelope, deps);
      }
      entry = {
        ...entry, state: 'done', outcome: { ...decided.outcome, timestamp: new Date(now()).toISOString() },
        facts: decided.facts.map(fact => ({ ...fact, id: factId(id, fact.type), published: false })),
      };
      journal.put(id, entry);
      log(`HUB_ENROLL_DONE ${id} ${entry.device_name} ${entry.outcome.state}${entry.outcome.error ? ` ${entry.outcome.error.code}` : ''}`);
    }
    for (let index = 0; index < entry.facts.length; index += 1) {
      const fact = entry.facts[index];
      if (fact.published === true || (fact.published === undefined && fact.id !== null)) continue;
      publish({ type: fact.type, id: fact.id, data: fact.data, correlation: envelope.correlationid, causation: id });
      entry.facts[index] = { ...fact, published: true };
      journal.put(id, entry);
    }
    if (!entry.reply) {
      const eventIds = entry.facts.map(fact => fact.id);
      const terminal = entry.outcome.state !== 'pending' && eventIds.length > 0 ? { event_ids: eventIds } : {};
      entry = { ...entry, reply: { data: { ...replyBase(envelope, deps.hostKey), ...entry.outcome, ...terminal }, published: false } };
      journal.put(id, entry);
    }
    if (!entry.reply.published) {
      reply(entry.reply.data);
      entry = { ...entry, reply: { ...entry.reply, published: true } };
      journal.put(id, entry);
    }
    return { verdict: 'ack', why: entry.reply.data.state };
  } catch {
    log(`HUB_ENROLL_RETRY ${id}: processing or publication failed`);
    return { verdict: 'nak', delayMs: RETRY_MS, why: 'processing or publication failed' };
  }
}

// The consumer's readiness record: written once its durable exists, read back by hosts:install as proof of a subscription.
export function writeStatus(dir, status) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'status.json');
  writeFileSync(`${file}.part`, `${JSON.stringify(status)}\n`, { mode: 0o600 });
  renameSync(`${file}.part`, file);
}

export const CONSUMER_CONFIG = Object.freeze({
  filter_subject: SUBJECT, deliver_policy: 'all', ack_wait: 120e9, max_deliver: -1, max_ack_pending: 1,
});

// The service: connect, make sure the durable exists, say so, then pull one command at a time until the connection drops.
export async function serve({ env = process.env, log = line => process.stdout.write(`${line}\n`), connect = Nats.connect, now = Date.now } = {}) {
  const dir = stateDir(env);
  const hostKey = claims.hostKey({ env });
  const context = { env };
  const journal = new Journal({ file: join(dir, 'journal.json'), now, log });
  const deps = {
    journal, hostKey, now, log, publish: publisher(env),
    enroll: request => enrollDevice(request, context),
    registryList: () => claims.registryList({ audience: 'local' }, context).resources,
  };
  const nc = await connect(env.BLOODBANK_NATS_URL ?? env.NATS_URL ?? 'nats://127.0.0.1:4222', { name: DURABLE });
  await nc.ensureConsumer(STREAM, DURABLE, CONSUMER_CONFIG);
  writeStatus(dir, { durable: DURABLE, stream: STREAM, subject: SUBJECT, ref: env.HUB_ENROLL_REF ?? null, host: hostKey, pid: process.pid, subscribed_at: new Date(now()).toISOString() });
  log(`HUB_ENROLL_READY ${DURABLE} on ${STREAM} (${SUBJECT}), host ${hostKey}, ref ${env.HUB_ENROLL_REF ?? 'unknown'}`);
  const closed = new Promise(resolve => nc.once('close', resolve));
  while (!nc.closed) {
    const message = await Promise.race([nc.next(STREAM, DURABLE, { expiresMs: 25_000 }), closed.then(() => null)]);
    if (!message) continue;
    let envelope;
    try { envelope = JSON.parse(message.data.toString('utf8')); } catch {
      log('HUB_ENROLL_POISON the message is not JSON');
      message.term();
      continue;
    }
    const answer = await handle(envelope, deps);
    if (answer.verdict === 'ack') message.ack();
    else if (answer.verdict === 'term') message.term();
    else message.nak(answer.delayMs ?? RETRY_MS);
  }
  throw new Error('the bus connection closed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serve().catch(error => {
    process.stderr.write(`HUB_ENROLL_STOPPED ${oneLine(error?.message ?? error)}\n`);
    process.exit(1);
  });
}
