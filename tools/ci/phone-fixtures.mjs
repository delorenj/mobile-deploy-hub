// Fixed two-phone topology for phone-only Claims/API fixtures. Production inventory may add targets without
// changing these scenarios; tests of committed inventory and AAOS routing deliberately use lib/devices.mjs.
import { fileURLToPath } from 'node:url';
import { loadDevices } from './lib/devices.mjs';

export const phoneDevicesFile = fileURLToPath(new URL('./fixtures/phone-devices.json', import.meta.url));
export const loadPhoneDevices = (env = {}) => loadDevices({ ...env, HUB_DEVICES: env.HUB_DEVICES ?? phoneDevicesFile });
