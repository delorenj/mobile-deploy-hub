// The enroll consumer (MOBI-60): Bloodbank's one door for enrolling a device from any producer (Holocene first, HOLOC-83). It pulls
// `bloodbank.cmd.project.device.enroll` from BLOODBANK_COMMANDS on its own durable (`mobile-deploy-hub-enroll`), enrolls through the same
// handler as `hub-device enroll` (tools/device/enroll.mjs: adb readback first, then the Registry's one writer, the Hub API), and answers on
// `bloodbank.rpy.project.device.enroll`. Contract: bloodbank schemas/bloodbank/project/device.enroll.json and docs/event-naming.md.
//
// Scope is authorized-only: the phone must already be authorized for adb on this host. Pairing fields and secret references as separate
// fields are refused; permitted string values cannot be generically classified for secrets. Pairing is MOBI-82. iOS is
// answered unavailable before any adb call or Registry read.
//
// Delivery is serial. The journal keys logical operations by correlation and retains command-specific replies; the first command id is the
// Registry request id and fact causation. A verified-write marker is durable before POST. An ambiguous send stays unresolved and is
// reconciled or retried with that exact request id and body, without re-verifying a phone that may have left. Publications use bb-emit
// --ack; a nak retries while the command remains in the seven-day stream. Conflicting correlation content receives invalid_request.
// The optional data.kind (phone or tablet, MOBI-99) is kept by the Registry for good: a command that names the other kind for a device it
// already has is answered kind_conflict with both kinds, also when it reuses the idempotency key (which leaves the kind out) or the
// correlation of the enrollment that succeeded. A command that names none keeps the stored kind.
// A command older than COMMAND_MAX_AGE_MS cannot start. Legacy in-flight writes without a verification marker stay unresolved unless found.
//
// Before anything is recorded each command is held to Bloodbank's whole check (`bb verify-envelope --schema`: the naming contract plus the
// type's JSON Schema) and to this consumer's own rules. A command that fails either, or arrives expired, never claims its correlation: it
// is answered under its own command id, so a corrected command under the same correlation is acted on. An identity mismatch emits
// bloodbank.project.device.mismatch, caused by the command and sharing its correlation.
//
// Run as the event-driven user service mobile-deploy-hub-enroll.service (tools/hosts/units), which `mise run hosts:install` enables on
// big-chungus. No timer: it is a consumer, not a schedule. A lost bus connection exits; systemd restarts it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bbEmit, emittedIds } from '../ci/lib/announce.mjs';
import { ANDROID_KINDS, retirement } from '../registry/match.mjs';
import * as claims from './claims.mjs';
import { enrollDevice, enrollmentBody, findRequested, kindConflict } from './enroll.mjs';
import { createEnrollmentEvent, createVerificationEvent } from './enroll-events.mjs';
import { Journal, stateDir } from './enroll-journal.mjs';
import { Nats } from './lib/nats.mjs';

import { isEntry } from '../ci/lib/entry.mjs';
export const TYPE = 'bloodbank.project.device.enroll';
export const ENROLLED = 'bloodbank.project.device.enrolled';
export const VERIFIED = 'bloodbank.project.device.verified';
export const COLLISION = 'bloodbank.project.device.collision';
export const MISMATCH = 'bloodbank.project.device.mismatch';
export const STREAM = 'BLOODBANK_COMMANDS';
export const DURABLE = 'mobile-deploy-hub-enroll';
export const SUBJECT = 'bloodbank.cmd.project.device.enroll';
export const COMMAND_MAX_AGE_MS = 900_000; // declared in bloodbank compose/nats/streams.json (staleness)
export const RETRY_MS = 30_000;
export const COMMAND_KEYS = Object.freeze(['platform', 'device_name', 'display_name', 'model', 'serial', 'udid', 'kind', 'host', 'why', 'requested_by']);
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

// The id bb-emit gives a reply (bloodbank validate.py project_device_enroll_reply_id): one per (command, state), so the same reply
// published again after a lost PubAck carries the same id and JetStream (Nats-Msg-Id) and readers dedupe it.
export const replyId = (commandId, state) => uuid5(`${TYPE}|reply|${commandId}|${state}`);

// The id of the fact of `type` a command caused: one per (command, type), fixed before it is first published.
export const factId = (commandId, type) => uuid5(`${type}|fact|${commandId}`);

