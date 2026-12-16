import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermetic } from '../ci/test-fixtures.mjs';
import { withLock } from '../ci/lib/lock.mjs';
import { unknownAssessment, recoveryId } from './unknown-assessment.mjs';
hermetic();

const sha = s => createHash('sha256').update(s).digest('hex');
function fixture(t, scheduled = false) {
  const root = mkdtempSync(join(tmpdir(), 'mobi102-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HUB_LOCK_DIR: join(root, 'locks') };
  const r = { slug: 'example', repo: 'x/example', version: '1.2.3', code: 4, key: 'example/1.2.3/example-1.2.3-4.apk', sha256: 'a'.repeat(64), bytes: 77, signer_sha256: 'b'.repeat(64), commit: 'c'.repeat(40), run_id: '123', attempt: 1, target: 'res-example', serial: 'emulator-5554', port: 5037, user: 10 };
  const block = { package: 'x.example', version: r.version, code: r.code, key: r.key, url: `https://example.test/${r.key}`, bytes: r.bytes, sha256: r.sha256, signer_sha256: r.signer_sha256, commit: r.commit, quickdrop: null, correlation: '00000000-0000-4000-8000-000000000000', run: { repo: r.repo, id: r.run_id, attempt: r.attempt, url: null }, device: { name: 'fixture', model: 'fixture', status: scheduled ? 'pending' : 'failed', since: '2026-12-13T07:15:40Z', by: null, reason: null, failures: 0 } };
  let latest = { android: block };
  const moduleNames = ['tools/catchup/catchup.mjs', 'tools/catchup/recovery-provenance.mjs', ...['adb', 'android', 'android-target', 'devices', 'exec', 'latest', 'launch-smoke', 'lock', 'pause', 'policy', 'target-refusal'].map(n => `tools/ci/lib/${n}.mjs`)];
  const modules = Object.fromEntries(moduleNames.map(n => [n, 'e'.repeat(64)]));
  const release = { tag: 'v1.2.98', commit: r.commit, root: '/fixture/releases/v1.2.98', modules };
  const journal = { schema: 1, id: recoveryId(r), request: r, result: scheduled ? 'scheduled-smoke-started' : 'smoke-started', readback: { package: block.package, version: r.version, code: r.code, sha256: r.sha256, signer_sha256: r.signer_sha256, user: r.user, base: '/data/app/x/base.apk', generation: '1:2:77:a:b' }, ...(scheduled ? { origin: 'scheduled', observed_block: block, kind: 'installed' } : { provenance: release, started_at: '2026-12-13T07:15:40.426Z' }) };
  const dir = join(env.HUB_LOCK_DIR, 'recovery'); mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sha(JSON.stringify([r.target, r.slug]))}.json`); writeFileSync(path, `${JSON.stringify(journal)}\n`);
  const ctx = { env, settings: { apps: [{ slug: r.slug, repo: r.repo, android: { target: r.target, package: block.package, signer_sha256: r.signer_sha256 } }], pendingWaitMs: 1000 }, devices: { android_targets: { [r.target]: { serial: r.serial, adb_port: r.port, user: r.user } } }, store: { latest: async () => structuredClone(latest) }, lock: (name, fn, options) => withLock(name, fn, { env, log() {}, ...options }) };
  const provenance = { tag: 'v1.2.99', commit: 'd'.repeat(40), root: '/fixture/releases/v1.2.99', modules: { ...modules, 'tools/catchup/unknown-assessment.mjs': 'f'.repeat(64) } };
  return { ctx, r, path, journal, provenance, setLatest: x => { latest = x; } };
}
const assess = f => unknownAssessment(f.ctx, f.r, f.provenance, { assess: true, latestProblems: () => [] });
const advanced = (block, version = '1.2.4', code = 5) => ({ ...structuredClone(block), version, code, key: `example/${version}/example-${version}-${code}.apk`, device: { status: 'pending' } });

test('advanced pointers preserve the first observation and historical proof, including scheduled transactions', async t => {
  for (const scheduled of [false, true]) {
    const f = fixture(t, scheduled), before = readFileSync(f.path), old = (await f.ctx.store.latest()).android;
    const newer = advanced(old); f.setLatest({ android: newer });
    const first = await assess(f);
    assert.equal(first.created, true); assert.equal(first.record.outcome, 'unknown'); assert.equal(first.record.smoke_verified, false);
    assert.deepEqual(first.record.pointer_observation_at_assessment.android, newer);
    assert.equal(first.record.historical.failed_block, null);
    assert.deepEqual(first.record.historical.observed_block, scheduled ? old : null);
    f.setLatest({ android: advanced(old, '1.2.5', 6) });
    const again = await assess(f); assert.equal(again.created, false); assert.equal(again.sha256, first.sha256);
    assert.deepEqual(again.record, first.record); assert.deepEqual(readFileSync(f.path), before);
  }
});

test('an assessment made at the original pointer survives a later advancement', async t => {
  const f = fixture(t), old = (await f.ctx.store.latest()).android;
  const first = await assess(f);
  f.setLatest({ android: advanced(old) });
  const again = await assess(f);
  assert.equal(again.created, false); assert.equal(again.sha256, first.sha256);
  assert.deepEqual(again.record.pointer_observation_at_assessment.android, old);
});

test('incompatible current pointers and malformed scheduled historical binding refuse', async t => {
  const f = fixture(t), old = (await f.ctx.store.latest()).android;
  for (const b of [null, { ...old, code: 3 }, { ...old, sha256: '9'.repeat(64) }, { ...old, device: { status: 'installed' } }, { ...advanced(old), package: 'wrong' }, { ...advanced(old), signer_sha256: '0'.repeat(64) }, { ...advanced(old), version: 'bad' }]) {
    f.setLatest({ android: b }); await assert.rejects(assess(f), /pointer binding or state differs/);
  }
  f.setLatest({ android: advanced(old) });
  await assert.rejects(unknownAssessment(f.ctx, f.r, f.provenance, { assess: true, latestProblems: () => ['invalid'] }), /pointer unavailable or invalid/);
  const s = fixture(t, true); s.journal.observed_block.run.id = '999'; writeFileSync(s.path, JSON.stringify(s.journal));
  s.setLatest({ android: advanced(old) }); await assert.rejects(assess(s), /historical block binding differs/);
  s.journal.observed_block.run.id = s.r.run_id; s.journal.observed_block.device.status = 'bogus'; writeFileSync(s.path, JSON.stringify(s.journal));
  await assert.rejects(assess(s), /historical block invalid/);
});

test('source changes during assessment refuse without publishing', async t => {
  for (const changed of ['pointer', 'journal']) {
    const f = fixture(t), old = (await f.ctx.store.latest()).android; let reads = 0;
    f.ctx.store.latest = async () => {
      if (++reads === 2) {
        if (changed === 'journal') writeFileSync(f.path, JSON.stringify({ ...f.journal, result: 'verified' }));
        else return { android: advanced(old, '1.2.5', 6) };
      }
      return { android: advanced(old) };
    };
    await assert.rejects(assess(f), /source changed/);
    assert.throws(() => readFileSync(join(f.ctx.env.HUB_LOCK_DIR, 'recovery-assessments', sha(JSON.stringify([f.r.target, f.r.slug])), `${sha(readFileSync(f.path))}.json`)), { code: 'ENOENT' });
  }
});

test('manual unknown assessment is durable, identical on repeat and never modifies journal', async t => {
  const f = fixture(t), before = readFileSync(f.path);
  const first = await assess(f), second = await assess(f);
  assert.equal(first.created, true); assert.equal(second.created, false); assert.equal(first.sha256, second.sha256);
  assert.equal(first.record.outcome, 'unknown'); assert.equal(first.record.smoke_verified, false);
  assert.deepEqual(readFileSync(f.path), before);
});

test('scheduled producer shape accepts absent provenance and rejects changed pointer', async t => {
  const f = fixture(t, true), before = readFileSync(f.path);
  const got = await assess(f); assert.equal(got.record.historical.provenance, null);
  f.setLatest({ android: { ...f.journal.observed_block, device: { status: 'installed' } } });
  await assert.rejects(assess(f), /pointer binding or state differs/);
  assert.deepEqual(readFileSync(f.path), before);
});

test('changed request and corrupt durable record refuse', async t => {
  const f = fixture(t), first = await assess(f), before = readFileSync(f.path);
  await assert.rejects(unknownAssessment(f.ctx, { ...f.r, user: 0 }, f.provenance, { assess: true, latestProblems: () => [] }));
  writeFileSync(first.path, '{'); await assert.rejects(assess(f));
  assert.deepEqual(readFileSync(f.path), before);
});

for (const stage of ['temp-created', 'temp-written', 'temp-fsynced', 'linked', 'directory-fsynced', 'temp-unlinked']) {
  test(`publication interrupted at ${stage} restarts without changing canonical bytes`, async t => {
    const f = fixture(t), before = readFileSync(f.path);
    const mod = new URL('./unknown-assessment.mjs', import.meta.url).href;
    const lock = new URL('../ci/lib/lock.mjs', import.meta.url).href;
    f.setLatest({ android: advanced((await f.ctx.store.latest()).android) });
    const data = JSON.stringify({ r: f.r, provenance: f.provenance, settings: f.ctx.settings, devices: f.ctx.devices, latest: await f.ctx.store.latest(), root: f.ctx.env.HUB_LOCK_DIR, stage });
    const source = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const d=JSON.parse(process.argv[1]); let tempFd=null, linked=false;
      for (const name of ['openSync','writeFileSync','fsyncSync','linkSync','unlinkSync']) { const original=fs[name]; fs[name]=(...args)=>{
        const result=original(...args); let hit=false;
        if(name==='openSync' && String(args[0]).includes('.assessment-')) {tempFd=result; hit=d.stage==='temp-created';}
        if(name==='writeFileSync' && args[0]===tempFd) hit=d.stage==='temp-written';
        if(name==='fsyncSync' && args[0]===tempFd) hit=d.stage==='temp-fsynced';
        if(name==='linkSync') {linked=true; hit=d.stage==='linked';}
        if(name==='fsyncSync' && linked) hit=d.stage==='directory-fsynced';
        if(name==='unlinkSync' && String(args[0]).includes('.assessment-')) hit=d.stage==='temp-unlinked';
        if(hit) throw Error('injected interruption'); return result;
      }; } syncBuiltinESMExports();
      const {unknownAssessment}=await import(${JSON.stringify(mod)}); const {withLock}=await import(${JSON.stringify(lock)});
      const env={HUB_LOCK_DIR:d.root}, ctx={env,settings:d.settings,devices:d.devices,store:{latest:async()=>d.latest},lock:(n,fn,o)=>withLock(n,fn,{env,log(){},...o})};
      try {await unknownAssessment(ctx,d.r,d.provenance,{assess:true,latestProblems:()=>[]}); process.exitCode=3;} catch(e) {if(!e.message.includes('injected interruption')) {console.error(e); process.exitCode=4;} }`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source, data], { env: { HOME: '/fixture', PATH: process.env.PATH, TMPDIR: tmpdir() }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const again = await assess(f);
    assert.equal(again.record.outcome, 'unknown');
    assert.equal(again.created, !['linked', 'directory-fsynced', 'temp-unlinked'].includes(stage));
    assert.deepEqual(readFileSync(f.path), before);
  });
}

