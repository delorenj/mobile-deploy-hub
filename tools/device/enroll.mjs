// One enrollment, for every caller (MOBI-8's `hub-device enroll` and MOBI-60's Bloodbank enroll consumer): check the input, read the
// phone's identity back over adb when asked (read-only `getprop` on the named serial, before anything is written), take the same name and
// identity already in the Registry as a no-op, else add it through the Registry's one writer (the Hub API's `POST /registry/resources`,
// AD-27). The caller owns its words: the CLI prints and exits, the consumer replies on the bus. Nothing here prints, emits or retries.
//
// `request`: {name, identity: {model, serial?, udid?}, host, holder, why, via ('cli' | 'control-surface'), kind?, display_name?, request_id?, verify}.
// `kind` is 'phone' or 'tablet' (MOBI-99). Left out, a new device is a phone and an existing one keeps the kind it has.
// `request_id` makes the Registry add idempotent (changes.mjs): asked again, the add answers the record it made.
// `seams`: {verify(identity, {env}), registryList(), registryWrite(body)}; the defaults are the real ones over `context`.
// Resolves one of:
//   {outcome: 'invalid', problems: [..]}                      the input breaks a rule; nothing was read or written
//   {outcome: 'unverified', verification}                     the phone did not read back as named; nothing was written
//   {outcome: 'already', resource}                            the Registry already has this name and identity; nothing was written
//   {outcome: 'kind_conflict', resource, stored, requested}   the Registry has this device as the other kind; nothing was written
//   {outcome: 'enrolled', resource, rev}                      the Registry accepted the add
// A Registry refusal (HUB_REGISTRY_NAME, HUB_REGISTRY_DUPLICATE, HUB_USAGE) or a Hub API that did not answer (HUB_API_DOWN,
// HUB_API_UNKNOWN) is thrown as the client threw it.
import { ANDROID_KINDS, isAndroidDevice, retirement } from '../registry/match.mjs';
import * as claims from './claims.mjs';
import { generateCapabilities, validateEnrollmentInput, verifyDeviceIdentity } from './enroll-validation.mjs';

export async function enrollDevice(request, context, seams = {}) {
  const { name, identity, holder, why, verify = false } = request;
  const problems = validateEnrollmentInput({ name, identity, holder, why });
  if (identity?.model === undefined) problems.push('a model is required (the Registry names a phone by its model)');
  if (identity?.udid !== undefined) problems.push('iOS enrollment is unavailable; UDID cannot be enrolled as Android');
  if (request.kind !== undefined && !ANDROID_KINDS.includes(request.kind)) problems.push(`kind must be one of ${ANDROID_KINDS.join(', ')}`);
  if (verify && identity?.serial === undefined) problems.push('verification needs a serial: the phone is read by its adb serial');
  if (problems.length > 0) return { outcome: 'invalid', problems };

  let verification;
  if (verify) {
    verification = await (seams.verify ?? verifyDeviceIdentity)(identity, { env: context.env });
    if (!verification.verified) return { outcome: 'unverified', verification };
  }

  const existing = findEnrolled({ name, identity }, (seams.registryList ?? (() => claims.registryList({ audience: 'local' }, context).resources))());
  if (existing) {
    const conflict = kindConflict(request.kind, existing);
    return conflict ? { outcome: 'kind_conflict', resource: existing, ...conflict, verification } : { outcome: 'already', resource: existing, verification };
  }

  const body = enrollmentBody(request);
  if (seams.beforeWrite) await seams.beforeWrite(body, verification);
  const answer = await (seams.registryWrite ?? (written => claims.registryWrite('add', { body: written }, context)))(body);
  return { outcome: 'enrolled', resource: answer.body.resource, rev: answer.body.rev, verification };
}

// The disagreement between the kind a request names and the one a record keeps for good, as {stored, requested}, or null. A request that
// names none never disagrees.
export function kindConflict(requested, resource) {
  if (requested === undefined || !isAndroidDevice(resource) || resource.kind === requested) return null;
  return { stored: resource.kind, requested };
}

// Reconstruct the identical idempotent add after an ambiguous send without persisting free-text input.
export function enrollmentBody(request) {
  const { name, identity, host, holder, why, via, kind = 'phone', display_name: displayName, request_id: requestId } = request;
  return {
    actor: { holder, via }, kind, name, host, identity, capabilities: generateCapabilities(identity), why,
    ...(displayName !== undefined ? { display_name: displayName } : {}),
    ...(requestId !== undefined ? { request_id: requestId } : {}),
  };
}

// The live record that already enrolls this name with this serial or UDID, or undefined. The same name with another identity is not it:
// the Registry's own add refuses that (HUB_REGISTRY_NAME). A retired (or seed-missing) record is not an enrollment: it takes no lease,
// so answering "already enrolled" would hand back a phone nobody can use; the add then meets the Registry's own name rule.
export function findEnrolled({ name, identity }, resources) {
  return resources.find(record => record && retirement(record) === null && record.name === name
    && ['serial', 'udid'].some(key => identity?.[key] !== undefined && record.identity?.[key] === identity[key]));
}

// The record the add with this request id made, or undefined (retired or not: it is still that add's answer).
export function findRequested(requestId, resources) {
  return typeof requestId === 'string' ? resources.find(record => record?.request_id === requestId) : undefined;
}
