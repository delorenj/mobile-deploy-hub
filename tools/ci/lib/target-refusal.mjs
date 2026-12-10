// A proven target identity mismatch is a deterministic refusal, not an adb or transport failure.
export const refuseTarget = message => Object.assign(new Error(message), { refused: 'android-target' });

// Only bounded, single-line identity-shaped answers prove a mismatch. A successful adb exit can still print a diagnostic.
export function targetIdentityMismatch(actual, expected, kind, message) {
  if (actual === expected) return;
  const shape = kind === 'avd' ? /^[A-Za-z0-9_.-]{1,128}$/ : /^[A-Za-z0-9][A-Za-z0-9_. -]{0,127}$/;
  const diagnostic = /^(?:error|failed|failure|offline|unauthorized|unknown|not found|no devices?|cannot|unable|ko)(?:\b|:)/i;
  if (typeof actual === 'string' && shape.test(actual) && !diagnostic.test(actual)) throw refuseTarget(message);
  throw new Error(`${message}; identity readback was inconclusive`);
}