// Bloodbank's project rules (validate.py _PROJECT_ABS_PATH, _PROJECT_HOME_PATH) refuse these anywhere in a value, after '[' or a quote too.
const PROJECT_PATHS = /(?<![\w.])\/(?:home|Users|root|tmp|var|etc|opt|srv|mnt)\/[^\s\])'"]*|(?<![\w./])~\/(?=[^\s/])[^\s\])'"]*/g;

// One line for the bus: the first line, no absolute path, at most 300 characters. Never a stderr dump.
export function oneLine(text) {
  const line = String(text ?? '').split('\n').map(part => part.trim()).find(Boolean) ?? 'no detail';
  return line.replace(/(^|[\s(=:])\/[^\s):]+(?::\d+(?::\d+)?)?/g, '$1<path>').replace(PROJECT_PATHS, '<path>').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300);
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

// The names a refusal may point at: the command's own envelope and data fields. Anything else in a refusal (an unknown key, a value) came
// from the command, and a pairing code can hide in a key as well as a value.
const KNOWN_FIELDS = new Set([
  'specversion', 'id', 'type', 'kind', 'source', 'subject', 'time', 'datacontenttype', 'dataschema', 'schemaref', 'domain', 'producer', 'service',
  'actor', 'agent_id', 'correlationid', 'causationid', 'command_id', 'idempotency_key', 'delivery', 'ordering_key', 'traceparent', 'tracestate',
  'data', 'platform', 'device_name', 'model', 'serial', 'udid', 'kind', 'display_name', 'host', 'why', 'requested_by',
]);

// Where Bloodbank's refusal points, in fixed words: a JSON Schema refusal names its location only while every step is a known field name,
// and a contract refusal is reduced to its category. No text from the command reaches a reply, the journal or a log.
export function refusalReason(reason) {
  const text = String(reason ?? '');
  const at = text.match(/JSON Schema validation against \S+ at (\S+?):/);
  if (at) {
    const steps = [];
    for (const step of at[1].split('/')) { if (!KNOWN_FIELDS.has(step)) { steps.push('…'); break; } steps.push(step); }
    return `the JSON Schema refused ${steps.join('/')}`;
  }
  if (/unknown field|outside the contract|payload is closed|additional properties/i.test(text)) return 'data carries field(s) outside the contract';
  if (/absolute filesystem path/i.test(text)) return 'a value carries an absolute filesystem path';
  if (/home-relative/i.test(text)) return 'a value carries a home-relative path';
  if (/secret|credential|pairing/i.test(text)) return 'the command carries pairing or secret material';
  const field = [...text.matchAll(/\bdata\.([a-z_]+)\b/g)].map(match => match[1]).find(name => KNOWN_FIELDS.has(name));
  return `the command breaks the Bloodbank project contract${field ? ` at data.${field}` : ''}`;
}

export const bbPath = (env = process.env, home = homedir()) => env.HUB_BB || join(home, '.local/bin/bb');
const CREDENTIAL = /(TOKEN|SECRET|PASSWORD|PASS|KEY|CREDENTIAL)/i;

// Bloodbank's own verdict on an inbound envelope: `bb verify-envelope --schema` (core.validate.validate_envelope). Resolves {ok: true} or
// {ok: false, reason}; throws when it cannot say (bb missing, timed out, or answering neither PASS nor FAIL), and the command then waits.
export function bloodbankVerifier({ env = process.env, home = homedir(), run = spawnSync } = {}) {
  return envelope => {
    const bin = bbPath(env, home);
    if (!existsSync(bin)) throw new Error(`bb is not installed at ${bin}`);
    const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !CREDENTIAL.test(name)));
    const python = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
    const result = run(python, [bin, 'verify-envelope', '--schema'], { input: JSON.stringify(envelope), encoding: 'utf8', timeout: 30_000, env: clean });
    const out = String(result.stdout ?? '');
    if (result.status === 0 && out.startsWith('PASS')) return { ok: true };
    if (result.status === 1 && out.startsWith('FAIL')) return { ok: false, reason: out.replace(/^FAIL [^:]*: /, '') };
    throw new Error(`bb verify-envelope could not check the command (exit ${result.status ?? result.signal ?? result.error?.code})`);
  };
}
const unavailable = (code, message) => ({ state: 'unavailable', error: { code, message: oneLine(message), retryable: false } });

