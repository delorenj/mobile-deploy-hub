// isEntry(import.meta.url) is true when this module is the program node was started with.
// Both sides go through realpath: the installed release tree is reached through the
// `~/.local/share/mobile-deploy-hub/current` symlink (Candybar jobs) and `hub-device` is a
// symlink on PATH, while node gives a module its resolved path. Comparing argv[1] as typed
// made autoship exit 0 having done nothing under Candybar (v1.2.86).
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const real = path => { try { return realpathSync(resolve(path)); } catch { return null; } };

export function isEntry(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const self = real(fileURLToPath(metaUrl));
  return self !== null && real(argv1) === self;
}