test('each changed identity is refused with no journal change', async t => {
  const f = fixture(t), before = readFileSync(f.path);
  for (const [field, value] of Object.entries({ slug: 'other', repo: 'x/other', version: '1.2.4', code: 5, key: 'other', sha256: '9'.repeat(64), bytes: 78, signer_sha256: '9'.repeat(64), commit: '9'.repeat(40), run_id: '124', attempt: 2, target: 'res-other', serial: 'emulator-5556', port: 5038, user: 11 })) {
    await assert.rejects(unknownAssessment(f.ctx, { ...f.r, [field]: value }, f.provenance, { assess: true, latestProblems: () => [] }), field);
  }
  assert.deepEqual(readFileSync(f.path), before);
});

test('journal readback and release provenance corruption refuse without publication', async t => {
  const f = fixture(t), before = readFileSync(f.path);
  for (const [field, value] of Object.entries({ package: 'wrong.package', version: '9.9.9', code: 5, sha256: '0'.repeat(64), signer_sha256: '0'.repeat(64), user: 0, base: 'relative/base.apk', generation: 'unknown' })) {
    const bad = structuredClone(f.journal); bad.readback[field] = value; writeFileSync(f.path, JSON.stringify(bad));
    await assert.rejects(assess(f), /historical readback mismatch/, field);
  }
  writeFileSync(f.path, before);
  for (const bad of [{ ...f.provenance, tag: 'v1.2.97' }, { ...f.provenance, modules: {} }, { ...f.provenance, root: '/wrong' }, { ...f.provenance, commit: 'oops' }]) {
    await assert.rejects(unknownAssessment(f.ctx, f.r, bad, { assess: true, latestProblems: () => [] }), /provenance/);
  }
  assert.deepEqual(readFileSync(f.path), before);
});

