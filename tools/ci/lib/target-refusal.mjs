// A proven target identity mismatch is a deterministic refusal, not an adb or transport failure.
export const refuseTarget = message => Object.assign(new Error(message), { refused: 'android-target' });

// A mismatched value is reliable evidence only when it has the bounded identity shape and is not an ADB/console status.
// Status-only OK/KO and known transport states are ambiguous even if a device could use one as a real model or AVD name;
// treat them as inconclusive rather than releasing a reservation. This does not attempt to recognize arbitrary English.
export function targetIdentityMismatch(actual, expected, kind, message) {
  const shape = kind === 'avd' ? /^[A-Za-z0-9_.-]{1,128}$/ : /^[A-Za-z0-9][A-Za-z0-9_. -]{0,127}$/;
  const diagnostic = /^(?:(?:error|failed|failure|offline|unauthorized|unknown|not found|no devices?|cannot|unable|ko)(?:\b|:)|ok$|device (?:offline|unauthorized|not found)$)/i;
  if (typeof actual !== 'string' || !shape.test(actual) || diagnostic.test(actual)) throw new Error(`${message}; identity readback was inconclusive`);
  if (actual !== expected) throw refuseTarget(message);
}