// The answer a command gets before anything is read or written, or null when it is to be run.
// `started` is true once a delivery got past this check and said pending: the age rule is for starting, so a command redelivered after
// a crash mid-enrollment is finished, never answered expired.
function envelopeError(envelope) {
  const { data } = envelope;
  if (envelope.id !== envelope.command_id || envelope.subject !== SUBJECT || envelope.delivery !== 'single_consumer' || envelope.specversion !== '1.0' || envelope.domain !== 'project' || envelope.datacontenttype !== 'application/json' || envelope.ordering_key !== `device:${data.device_name}`) return 'invalid command envelope';
  if (envelope.dataschema !== `apicurio://holyfields/${TYPE}/versions/1` || envelope.schemaref !== `${TYPE}.v1`) return 'invalid command schema reference';
  if (typeof envelope.source !== 'string' || !envelope.source || typeof envelope.producer !== 'string' || !envelope.producer || typeof envelope.service !== 'string' || !envelope.service || !envelope.actor || typeof envelope.actor !== 'object' || Array.isArray(envelope.actor) || typeof envelope.actor.type !== 'string' || !envelope.actor.type || typeof envelope.actor.agent_id !== 'string' || !envelope.actor.agent_id || !(envelope.causationid === null || (typeof envelope.causationid === 'string' && UUID.test(envelope.causationid)))) return 'invalid command envelope';
  return null;
}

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
  if (data.kind !== undefined && !ANDROID_KINDS.includes(data.kind)) return failed('invalid_request', 'invalid data.kind', false);
  if (data.platform === 'android' && data.udid !== undefined) return failed('invalid_request', 'android cannot include udid', false);
  if (data.platform === 'ios' && data.serial !== undefined) return failed('invalid_request', 'ios cannot include serial', false);
  if (typeof data.platform === 'string' && ['serial', 'udid'].every(key => data[key] === undefined || typeof data[key] === 'string')) {
    const expected = uuid5(`${TYPE}|${data.platform}|${data.device_name}|${data.serial ?? ''}|${data.udid ?? ''}`);
    if (envelope.idempotency_key !== expected) return failed('invalid_request', 'idempotency key does not match the device identity', false);
  }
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

const verifiedFact = (resource, verified, now) => {
  const result = { verified, details: {}, errors: verified ? [] : ['device identity verification failed'] };
  const { published } = createVerificationEvent(resource, result);
  return { type: VERIFIED, data: { ...published, timestamp: new Date(now()).toISOString() } };
};

// One value for a mismatch entry: a short single line, at most 128 characters, never a path; null stays null.
const shown = value => (value === null || value === undefined ? null : oneLine(String(value)).slice(0, 128));

// bloodbank.project.device.mismatch: what disagreed, against the phone (adb readback) or the Registry. Built only with at least one entry.
const mismatchFact = (commandId, against, mismatches, { deviceId, host, deviceName, now }) => (mismatches.length === 0 ? [] : [{
  type: MISMATCH,
  data: {
    device_name: deviceName, timestamp: new Date(now()).toISOString(), command_id: commandId, against,
    mismatches: mismatches.slice(0, 8).map(({ field, expected, observed }) => ({ field, expected: shown(expected), observed: shown(observed) })),
    ...(deviceId ? { device_id: deviceId } : {}), ...(host ? { host } : {}),
  },
}]);

// What the phone reported against what the command named: the readback details first, else the verifier's own "<field> mismatch" lines.
function deviceMismatches(data, verification) {
  const details = verification?.details ?? {};
  const out = [];
  for (const field of ['serial', 'model']) {
    if (data[field] === undefined) continue;
    const line = (verification?.errors ?? []).find(error => new RegExp(`^${field} mismatch`).test(error));
    const reported = Object.hasOwn(details, field) && details[field] !== undefined ? details[field] : undefined;
    if (reported !== undefined ? reported !== data[field] : line !== undefined) {
      const detected = line?.match(/detected (.*)$/)?.[1];
      out.push({ field, expected: data[field] ?? null, observed: reported !== undefined ? reported : (detected && detected !== 'none' ? detected : null) });
    }
  }
  return out;
}

// The device is in the Registry as the other kind: nothing is written, and the answer carries both.
const conflictOutcome = ({ stored, requested: asked }) => ({
  outcome: { state: 'failed', error: { code: 'kind_conflict', message: `the Registry keeps this device as a ${stored}; retire it and enroll it again to make it a ${asked}`, retryable: false, stored_kind: stored, requested_kind: asked } },
  facts: [],
});

