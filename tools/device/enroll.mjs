// One enrollment, for every caller (MOBI-8's `hub-device enroll` and MOBI-60's Bloodbank enroll consumer): check the input, read the
// phone's identity back over adb when asked (read-only `getprop` on the named serial, before anything is written), take the same name and
// identity already in the Registry as a no-op, else add it through the Registry's one writer (the Hub API's `POST /registry/resources`,
// AD-27). The caller owns its words: the CLI prints and exits, the consumer replies on the bus. Nothing here prints, emits or retries.
//
// `request`: {name, identity: {model, serial?, udid?}, host, holder, why, via ('cli' | 'bloodbank'), display_name?, verify}.
// `seams`: {verify(identity, {env}), registryList(), registryWrite(body)}; the defaults are the real ones over `context`.
// Resolves one of:
//   {outcome: 'invalid', problems: [..]}                      the input breaks a rule; nothing was read or written
//   {outcome: 'unverified', verification}                     the phone did not read back as named; nothing was written
//   {outcome: 'already', resource}                            the Registry already has this name and identity; nothing was written
//   {outcome: 'enrolled', resource, rev}                      the Registry accepted the add
// A Registry refusal (HUB_REGISTRY_NAME, HUB_REGISTRY_DUPLICATE, HUB_USAGE) or a Hub API that did not answer (HUB_API_DOWN,
// HUB_API_UNKNOWN) is thrown as the client threw it.
import * as claims from './claims.mjs';
import { generateCapabilities, validateEnrollmentInput, verifyDeviceIdentity } from './enroll-validation.mjs';

export async function enrollDevice(request, context, seams = {}) {
  const { name, identity, host, holder, why, via, display_name: displayName, verify = false } = request;
  const problems = validateEnrollmentInput({ name, identity, holder, why });
  if (identity?.model === undefined) problems.push('a model is required (the Registry names a phone by its model)');
  if (verify && identity?.serial === undefined) problems.push('verification needs a serial: the phone is read by its adb serial');
  if (problems.length > 0) return { outcome: 'invalid', problems };

  if (verify) {
    const verification = await (seams.verify ?? verifyDeviceIdentity)(identity, { env: context.env });
    if (!verification.verified) return { outcome: 'unverified', verification };
  }

  const existing = findEnrolled({ name, identity }, (seams.registryList ?? (() => claims.registryList({ audience: 'local' }, context).resources))());
  if (existing) return { outcome: 'already', resource: existing };

  const body = {
    actor: { holder, via }, kind: 'phone', name, host, identity, capabilities: generateCapabilities(identity), why,
    ...(displayName !== undefined ? { display_name: displayName } : {}),
  };
  const answer = await (seams.registryWrite ?? (written => claims.registryWrite('add', { body: written }, context)))(body);
  return { outcome: 'enrolled', resource: answer.body.resource, rev: answer.body.rev };
}

// The record that already enrolls this name with this serial or UDID, or undefined. The same name with another identity is not it:
// the Registry's own add refuses that (HUB_REGISTRY_NAME).
export function findEnrolled({ name, identity }, resources) {
  return resources.find(record => record.name === name && ['serial', 'udid'].some(key => identity?.[key] !== undefined && record.identity?.[key] === identity[key]));
}
