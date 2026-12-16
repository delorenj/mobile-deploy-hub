import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { lockDir } from '../ci/lib/lock.mjs';
import { compareRelease, validateAndroid } from '../ci/lib/latest.mjs';

export const fields = ['slug', 'repo', 'version', 'code', 'key', 'sha256', 'bytes', 'signer_sha256', 'commit', 'run_id', 'attempt', 'target', 'serial', 'port', 'user'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
const same = (a, b) => canonical(a) === canonical(b);
const need = (yes, message) => { if (!yes) throw Object.assign(new Error(`unknown assessment: ${message}`), { code: 'HUB_UNKNOWN_REFUSED' }); };
const hex = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const keys = (x, required, optional = []) => object(x) && required.every(k => Object.hasOwn(x, k)) && Object.keys(x).every(k => required.includes(k) || optional.includes(k));
const legacyModules = ['tools/catchup/catchup.mjs', 'tools/catchup/recovery-provenance.mjs', ...['adb', 'android', 'android-target', 'devices', 'exec', 'latest', 'launch-smoke', 'lock', 'pause', 'policy', 'target-refusal'].map(n => `tools/ci/lib/${n}.mjs`)];
const provenanceValid = (p, assessor = false) => {
  const expected = assessor ? [...legacyModules, 'tools/catchup/unknown-assessment.mjs'] : legacyModules;
  const version = typeof p?.tag === 'string' && /^v(\d+)\.(\d+)\.(\d+)$/.exec(p.tag);
  return keys(p, ['tag', 'commit', 'root', 'modules']) && version && (Number(version[1]) > 1 || (Number(version[1]) === 1 && (Number(version[2]) > 2 || (Number(version[2]) === 2 && Number(version[3]) >= 98)))) && /^[a-f0-9]{40}$/.test(p.commit) && typeof p.root === 'string' && p.root.endsWith(`/releases/${p.tag}`) && p.root.startsWith('/') && keys(p.modules, expected) && Object.values(p.modules).every(hex);
};
export const recoveryId = r => hash(JSON.stringify(fields.map(key => r[key])));
const slot = r => hash(JSON.stringify([r.target, r.slug]));
function regular(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { need(fstatSync(fd).isFile(), 'not a regular file'); return readFileSync(fd); } finally { closeSync(fd); }
}
export function readProtectedRequest(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    need(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0 && stat.size <= 65536, 'request must be a private owner-controlled regular file');
    try { return JSON.parse(readFileSync(fd, 'utf8')); } catch { need(false, 'request JSON invalid'); }
  } finally { closeSync(fd); }
}
const syncDir = path => { const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY); try { fsyncSync(fd); } finally { closeSync(fd); } };
function privateDir(path) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const stat = lstatSync(path);
  need(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0, 'assessment directory is not private');
}