const retiredOutcome = () => ({ outcome: failed('registry_refused', 'the device this command enrolled has since been retired in the Registry', false), facts: [] });

// The marker is committed before the POST, not after a timeout: a crash while sending is ambiguous too.
// The exact write body is reconstructed from redelivery after fingerprint verification, never journaled.
async function run(envelope, deps, entry, save) {
  const { data } = envelope;
  const { now, hostKey } = deps;
  const requestId = entry.command_id.toLowerCase();
  const request = {
    name: data.device_name, identity: { model: data.model, serial: data.serial }, host: hostKey, holder: data.requested_by,
    why: data.why ?? `enrolled over Bloodbank for ${data.requested_by}`, via: 'control-surface', verify: true, request_id: requestId,
    ...(data.kind !== undefined ? { kind: data.kind } : {}),
    ...(data.display_name !== undefined ? { display_name: data.display_name } : {}),
  };
  const complete = (resource, already, verified) => {
    // A record retired (or seed-missing) is no enrollment, whichever path found it (request-id recovery, a replayed add, the add itself).
    if (resource && retirement(resource) !== null) return retiredOutcome();
    const sameIdentity = resource.name === request.name && resource.host === request.host
      && resource.identity?.serial === request.identity.serial && resource.identity?.model === request.identity.model;
    if (verified && !sameIdentity) {
      // A prior write may still have landed: do not report a contradictory failure for it.
      if (!already) return null;
      const local = resource.host === request.host && resource.identity?.serial === request.identity.serial;
      const differs = [
        ['name', request.name, resource.name], ['host', request.host, resource.host],
        ['serial', request.identity.serial, resource.identity?.serial], ['model', request.identity.model, resource.identity?.model],
      ].filter(([, expected, observed]) => expected !== observed).map(([field, expected, observed]) => ({ field, expected, observed: observed ?? null }));
      const mismatch = mismatchFact(entry.command_id, 'registry', differs, { deviceId: resource.id, host: hostKey, deviceName: data.device_name, now });
      return { outcome: failed('identity_mismatch', 'the verified device differs from the Registry identity or host', false), facts: [...mismatch, ...(local ? [verifiedFact(resource, false, now)] : [])] };
    }
    const conflict = kindConflict(data.kind, resource);
    if (conflict) return conflictOutcome(conflict);
    return {
      outcome: { state: 'confirmed', device_id: resource.id, already_enrolled: already },
      facts: [...(already ? [] : [enrolledFact(resource, now)]), ...(verified ? [verifiedFact(resource, true, now)] : [])],
    };
  };
  const mine = requested(requestId, deps);
  // The record this command's own add made, since retired or seed-missing, is no enrollment: answer that, never confirmed.
  if (mine && retirement(mine) !== null) return retiredOutcome();
  if (mine) return complete(mine, false, entry.verified_before_write === true);
  if (entry.legacy_uncertain) return null;
  if (entry.awaiting_registry) {
    try {
      const answer = await deps.registryWrite(enrollmentBody(request));
      if (answer.body.resource?.request_id !== requestId) return null;
      if (retirement(answer.body.resource) !== null) return retiredOutcome();
      return complete(answer.body.resource, false, entry.verified_before_write === true);
    } catch {
      // Even a later refusal or down response cannot fence the original in-flight request.
      return null;
    }
  }
  let result;
  try {
    result = await deps.enroll(request, { beforeWrite: (_body, verification) => {
      entry.protocol = 2;
      entry.awaiting_registry = true;
      entry.verified_before_write = verification?.verified === true;
      save(entry);
    } });
  } catch (error) {
    if (entry.awaiting_registry && error?.api !== true && error?.code !== 'HUB_API_DOWN') return null;
    if (error?.code === 'HUB_API_UNKNOWN') {
      entry.legacy_uncertain = true;
      save(entry);
      return null;
    }
    return registryOutcome(error, envelope, deps);
  }
  if (result.outcome === 'invalid') return { outcome: failed('invalid_request', 'the enrollment request is invalid', false), facts: [] };
  if (result.outcome === 'unverified') {
    const errors = result.verification.errors ?? [];
    // A field the phone read back differently (or not at all) is a mismatch; an adb failure is unreachable, whatever its words say.
    const differences = deviceMismatches(data, result.verification);
    const mismatch = differences.length > 0;
    // device.verified describes an existing Registry resource, not a speculative pre-enrollment identity.
    let resources;
    try { resources = deps.registryList(); } catch { resources = []; }
    const existing = resources.find(record => record.name === data.device_name && record.identity?.serial === data.serial && !record.retired_at && !record.seed_missing);
    const facts = [
      ...(mismatch ? mismatchFact(entry.command_id, 'device', differences, { deviceId: existing?.id, host: hostKey, deviceName: data.device_name, now }) : []),
      ...(existing ? [verifiedFact(existing, false, now)] : []),
    ];
    return { outcome: failed(mismatch ? 'identity_mismatch' : 'device_unreachable', mismatch ? 'device identity did not match' : 'device identity could not be read', !mismatch), facts };
  }
  const ours = result.resource.request_id === requestId;
  // A kind_conflict is an existing record too: `complete` answers an identity difference first, then the kind.
  return complete(result.resource, ['already', 'kind_conflict'].includes(result.outcome) && !ours, result.verification?.verified === true || entry.verified_before_write === true);
}