test('two independent processes share one durable assessment and restart', async t => {
  const f = fixture(t), before = readFileSync(f.path);
  const mod = new URL('./unknown-assessment.mjs', import.meta.url).href;
  const lock = new URL('../ci/lib/lock.mjs', import.meta.url).href;
  const settings = f.ctx.settings, devices = f.ctx.devices;
  const latest = { android: advanced((await f.ctx.store.latest()).android) };
  const data = JSON.stringify({ r: f.r, provenance: f.provenance, settings, devices, latest, root: f.ctx.env.HUB_LOCK_DIR });
  const source = `import {unknownAssessment} from ${JSON.stringify(mod)}; import {withLock} from ${JSON.stringify(lock)};
    const d=JSON.parse(process.argv[1]); const env={HUB_LOCK_DIR:d.root};
    const ctx={env,settings:d.settings,devices:d.devices,store:{latest:async()=>d.latest},lock:(n,fn,o)=>withLock(n,fn,{env,log(){},...o})};
    const out=await unknownAssessment(ctx,d.r,d.provenance,{assess:true,latestProblems:()=>[]}); console.log(JSON.stringify({created:out.created,sha256:out.sha256,path:out.path}));`;
  const run = home => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, data], { env: { HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir() } });
    let stdout = '', stderr = ''; child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
  });
  const pair = await Promise.all([run('/fixture/home-one'), run('/fixture/home-two')]);
  assert.deepEqual(pair.map(x => x.created).sort(), [false, true]); assert.equal(pair[0].sha256, pair[1].sha256);
  const restart = await run('/fixture/home-three'); assert.equal(restart.created, false); assert.equal(restart.sha256, pair[0].sha256);
  assert.deepEqual(readFileSync(f.path), before);
});

test('real CLI refuses non-private request and symlink before provenance or state reads', t => {
  const f = fixture(t), input = join(f.ctx.env.HUB_LOCK_DIR, 'request.json');
  writeFileSync(input, '{}', { mode: 0o644 }); chmodSync(input, 0o644);
  const cli = fileURLToPath(new URL('./catchup.mjs', import.meta.url));
  const env = { HOME: '/nonexistent-fixture-home', PATH: process.env.PATH, TMPDIR: tmpdir() };
  const run = path => spawnSync(process.execPath, [cli, 'inspect-android-unknown', path], { env, encoding: 'utf8' });
  const unsafe = run(input); assert.equal(unsafe.status, 2); assert.match(unsafe.stderr, /HUB_ANDROID_UNKNOWN_REFUSED/);
  chmodSync(input, 0o600); const link = `${input}-link`; symlinkSync(input, link);
  const linked = run(link); assert.equal(linked.status, 2); assert.match(linked.stderr, /HUB_ANDROID_UNKNOWN_REFUSED/);
});
