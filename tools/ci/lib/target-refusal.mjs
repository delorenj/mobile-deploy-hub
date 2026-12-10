// A proven target identity mismatch is a deterministic refusal, not an adb or transport failure.
export const refuseTarget = message => Object.assign(new Error(message), { refused: 'android-target' });
