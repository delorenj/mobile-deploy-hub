// Structural validation shared by the trusted producer and external reader.
// Provenance is checked separately; an authenticated envelope is not evidence
// that the payload has the shape required by the lane.
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.length > 0 && x.length <= 4096;
const sha = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const pkg = x => typeof x === 'string' && /^(?:[A-Za-z][A-Za-z0-9_]*\.)+[A-Za-z][A-Za-z0-9_]*$/.test(x) && x.length <= 255;
const fail = () => { throw Error('external evidence: invalid receipt content'); };
export function validateCompletionContext(r, context) {
  if (!context || !Array.isArray(context.expected) || r.platform !== context.platform || r.dry_run !== context.dry_run || (context.ios_lane && r.ios_lane !== context.ios_lane && !(context.ios_lane === 'run' && r.ios_lane === 'skip-lost'))) fail();
  const expected = context.expected, names = r.targets.map(t => t.target);
  const same = actual => actual.length === expected.length && new Set(actual).size === actual.length && expected.every(x => actual.includes(x));
  if (!same(r.required) || !same(names)) fail();
  const platforms = { S26: 'android', iPad: 'ios', TestFlight: 'testflight' };
  if (r.targets.some(t => t.platform !== platforms[t.target])) fail();
  const satisfied = t => context.dry_run ? t.status === 'checked' : t.status === 'installed' || t.status === 'assigned' || (t.status === 'pending' && t.durable === true);
  const ids = new Set(r.owed.map(x => x.target));
  if (ids.size !== r.owed.length || r.targets.some(t => !satisfied(t) && !ids.has(t.target)) || r.targets.some(t => satisfied(t) && ids.has(t.target))) fail();
  const verdict = r.failure || r.targets.some(t => t.status === 'failed') ? 'RED' : context.strict && !expected.length || !r.targets.every(satisfied) ? 'INCOMPLETE' : 'COMPLETE';
  if (r.verdict !== verdict) fail();
  if (verdict === 'COMPLETE' && context.strict && context.dry_run) for (const t of r.targets) {
    const p = t.proof;
    if (!obj(p) || !sha(p.sha256) || !/^[1-9]\d*$/.test(String(p.build ?? '')) || !text(p.signer) || (t.target !== 'S26' && !p.profile) || (t.target === 'TestFlight' && (t.build !== p.build || !text(p.version)))) fail();
  }
  return r;
}
export function validateExternalContent(r, lane) {
  if (!obj(r) || r.schema !== 1) fail();
  if (lane === 'announce') {
    if (!['COMPLETE', 'INCOMPLETE', 'RED'].includes(r.verdict) || typeof r.dry_run !== 'boolean' || typeof r.bumped !== 'boolean' || typeof r.blocked !== 'boolean' || !text(r.summary) || !Array.isArray(r.required) || !Array.isArray(r.targets) || !Array.isArray(r.owed) || r.required.length > 100 || r.targets.length > 100 || r.owed.length > 100 || !['both', 'android', 'ios'].includes(r.platform) || !text(r.ios_lane) || !(r.failure === null || (obj(r.failure) && text(r.failure.job) && text(r.failure.stage) && text(r.failure.reason)))) fail();
    if (r.required.some(x => !text(x)) || r.targets.some(x => !obj(x) || !text(x.target) || !text(x.status)) || r.owed.some(x => !obj(x) || !text(x.target) || !text(x.status) || !text(x.why) || !text(x.command))) fail();
    if (r.verdict === 'COMPLETE' && (r.failure !== null || r.owed.length || r.required.some(name => !r.targets.some(t => t.target === name)) || r.targets.some(t => r.dry_run ? t.status !== 'checked' : !['installed', 'assigned'].includes(t.status) && !(t.status === 'pending' && t.durable === true)))) fail();
    if (r.verdict !== 'RED' && r.failure !== null) fail();
    return r;
  }
  if (!['play-listing', 'play-readback'].includes(lane) || !['success', 'failure'].includes(r.outcome)) fail();
  if (r.outcome === 'failure') { if (!text(r.stage) || !text(r.reason)) fail(); return r; }
  if (lane === 'play-listing') {
    const p = r.play_listing;
    if (!obj(p) || !pkg(p.package) || !text(p.locale) || typeof p.committed !== 'boolean' || typeof p.changed !== 'boolean' || !text(p.edit) || !obj(p.images) || !Array.isArray(p.text) || p.text.some(x => !text(x)) || !(p.verified === null || obj(p.verified))) fail();
    if (Object.keys(p.images).length > 32 || p.text.length > 32 || Object.values(p.images).some(x => !obj(x) || !text(x.action) || !Array.isArray(x.want) || !Array.isArray(x.live) || x.want.length > 100 || x.live.length > 100 || [...x.want, ...x.live].some(d => !sha(d)))) fail();
  } else {
    const p = r.play, a = r.universal_apk, b = r.bundle;
    if (!obj(p) || !pkg(p.package) || !Number.isSafeInteger(p.versionCode) || p.versionCode < 1 || p.committed !== false || p.edit_deleted !== true || !text(p.edit) || !obj(b) || !sha(b.sha256) || !obj(a) || !text(a.name) || !Number.isSafeInteger(a.bytes) || a.bytes < 0 || a.bytes > 512 * 1024 * 1024 || !sha(a.sha256) || a.package !== p.package || Number(a.versionCode) !== p.versionCode) fail();
  }
  return r;
}
