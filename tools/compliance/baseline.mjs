#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { advisory } from './adapter.mjs';
import { declarations, sha256, targetsPath } from './inventory.mjs';

import { isEntry } from '../ci/lib/entry.mjs';
// Read-only, manually invoked evidence capture. Never expands exports or runs an app's build hooks.
export async function baseline(codeRoot, upstreamDir) {
  const receipts = [];
  for (const d of declarations()) {
    if (!d.source) { receipts.push({ repo: d.repo, platform: d.platform, status: 'unknown', reason: 'unmapped_source', readiness: 'unknown', store_applicability: 'unknown' }); continue; }
    const r = await advisory({ repo: d.repo, platform: d.platform, checkout: join(codeRoot, d.source), upstreamDir });
    r.inventory.roots = r.inventory.roots.map(({ files, ...root }) => ({ ...root, file_count: files.length, bytes: files.reduce((sum, f) => sum + f.bytes, 0) }));
    receipts.push(r);
  }
  return { schema: 1, kind: 'license-held-source-inventory-baseline', captured_at: new Date().toISOString(), node: process.version, mapping_sha256: sha256(readFileSync(targetsPath)), scope: 'hub-policy-only', receipts };
}
if (isEntry(import.meta.url)) {
  if (Number(process.versions.node.split('.')[0]) !== 24 || process.argv.length !== 4) {
    process.stderr.write('usage (Node 24): baseline.mjs <registered-code-root> <verified-scratch-upstream>\n'); process.exitCode = 1;
  } else process.stdout.write(`${JSON.stringify(await baseline(resolve(process.argv[2]), resolve(process.argv[3])), null, 2)}\n`);
}
