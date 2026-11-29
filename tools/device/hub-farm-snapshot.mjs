#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readFarmSnapshot } from './farm-snapshot.mjs';

export async function main(argv = [], { stdout = line => process.stdout.write(`${line}\n`), stderr = line => process.stderr.write(`${line}\n`), ...options } = {}) {
  if (argv.length !== 0 && !(argv.length === 1 && argv[0] === '--json')) {
    stderr('usage: hub-farm-snapshot [--json]');
    return 2;
  }
  try {
    stdout(JSON.stringify(await readFarmSnapshot(options)));
    return 0; // degraded is a successful, explicit observation, not a healthy empty farm
  } catch (error) {
    stderr(`hub-farm-snapshot: ${error?.code ?? error?.name ?? 'error'}`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.stdout.on('error', error => { if (error.code === 'EPIPE') process.exit(0); throw error; });
  process.exitCode = await main(process.argv.slice(2));
}