export async function unknownAssessment(ctx, r, provenance, { assess = false, latestProblems } = {}) {
  need(r && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).sort().join() === [...fields].sort().join(), 'request fields differ');
  need(typeof r.slug === 'string' && typeof r.repo === 'string' && typeof r.version === 'string' && typeof r.key === 'string' && typeof r.commit === 'string' && typeof r.run_id === 'string' && typeof r.target === 'string' && typeof r.serial === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(r.slug) && /^[\w.-]+\/[\w.-]+$/.test(r.repo) && /^\d+\.\d+\.\d+$/.test(r.version) && Number.isSafeInteger(r.code) && r.code > 0 && r.key === `${r.slug}/${r.version}/${r.slug}-${r.version}-${r.code}.apk` && hex(r.sha256) && hex(r.signer_sha256) && Number.isSafeInteger(r.bytes) && r.bytes > 0 && /^[a-f0-9]{40}$/.test(r.commit) && /^\d{1,20}$/.test(r.run_id) && Number.isSafeInteger(r.attempt) && r.attempt > 0 && /^(adb|res-[a-z0-9-]+)$/.test(r.target) && /^[A-Za-z0-9_.:-]+$/.test(r.serial) && Number.isSafeInteger(r.port) && r.port > 0 && r.port <= 65535 && Number.isSafeInteger(r.user) && r.user >= 0, 'malformed request');
  const app = ctx.settings.apps.find(a => a.slug === r.slug);
  need(app?.repo === r.repo && app.android?.signer_sha256 === r.signer_sha256 && (app.android.target ?? 'adb') === r.target, 'policy mismatch');
  const target = r.target === 'adb' ? ctx.devices.android : ctx.devices.android_targets?.[r.target];
  need(target?.serial === r.serial && (r.target === 'adb' ? r.port === 5037 : target.adb_port === r.port && target.user === r.user), 'target mismatch');
  need(provenanceValid(provenance, true), 'release provenance missing or invalid');
  const journalPath = join(lockDir(ctx.env), 'recovery', `${slot(r)}.json`);
  const run = async () => {
    const bytes = regular(journalPath); let journal;
    try { journal = JSON.parse(bytes); } catch { need(false, 'journal JSON invalid'); }
    const jhash = hash(bytes);
    need(object(journal) && journal.schema === 1 && journal.id === recoveryId(r) && same(journal.request, r) && ['smoke-started', 'scheduled-smoke-started'].includes(journal.result), 'journal binding or state differs');
    const scheduled = journal.result === 'scheduled-smoke-started';
    const historicalProvenance = p => provenanceValid(p) || provenanceValid(p, true);
    need(scheduled ? keys(journal, ['schema', 'id', 'request', 'origin', 'observed_block', 'result', 'readback', 'kind'], ['started_at', 'provenance']) && journal.origin === 'scheduled' && ['installed', 'confirmed'].includes(journal.kind) && object(journal.observed_block) && (!journal.provenance || historicalProvenance(journal.provenance)) && (!journal.started_at || Number.isFinite(Date.parse(journal.started_at))) : keys(journal, ['schema', 'id', 'request', 'provenance', 'result', 'readback', 'started_at']) && historicalProvenance(journal.provenance) && typeof journal.started_at === 'string' && Number.isFinite(Date.parse(journal.started_at)), 'journal origin invalid');
    const rb = journal.readback;
    need(keys(rb, ['package', 'version', 'code', 'sha256', 'signer_sha256', 'user', 'base', 'generation']) && rb.package === app.android.package && rb.version === r.version && rb.code === r.code && rb.sha256 === r.sha256 && rb.signer_sha256 === r.signer_sha256 && rb.user === r.user && typeof rb.base === 'string' && /^\/.*\/base\.apk$/.test(rb.base) && typeof rb.generation === 'string' && /^\d+:\d+:\d+:.+:.+$/.test(rb.generation), 'historical readback mismatch');
    const bound = b => b && b.package === rb.package && b.version === r.version && b.code === r.code && b.key === r.key && b.sha256 === r.sha256 && b.bytes === r.bytes && b.signer_sha256 === r.signer_sha256 && b.commit === r.commit && b.run?.repo === r.repo && b.run?.id === r.run_id && b.run?.attempt === r.attempt && !b.device?.event_pending;
    if (scheduled) {
      try { validateAndroid('android', journal.observed_block, ctx.settings.publicRoot); } catch { need(false, 'historical block invalid'); }
      need(bound(journal.observed_block), 'historical block binding differs');
    }
    const compatible = b => {
      if (!b || b.package !== rb.package || b.signer_sha256 !== r.signer_sha256 || !Number.isSafeInteger(b.code) || b.code < 1 || typeof b.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(b.version)) return false;
      return compareRelease('android', b, r) > 0 || bound(b) && (scheduled ? same(b, journal.observed_block) : b.device?.status === 'failed');
    };
    const latest = await ctx.store.latest(r.slug, { fresh: true });
    need(latest && !latestProblems(latest, r.slug, ctx.settings.publicRoot, app).length, 'pointer unavailable or invalid');
    const b = latest.android;
    need(compatible(b), 'pointer binding or state differs');
    const record = { schema: 2, outcome: 'unknown', smoke_verified: false, original_run_preserved: true, recovery_id: journal.id, request: r, journal_sha256: jhash, historical: { origin: journal.origin ?? null, result: journal.result, started_at: journal.started_at ?? null, readback: rb, provenance: journal.provenance ?? null, observed_block: journal.observed_block ?? null, failed_block: null }, pointer_observation_at_assessment: { source: `${r.slug}/latest.json`, document_sha256_canonical_json: hash(canonical(latest)), android: b, document: latest }, assessor_provenance: provenance };
    const latestAgain = await ctx.store.latest(r.slug, { fresh: true });
    need(same(latestAgain, latest) && hash(regular(journalPath)) === jhash, 'source changed');
    if (!assess) return { ...record, advisory: true };
    const dir = join(lockDir(ctx.env), 'recovery-assessments', slot(r));
    privateDir(dirname(dir)); privateDir(dir); syncDir(dirname(dir)); syncDir(dirname(dirname(dir)));
    const final = join(dir, `${jhash}.json`);
    const existing = () => {
      const raw = regular(final); let saved;
      try { saved = JSON.parse(raw); } catch { need(false, 'assessment JSON invalid'); }
      need(object(saved), 'assessment shape invalid');
      const { assessor_provenance: _prior, pointer_observation_at_assessment: observation, schema, ...s } = saved;
      const { assessor_provenance: _now, pointer_observation_at_assessment: _current, schema: _schema, ...n } = record;
      need(same(s, n) && provenanceValid(_prior, true) && observation?.source === `${r.slug}/latest.json` && hex(observation.document_sha256_canonical_json), 'assessment conflicts');
      if (schema === 1) {
        // Schema 1 lacks the document: only the exact currently read document can verify its saved digest and block.
        need(keys(observation, ['source', 'document_sha256_canonical_json', 'android']) && observation.document_sha256_canonical_json === hash(canonical(latest)) && same(observation.android, latest.android), 'legacy assessment observation unverifiable');
      } else {
        need(schema === 2 && keys(observation, ['source', 'document_sha256_canonical_json', 'android', 'document']) && object(observation.document), 'assessment observation invalid');
        need(hash(canonical(observation.document)) === observation.document_sha256_canonical_json && same(observation.android, observation.document.android) && !latestProblems(observation.document, r.slug, ctx.settings.publicRoot, app).length && compatible(observation.android), 'assessment observation invalid');
      }
      syncDir(dir); return { record: saved, path: final, sha256: hash(raw), created: false };
    };
    try { return existing(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const tmp = join(dir, `.assessment-${process.pid}-${randomUUID()}.part`);
    let created = false;
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      try { writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
      try { linkSync(tmp, final); created = true; syncDir(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      unlinkSync(tmp); syncDir(dir);
      return { ...existing(), created };
    } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
  };
  return assess ? ctx.lock(r.target, () => ctx.lock(`s3-${r.slug}`, run, { timeoutMs: 120000, pollMs: 250 }), { timeoutMs: ctx.lockWaitMs ?? ctx.settings.pendingWaitMs, pollMs: 100, delivery: { repo: r.repo, run: r.run_id, version: r.version } }) : run();
}