// Another command under the correlation of an enrollment that succeeded: when it names the same device (the idempotency key, which leaves the
// kind out) but the other kind, its answer is the conflict with what the Registry holds now, never a bare "correlation taken". A Registry
// that cannot be read throws, and the command waits.
function correlatedKindConflict(envelope, entry, deps) {
  if (envelope.data.kind === undefined || entry.state !== 'done' || entry.outcome?.state !== 'confirmed') return null;
  if (!Object.values(entry.replies ?? {}).some(sent => sent.data?.idempotency_key === envelope.idempotency_key)) return null;
  const resource = deps.registryList().find(record => record.id === entry.outcome.device_id && retirement(record) === null);
  const conflict = resource ? kindConflict(envelope.data.kind, resource) : null;
  return conflict ? conflictOutcome(conflict).outcome : null;
}

// A reply carries the command id in the spelling its record keeps (causation uses the same), so an upper-cased resend stays valid.
const replyBase = (envelope, hostKey, commandId = envelope.command_id) => ({
  command_id: commandId, idempotency_key: envelope.idempotency_key, device_name: envelope.data.device_name, host: hostKey,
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
  const poison = poisonOf(envelope) ?? (envelope && typeof envelope === 'object' && envelope.data && typeof envelope.data === 'object' ? envelopeError(envelope) : null);
  if (poison) {
    log(`HUB_ENROLL_POISON ${poison}`);
    return { verdict: 'term', why: poison };
  }
  // Bloodbank's own check comes before anything is recorded; one that cannot answer leaves the command in the stream to try again.
  let contractRefusal = null;
  try {
    if (typeof deps.verifyEnvelope !== 'function') throw new Error('no Bloodbank verifier is wired');
    const checked = await deps.verifyEnvelope(envelope);
    if (!checked?.ok) contractRefusal = failed('invalid_request', `Bloodbank refused the command: ${refusalReason(checked?.reason)}`, false);
  } catch (error) {
    log(`HUB_ENROLL_VALIDATOR ${envelope.command_id}: ${oneLine(error?.message ?? error)}`);
    return { verdict: 'nak', delayMs: RETRY_MS, why: 'Bloodbank could not check the command' };
  }
  // A uuid is case-insensitive: every lookup of this command (its record, its replies, the first command id) ignores case, and the
  // command keeps the spelling it was first stored under, so an upper-cased resend is the same command, never a second one.
  const lid = envelope.command_id.toLowerCase();
  const same = other => typeof other === 'string' && other.toLowerCase() === lid;
  const stored = map => Object.keys(map ?? {}).find(same);
  const print = fingerprint(envelope);
  const invalidTime = typeof envelope.time !== 'string' || !RFC3339.test(envelope.time) || !Number.isFinite(Date.parse(envelope.time));
  const correlationKey = invalidTime ? `invalid:${lid}` : `correlation:${envelope.correlationid.toLowerCase()}`;
  // Preserve previously installed command-keyed journal outcomes during migration.
  const entries = journal.entries();
  // A command id is resolved against every record before the time picks a key: a resend with a corrected (or broken) time is the same
  // command, answered from the record it already has, never run a second time or given a second terminal outcome.
  const [priorKey, prior] = Object.entries(entries).find(([, record]) => same(record.command_id) || stored(record.replies) || stored(record.pending_replies)) ?? [];
  const id = (prior && (stored(prior.replies) ?? stored(prior.pending_replies) ?? (same(prior.command_id) ? prior.command_id : undefined))) ?? envelope.command_id;
  if (prior && prior.correlation?.toLowerCase() !== envelope.correlationid.toLowerCase()) {
    log(`HUB_ENROLL_CONFLICT ${id}: command_id reused across correlations`);
    return { verdict: 'ack', why: 'command_id reused with another correlation' };
  }
  // A command this journal already accepted (started, or answered) keeps that judgement: a stricter check that arrived since cannot strand
  // its in-flight Registry write or turn its recorded answer into a conflict.
  const acceptedPrint = prior && (same(prior.command_id)
    ? ((prior.pending === true || prior.state !== 'received' || Object.keys(prior.pending_replies ?? {}).length > 0) ? prior.fingerprint : undefined)
    // A retry that joined the operation (its pending reply is recorded) shares the operation's content, so its fingerprint.
    : (prior.replies?.[stored(prior.replies)]?.fingerprint ?? (stored(prior.pending_replies) ? prior.fingerprint : undefined)));
  if (contractRefusal && acceptedPrint === print) {
    log(`HUB_ENROLL_ACCEPTED_EARLIER ${id}: answered from its record, not refused again`);
    contractRefusal = null;
  }
  const legacies = Object.entries(entries).filter(([storedKey, stored]) => !storedKey.startsWith('correlation:') && !storedKey.startsWith('invalid:') && stored.correlation?.toLowerCase() === envelope.correlationid.toLowerCase());
  const correlationRecord = journal.get(`correlation:${envelope.correlationid.toLowerCase()}`);
  const occupants = [...(correlationRecord ? [[`correlation:${envelope.correlationid.toLowerCase()}`, correlationRecord]] : []), ...legacies];
  const releasable = record => record.state === 'done' && record.pending !== true && Object.keys(record.pending_replies ?? {}).length === 0
    && !record.awaiting_registry && !record.legacy_uncertain && ['invalid_request', 'expired'].includes(record.outcome?.error?.code);
  // Refusals never own a correlation. Do not choose between multiple accepted records, even when only one matches: either may have an
  // unresolved Registry write. A previously refused command still retrieves its own immutable answer.
  const owners = occupants.filter(([, record]) => !releasable(record));
  if (owners.length > 1 && !(prior && releasable(prior))) {
    log(`HUB_ENROLL_AMBIGUOUS ${id}: multiple operations hold correlation ${envelope.correlationid}`);
    return { verdict: 'nak', delayMs: RETRY_MS, why: 'multiple operations hold the correlation' };
  }
  let selected = owners[0] ?? occupants[0];
  // A command refused before it could start (Bloodbank-invalid, outside this consumer's rules, or expired with nothing started under its
  // correlation) is answered under its own command id and never claims the correlation.
  const unstarted = contractRefusal ?? refusal(envelope, deps, false);
  const occupant = selected?.[1] ?? null;
  const isolated = !priorKey && (invalidTime || unstarted?.error?.code === 'invalid_request' || (unstarted?.error?.code === 'expired' && !occupant));
  // A correlation an earlier command holds only with a refusal it got before starting (invalid or expired, never pending) is released to a
  // new valid command: that record moves under its own command id, where its command ids still find it.
  // Every record under the correlation must be such a refusal: one started operation (a legacy record among several, say) keeps it.
  if (!priorKey && !isolated && occupants.length > 0 && occupants.every(([, record]) => releasable(record))) {
    for (const [fromKey, record] of occupants) {
      journal.move(fromKey, `invalid:${String(record.command_id).toLowerCase()}`);
      log(`HUB_ENROLL_RELEASED ${record.command_id}: its ${record.outcome.error.code} answer no longer holds correlation ${envelope.correlationid}`);
    }
    selected = undefined;
  }
  const isolatedKey = `invalid:${lid}`;
  const key = priorKey ?? (isolated ? isolatedKey : (selected?.[0] ?? correlationKey));
  const legacy = legacies.some(([legacyKey]) => legacyKey === key);
  let entry = journal.get(key);
  const existed = entry !== null;
  // bb-emit derives a reply's id from (data.command_id, data.state) (replyId): a reply retried after a lost PubAck is the same message.
  const reply = data => deps.publish({ type: TYPE, kind: 'reply', data, correlation: envelope.correlationid, causation: id });
  try {
    if (!entry) {
      entry = {
        command_id: id, fingerprint: print, device_name: envelope.data.device_name, correlation: envelope.correlationid,
        received_at: new Date(now()).toISOString(), state: 'received', pending: false, facts: [], reply: null, replies: {},
      };
      journal.put(key, entry);
    }
    entry.replies ??= {};
    if (legacy && !entry.protocol && entry.state === 'working') {
      entry.legacy_uncertain = true;
      journal.put(key, entry);
    }
    const previousCommand = entry.replies[id];
    const malformed = contractRefusal ?? refusal(envelope, deps, true);
    if (previousCommand) {
      const conflict = previousCommand.fingerprint !== print || (malformed?.error?.code === 'invalid_request' && previousCommand.data?.error?.code !== 'invalid_request');
      const previousWasConflict = previousCommand.data?.error?.message === 'correlation already belongs to another request';
      if (conflict || previousWasConflict) {
        if (conflict) log(`HUB_ENROLL_CONFLICT ${id}: command_id reused`);
        if (!previousCommand.published) { reply(previousCommand.data); previousCommand.published = true; journal.put(key, entry); }
        return { verdict: 'ack', why: conflict ? 'command_id reused with other content' : 'invalid_request' };
      }
      // A retry command that already has its terminal answer: say it again if the bus lost it, and never run the shared operation for
      // it. (The first command's answer exists only once the operation is done; it falls through to publish any fact still owed.)
      if (!same(entry.command_id)) {
        if (!previousCommand.published) { reply(previousCommand.data); previousCommand.published = true; journal.put(key, entry); }
        return { verdict: 'ack', why: previousCommand.data.state };
      }
    }
    if (existed && malformed?.state === 'failed' && malformed.error.code === 'invalid_request' && entry.fingerprint === print && entry.outcome?.error?.code !== 'invalid_request') {
      // A broken-time resend of the operation's own first command before that command has its answer: the original delivery is still
      // in the stream and finishes the work. Wait for it (nak) rather than acking a duplicate over unfinished work; once it is answered,
      // this resend meets that answer above and is acked.
      if (same(entry.command_id)) { log(`HUB_ENROLL_WAIT ${id}: a resend with a broken time waits for the original`); return { verdict: 'nak', delayMs: RETRY_MS, why: 'waiting for the original delivery' }; }
      if (!entry.replies[id]) {
        entry.replies[id] = { fingerprint: print, data: { ...replyBase(envelope, deps.hostKey, id), ...malformed, timestamp: new Date(now()).toISOString() }, published: false };
        journal.put(key, entry);
      }
      if (!entry.replies[id].published) { reply(entry.replies[id].data); entry.replies[id].published = true; journal.put(key, entry); }
      return { verdict: 'ack', why: 'invalid_request' };
    }
    if (entry.fingerprint !== print) {
      if (same(entry.command_id)) {
        log(`HUB_ENROLL_CONFLICT ${id}: command_id reused`);
        return { verdict: 'ack', why: 'command_id reused with other content' };
      }
      const previous = entry.replies[id];
      if (previous && previous.fingerprint !== print) return { verdict: 'ack', why: 'command_id reused with other content' };
      if (!previous) {
        const refused = correlatedKindConflict(envelope, entry, deps) ?? failed('invalid_request', 'correlation already belongs to another request', false);
        entry.replies[id] = { fingerprint: print, data: { ...replyBase(envelope, deps.hostKey, id), ...refused, timestamp: new Date(now()).toISOString() }, published: false };
        journal.put(key, entry);
      }
      if (!entry.replies[id].published) {
        reply(entry.replies[id].data);
        entry.replies[id].published = true;
        journal.put(key, entry);
      }
      return { verdict: 'ack', why: entry.replies[id].data.error.code };
    }
    if (entry.state !== 'done') {
      let decided = null;
      const started = entry.pending === true || Object.keys(entry.pending_replies ?? {}).length > 0;
      const refused = contractRefusal ?? refusal(envelope, deps, started);
      if (refused) decided = { outcome: refused, facts: [] };
      else {
        entry.pending_replies ??= {};
        if (!entry.pending_replies[id]) {
          entry.pending_replies[id] = { data: { ...replyBase(envelope, deps.hostKey, id), state: 'pending', timestamp: new Date(now()).toISOString() }, published: Boolean(legacy && entry.pending && same(entry.command_id)) };
          // Started is durable before pending can reach the bus: a crash after saying pending never turns into expired. The state stays
          // as it was: 'working' says a Registry write may be in flight, which a legacy record would then treat as uncertain.
          entry.pending = true;
          journal.put(key, entry);
        }
        if (!entry.pending_replies[id].published) {
          reply(entry.pending_replies[id].data);
          entry.pending_replies[id].published = true;
          journal.put(key, entry);
        }
        entry.pending = true;
        entry.state = 'working';
        journal.put(key, entry);
        decided = await run(envelope, deps, entry, saved => journal.put(key, saved));
        if (!decided) return { verdict: 'nak', delayMs: RETRY_MS, why: 'registry outcome unresolved' };
      }
      entry = {
        ...entry, state: 'done', outcome: { ...decided.outcome, timestamp: new Date(now()).toISOString() },
        facts: decided.facts.map(fact => ({ ...fact, id: factId(entry.command_id, fact.type), published: false })),
      };
      journal.put(key, entry);
      log(`HUB_ENROLL_DONE ${entry.command_id} ${entry.device_name} ${entry.outcome.state}${entry.outcome.error ? ` ${entry.outcome.error.code}` : ''}`);
    }
    for (let index = 0; index < entry.facts.length; index += 1) {
      const fact = entry.facts[index];
      if (fact.published === true || (fact.published === undefined && fact.id !== null)) continue;
      deps.publish({ type: fact.type, id: fact.id, data: fact.data, correlation: entry.correlation, causation: entry.command_id });
      entry.facts[index] = { ...fact, published: true };
      journal.put(key, entry);
    }
    if (same(entry.command_id) && entry.reply && !entry.replies[id]) entry.replies[id] = { ...entry.reply, fingerprint: print };
    if (!entry.replies[id]) {
      const eventIds = entry.facts.map(fact => fact.id);
      const terminal = eventIds.length > 0 ? { event_ids: eventIds } : {};
      entry.replies[id] = { fingerprint: print, data: { ...replyBase(envelope, deps.hostKey, id), ...entry.outcome, ...terminal }, published: false };
      journal.put(key, entry);
    }
    if (!entry.replies[id].published) {
      reply(entry.replies[id].data);
      entry.replies[id].published = true;
      if (same(entry.command_id)) entry.reply = entry.replies[id];
      journal.put(key, entry);
    }
    return { verdict: 'ack', why: entry.replies[id].data.state };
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

// systemd's RestartPreventExitStatus: a corrupt journal stops the unit instead of restarting it every RestartSec (and alerting each time).
export const JOURNAL_CORRUPT = 'HUB_ENROLL_JOURNAL_CORRUPT';
export const EXIT_JOURNAL_CORRUPT = 78;

function ntfyAlert(message) {
  const bin = join(homedir(), '.local', 'bin', 'ntfy-alert');
  if (existsSync(bin)) spawnSync(bin, ['--title', 'mobile-deploy-hub enroll consumer', message], { timeout: 30_000 });
}

export const CONSUMER_CONFIG = Object.freeze({
  filter_subject: SUBJECT, deliver_policy: 'all', ack_wait: 120e9, max_deliver: -1, max_ack_pending: 1,
});

// The service: connect, make sure the durable exists, say so, then pull one command at a time until the connection drops.
export async function serve({ env = process.env, log = line => process.stdout.write(`${line}\n`), connect = Nats.connect, now = Date.now, alert = ntfyAlert } = {}) {
  const dir = stateDir(env);
  const hostKey = claims.hostKey({ env });
  const context = { env };
  let journal;
  try { journal = new Journal({ file: join(dir, 'journal.json'), now, log }); } catch (error) {
    if (error?.code !== JOURNAL_CORRUPT) throw error;
    const line = `${JOURNAL_CORRUPT} ${join(dir, 'journal.json')} cannot be read; the consumer stays stopped (commands wait in ${STREAM}). Restore it: docs/mobi8-device-enrollment.md "A corrupt journal"`;
    log(line);
    alert(line);
    throw error;
  }
  const deps = {
    journal, hostKey, now, log, publish: publisher(env), verifyEnvelope: bloodbankVerifier({ env }),
    enroll: (request, seams) => enrollDevice(request, context, seams),
    registryWrite: body => claims.registryWrite('add', { body }, context),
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

if (isEntry(import.meta.url)) {
  serve().catch(error => {
    process.stderr.write(`HUB_ENROLL_STOPPED ${oneLine(error?.message ?? error)}\n`);
    process.exit(error?.code === JOURNAL_CORRUPT ? EXIT_JOURNAL_CORRUPT : 1);
  });
}
