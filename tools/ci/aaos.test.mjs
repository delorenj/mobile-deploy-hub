import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermetic, sampleLatest } from './test-fixtures.mjs';
import { immediateFatalSmoke } from './launch-smoke-fixture.mjs';
import { androidLockOf, devicesForApp, findAndroid, targetEnv } from './lib/android-target.mjs';
import { parseDevices } from './lib/devices.mjs';
import { loadPolicy, parsePolicy, policyFile } from './lib/policy.mjs';
import { parseManifest } from './lib/manifest.mjs';
import { callerHash } from './lib/caller.mjs';
import { parseVersionInfo } from './lib/version.mjs';
import { acquireLease, deployTargetCapMs, listReservations, queueView, readOwner, releaseLease, releaseReservation, reserve, resourceOf, runKey, withLock } from './lib/lock.mjs';
import { readEvents } from './lib/events.mjs';
import { android } from './commands/android.mjs';
import { plan } from './commands/plan.mjs';
import { peekS26 } from './commands/common.mjs';
import { deviceOf } from './commands/deliver.mjs';
import { releaseFinished } from './commands/announce.mjs';
import { targetOf } from './lib/announce.mjs';
import { checkApp } from '../conformance.mjs';
import { androidPreflightTarget } from '../deploy.mjs';
import { seed } from '../registry/seed.mjs';
import { androidPass, latestProblems, linuxContext, qaPass, record, recoverAndroid, settingsFrom, writeMode } from '../catchup/catchup.mjs';
import { parseConfig } from './lib/config.mjs';
import { parseAndroidUser } from './lib/adb.mjs';
import { targetIdentityMismatch } from './lib/target-refusal.mjs';
import { gate } from './commands/gate.mjs';
import * as claims from '../device/claims.mjs';
import { fakeWire } from '../device/wire-fixtures.mjs';
import { createTrack } from '../hub-api/track.mjs';
import { createAsyncAdb } from '../device/async-adb.mjs';
import { observeOffThread } from '../device/observe-thread.mjs';
import { createSnapshot } from '../hub-api/snapshot.mjs';
import { startHubApi } from '../hub-api/server.mjs';

hermetic();
const repo = 'delorenj/holocene';
const signer = '90d276cb82ddb16e72386c5d07c32de35396dc12723c61d9b9e5329703bfca17';
const pkg = 'io.automaticai.holocene';
const resource = 'res-aaos-fixture';
const target = { name: 'AAOS fixture', serial: 'emulator-5554', avd: 'Fixture_API33', adb_port: 5045, user: 10 };
const candidate = { slug: 'holocene-auto', lanes: ['android'], android: { package: pkg, signer_sha256: signer, target: resource } };
const phoneRepo = 'fixture/phone';
const phoneApp = { slug: 'tower-of-lost-things', lanes: ['android'], android: { package: 'io.fixture.phone', signer_sha256: 'a'.repeat(64) } };
const policySource = () => ({
  schema: 1,
  bump: { levels: ['patch', 'minor', 'major'], default: 'patch' },
  event: { per: 'run-attempt', strict: true, catch_up: true, types: ['bloodbank.project.deployment.completed', 'bloodbank.project.deployment.failed'] },
  manifest_schema: [2],
  apps: { [phoneRepo]: structuredClone(phoneApp), [repo]: structuredClone(candidate) },
  callers: { workflow: '.github/workflows/deploy.yml', manifest: 'tools/ci/mobile-deploy.json', accept: [callerHash(readFileSync(new URL('../../templates/deploy.yml', import.meta.url), 'utf8'))] },
  runners: { linux: ['self-hosted', 'Linux'], mac: ['self-hosted', 'macOS'] },
  devices: { absent: 'pending', android_wait_s: 180, ipad_wait_s: 60 },
  delivery: { s3: { bucket: 'builds', public: 'https://s3.delo.sh/builds', write: 'http://127.0.0.1:9012', keep_apk: 5, keep_ipa: 1 }, quickdrop: { dir: 'quickdrop/builds', max_mb: 120, keep: 1 }, release: true },
  mac: { lan_cidr: '192.168.1.0/24', metered_budget_mib: 150, queue_limit_min: 15 },
  catch_up: { android_every_s: 120, ios_every_s: 300, max_failures: 3 },
  queue: { wait_margin_min: 2, hold_allowance_min: { plan: 5, android: 15, ios: 60 }, grace_min: 10, reservation_ceiling_min: 180, deploy_target_lease_max_min: 60, catchup_attempt_s: 5, catchup_pending_wait_min: 30, eta_window_days: 30, eta_low_data_min_holds: 20 },
  registry: { reachability_max_age_s: 60 },
  signals: { starvation_wait_min: 15, away_flag_min: 30, retire_suggest_absent_days: 14, pending_lookback_days: 30 },
  capacity: { admin_hold_min: 240, default_window_days: 14, max_window_days: 30, warmup_h: 24, model_max_pinned_share: 0.2, abandon_flag_share: 0.1, fidelity_band: [0.5, 2], contention_revisit_count: 2, contention_revisit_days: 14 },
  api: { hub_api_port: 8794, host_agent_port: 8795, stream_keepalive_s: 15, peer_connect_timeout_s: 5 },
});
const deviceSource = () => ({
  schema: 1,
  android: { name: 'S26', model: 'SM-S948U', serial: 'R5GL43A7PCH' },
  android_extra: [{ name: 'S24', model: 'FixtureS24', serial: 'FIXTURES24' }],
  android_targets: { [resource]: { ...target } },
  ios: { name: 'iPad', model: 'iPad14,5', udid: '00008112-0000000000000000' },
  apple: { team: 'FIXTURE123', dev_signer_sha1: 'A'.repeat(40), profile_min_days: 1 },
  mac: { host: 'fixture-mac', peer: 'fixture-mac', handoff_dir: 'handoff', handoff_cache: 'cache', outbox: 'outbox', min_free_gib: 1 },
  linux: { host: 'fixture-linux', staging_dir: 'staging' },
});
const manifest = () => ({ schema: 2, project: { slug: candidate.slug, name: 'Holocene Auto' }, version: { read: 'node apps/auto/tools/version.mjs', bump: 'node apps/auto/tools/version.mjs bump' }, android: { package: pkg, export: 'node apps/auto/tools/export.mjs', artifact: 'apps/auto/app/build/outputs/apk/release/app-release.apk', signer_sha256: signer } });
const noLatest = async () => new Response('', { status: 404 });
const json = file => JSON.parse(readFileSync(file, 'utf8'));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hub-aaos-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const out = join(root, 'out');
  const origin = join(root, 'origin.git');
  const tools = join(root, 'sdk/build-tools/35.0.0');
  const bin = join(root, 'bin');
  for (const path of [app, out, tools, bin, join(root, 'hooks'), join(app, 'apps/auto/tools'), join(app, 'apps/auto/app'), join(app, 'tools/ci'), join(app, '.github/workflows')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(root, 'gitconfig'), '[user]\nname = Fixture\nemail = fixture@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0', PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '54', GITHUB_RUN_ATTEMPT: '1', GITHUB_REF: 'refs/heads/main', HUB_REF: 'v1.2.54', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_STAGING: join(root, 'staging'), HUB_DEVICES: join(root, 'devices.json'), HUB_ADB: join(bin, 'adb'), ANDROID_HOME: join(root, 'sdk'), JAVA_HOME: join(root, 'java'), HUB_BB_EMIT: join(bin, 'bb-emit'), HUB_ADB_WAIT_MS: '1', HUB_ADB_LANE_WAIT_MS: '1', AAOS_STATE: root, HUB_QA_DEVICES: process.env.HUB_QA_DEVICES };
  const git = (cwd, args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const put = (path, value) => writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  const exe = (path, source) => { put(path, `#!${process.execPath}\n${source}`); chmodSync(path, 0o755); };
  put(env.HUB_DEVICES, deviceSource());
  const policyPath = join(root, 'policy.json');
  put(policyPath, policySource());
  put(join(app, 'tools/ci/mobile-deploy.json'), manifest());
  put(join(app, '.github/workflows/deploy.yml'), readFileSync(new URL('../../templates/deploy.yml', import.meta.url), 'utf8'));
  put(join(app, 'apps/auto/app/build.gradle.kts'), 'versionName = "0.2.11"\nversionCode = 13\n');
  put(join(app, '.gitignore'), 'apps/auto/app/build/\n');
  put(join(app, 'apps/auto/tools/version.mjs'), `import {readFileSync,writeFileSync} from 'node:fs';
const file='apps/auto/app/build.gradle.kts'; let s=readFileSync(file,'utf8');
let version=/versionName = "([^"]+)"/.exec(s)[1], android_code=Number(/versionCode = (\\d+)/.exec(s)[1]);
if(process.argv[2]==='bump') { const [a,b,c]=version.split('.').map(Number), level=process.argv[3]; const next=level==='major'?[a+1,0,0]:level==='minor'?[a,b+1,0]:[a,b,c+1]; s=s.replace(version,next.join('.')).replace('versionCode = '+android_code,'versionCode = '+(++android_code)); version=next.join('.'); writeFileSync(file,s); }
console.log(JSON.stringify({version,android_code,...(process.argv[2]==='bump'?{files:[file]}:{})}));`);
  put(join(app, 'apps/auto/tools/export.mjs'), `import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
const s=readFileSync('apps/auto/app/build.gradle.kts','utf8'); const dir='apps/auto/app/build/outputs/apk/release'; mkdirSync(dir,{recursive:true});
writeFileSync(dir+'/app-release.apk',JSON.stringify({package:process.env.FIXTURE_PACKAGE||'${pkg}',versionName:/versionName = "([^"]+)"/.exec(s)[1],versionCode:Number(/versionCode = (\\d+)/.exec(s)[1])}));`);
  exe(join(tools, 'apksigner'), `console.log('Signer #1 certificate SHA-256 digest: '+(process.env.FIXTURE_SIGNER||'${signer}'));`);
  exe(join(tools, 'aapt2'), `import{readFileSync}from'node:fs';const p=JSON.parse(readFileSync(process.argv.at(-1),'utf8'));console.log(\`package: name='\${p.package}' versionCode='\${p.versionCode}' versionName='\${p.versionName}'\`);`);
  exe(join(bin, 'bb-emit'), 'process.stdin.resume();');
  exe(join(bin, 'adb'), `import {appendFileSync,readFileSync,existsSync,copyFileSync,rmSync,writeFileSync} from 'node:fs'; import{createHash}from'node:crypto';
const r=process.env.AAOS_STATE, a=process.argv.slice(2); appendFileSync(r+'/adb.log',JSON.stringify({port:process.env.ANDROID_ADB_SERVER_PORT,args:a})+'\\n');
if(!process.env.FIXTURE_PHONE&&process.env.ANDROID_ADB_SERVER_PORT!=='5045')throw Error('wrong server');
if(a[0]==='start-server')process.exit(0);
if(a[0]==='devices'){console.log('List of devices attached\\nR5GL43A7PCH\\tdevice'+(existsSync(r+'/away')||process.env.FIXTURE_PHONE?'':'\\nemulator-5554\\tdevice'));process.exit(0);}
if(a.shift()!=='-s'||a.shift()!==(process.env.FIXTURE_PHONE?'R5GL43A7PCH':'emulator-5554'))throw Error('wrong device');
if(a[0]==='emu'){if(existsSync(r+'/avd-error'))process.exit(42);console.log(existsSync(r+'/identity-output')?readFileSync(r+'/identity-output','utf8'):existsSync(r+'/blank-avd')?'':existsSync(r+'/malformed-avd')?'KO: emulator console unavailable':existsSync(r+'/wrong-avd')?'Other_AVD':'Fixture_API33');process.exit(0);}
if(a[0]==='uninstall'){if(a[1]!=='${pkg}'||a.length!==2)throw Error('wrong uninstall');rmSync(r+'/installed.apk',{force:true});rmSync(r+'/foreign-global',{force:true});console.log('Success');process.exit(0);}
if(a[0]==='install'){if(a[1]!=='-r'||a[2]!=='--user'||a[3]!=='10')throw Error('not an in-place user install');copyFileSync(a[4],r+'/installed.apk');rmSync(r+'/missing-user',{force:true});console.log('Success');process.exit(0);}
if(a[0]==='pull'){copyFileSync(r+'/installed.apk',a[2]);console.log('1 file pulled');process.exit(0);}
if(a.shift()!=='shell')throw Error('unknown');
if(a.join(' ')==='pm has-feature android.hardware.type.automotive'){if(existsSync(r+'/hang-feature')){writeFileSync(r+'/adb-child.pid',String(process.pid));await new Promise(done=>setTimeout(done,30000));}console.log(existsSync(r+'/phone')?'false':'true');process.exit(0);}
if(a.join(' ')==='am get-current-user'){if(existsSync(r+'/user-error'))process.exit(42);console.log(existsSync(r+'/invalid-user')?'unknown':existsSync(r+'/wrong-user')?'0':'10');process.exit(0);}
if(a[0]==='getprop'){if(a[1]==='ro.product.model'&&existsSync(r+'/model-error'))process.exit(42);console.log(a[1]==='ro.product.model'?(existsSync(r+'/identity-output')?readFileSync(r+'/identity-output','utf8'):existsSync(r+'/blank-model')?'':existsSync(r+'/malformed-model')?'error: device offline':existsSync(r+'/wrong-model')?'Other_Model':process.env.FIXTURE_PHONE?'SM-S948U':'Fixture AAOS'):(process.env.FIXTURE_PHONE?'R5GL43A7PCH':'emulator-5554'));process.exit(0);}
if(a[0]==='dumpsys'&&a[1]==='package'){if(existsSync(r+'/installed.apk')){const p=JSON.parse(readFileSync(r+'/installed.apk'));console.log(\`Packages:\\n  Package [\${p.package}] (1):\\n    versionCode=\${p.versionCode}\\n    versionName=\${p.versionName}\\n\`);}process.exit(0);}
if(a[0]==='pm'&&a[1]==='path'){if(a[2]!=='--user'||!['10','0'].includes(a[3])||a[4]!=='${pkg}')throw Error('wrong user/package query');if(a[3]==='10'&&existsSync(r+'/unreadable-user-path'))process.exit(42);if(a[3]==='10'&&(existsSync(r+'/missing-user')||existsSync(r+'/persistent-missing-user')||existsSync(r+'/foreign-global')))process.exit(0);console.log('package:/data/app/fixture/base.apk');process.exit(0);}
if(a[0]==='stat'){console.log('1:2:3:2026-12-12:2026-12-12'+(existsSync(r+'/changed-generation')?'-changed':''));process.exit(0);}
if(a[0]==='sha256sum'){if(!a[1])throw Error('null APK path');console.log(existsSync(r+'/wrong-readback-bytes')?'f'.repeat(64):createHash('sha256').update(readFileSync(r+'/installed.apk')).digest('hex'));process.exit(0);}
if(a[0]==='dumpsys'||a[0].startsWith('dumpsys '))process.exit(0);
throw Error('unknown '+a.join(' '));`);
  git(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(app, ['init', '-q', '-b', 'main']);
  git(app, ['config', 'core.hooksPath', join(root, 'hooks')]);
  git(app, ['add', '--', '.']); git(app, ['commit', '-qm', 'fixture']);
  git(app, ['remote', 'add', 'origin', origin]); git(app, ['push', '-q', 'origin', 'main']);
  env.GITHUB_SHA = git(app, ['rev-parse', 'HEAD']);
  const config = (command, extra = []) => ({ ...parseConfig([command, '--manifest', 'tools/ci/mobile-deploy.json', '--out', out, ...extra], env), cwd: app });
  const install = (versionCode = 12, versionName = '0.2.10') => put(join(root, 'installed.apk'), { package: pkg, versionName, versionCode });
  return { root, app, out, env, git, config, install, put, policyPath, calls: () => existsSync(join(root, 'adb.log')) ? readFileSync(join(root, 'adb.log'), 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

test('strict target policy preserves existing apps when a distinct fixture target is added', () => {
  const base = loadPolicy().policy;
  const fixtureRepo = 'fixture/aaos-policy';
  const fixtureApp = { ...structuredClone(candidate), slug: 'aaos-policy-fixture' };
  const extended = JSON.parse(readFileSync(policyFile, 'utf8')); extended.apps[fixtureRepo] = fixtureApp;
  const p = parsePolicy(JSON.stringify(extended));
  for (const [name, app] of Object.entries(base.apps)) assert.deepEqual(p.apps[name], app);
  assert.deepEqual(p.apps[fixtureRepo], fixtureApp);
  assert.equal(base.apps[fixtureRepo], undefined);
  assert.equal(androidLockOf(candidate), resource);
  assert.equal(deployTargetCapMs(resource, { policy: p }), p.queue.deploy_target_lease_max_min * 60_000);
  for (const value of ['', 'adb', '../s26', 'res-X', ['res-x'], `res-${'x'.repeat(29)}`]) {
    const bad = policySource(); bad.apps[repo].android.target = value;
    assert.throws(() => parsePolicy(JSON.stringify(bad)), /android.target/);
  }
  for (const change of [a => { a.android.signer_sha256 = 'bad'; }, a => { a.android.package = 'bad'; }, a => { a.android.install_target = resource; }]) {
    const bad = policySource(); change(bad.apps[repo]); assert.throws(() => parsePolicy(JSON.stringify(bad)), /policy.json/);
  }
});

test('target declarations seed the existing Registry and same FIFO lock without changing the phone pool', () => {
  const devices = parseDevices(JSON.stringify(deviceSource()));
  const routed = devicesForApp(devices, candidate);
  assert.equal(routed.android.resource, resource);
  assert.equal(resourceOf(resource), resource);
  assert.equal(devicesForApp(devices, phoneApp), devices);
  const seeded = seed(devices, { qaDevices: () => [] });
  assert.deepEqual(seeded.pools.phone.members, ['s24', 's26']);
  assert.equal(seeded.resources.find(r => r.id === resource).lock, resource);
  assert.equal(seeded.resources.find(r => r.id === resource).deploy_target, true);
  const noTarget = deviceSource(); delete noTarget.android_targets;
  assert.throws(() => devicesForApp(noTarget, candidate), /never falling back/);
  const clean = targetEnv({ ANDROID_SERIAL: 'S26', ADB_SERVER_SOCKET: 'tcp:bad', ANDROID_ADB_SERVER_ADDRESS: 'bad' }, target);
  assert.deepEqual(clean, { ANDROID_ADB_SERVER_PORT: '5045' });
  for (const change of [d => { d.android_targets[resource].extra = true; }, d => { d.android_targets[resource].serial = d.android.serial; }, d => { d.android_targets[resource].user = -1; }, d => { d.android_targets[resource].adb_port = '5045'; }, d => { delete d.android_targets[resource].avd; }]) {
    const d = deviceSource(); change(d); assert.throws(() => parseDevices(JSON.stringify(d)), /devices.json/);
  }
});

test('monorepo manifest paths and pins are strict, and canonical caller conformance has no AAOS exception', () => {
  const m = manifest(); assert.deepEqual(parseManifest(JSON.stringify(m)), m);
  for (const change of [m => { m.android.artifact = '../escape.apk'; }, m => { m.android.artifact = '/escape.apk'; }, m => { m.android.artifact = 'apps/auto/../../escape.apk'; }, m => { m.android.artifact = 'app.aab'; }, m => { m.android.target = resource; }, m => { m.version.path = 'apps/auto'; }, m => { m.android.signer_sha256 = 'bad'; }]) {
    const bad = manifest(); change(bad); assert.throws(() => parseManifest(JSON.stringify(bad)), /mobile-deploy.json/);
  }
  assert.deepEqual(parseVersionInfo('{"version":"0.2.12","android_code":14,"files":["apps/auto/app/build.gradle.kts"]}', { needFiles: true }).files, ['apps/auto/app/build.gradle.kts']);
  assert.throws(() => parseVersionInfo('{"version":"0.2.12","files":["apps/auto/../../../x"]}', { needFiles: true }), /outside the checkout/);
  const p = parsePolicy(JSON.stringify(policySource()));
  const files = new Map([[p.callers.workflow, readFileSync(new URL('../../templates/deploy.yml', import.meta.url), 'utf8')], [p.callers.manifest, JSON.stringify(m)]]);
  const check = () => checkApp({ repo, app: candidate, policy: p, read: path => { if (!files.has(path)) throw Error('missing'); return files.get(path); }, list: () => [...files.keys()].filter(path => path.startsWith('.github/workflows/')) });
  assert.deepEqual(check(), []);
  files.set('.github/workflows/web.yml', 'jobs:\n  bypass:\n    uses: delorenj/mobile-deploy-hub/.github/workflows/mobile-deploy.yml@v1\n');
  assert.ok(check().some(problem => /only .github\/workflows\/deploy.yml/.test(problem)));
  files.delete('.github/workflows/web.yml'); files.set(p.callers.workflow, files.get(p.callers.workflow).replace('@v1', '@main'));
  assert.ok(check().some(problem => /not an accepted copy/.test(problem)));
});

test('target discovery checks AVD, AAOS feature and foreground user; a phone is never a substitute', async () => {
  assert.equal(parseAndroidUser('10\n'), 10);
  for (const value of ['', ' ', 'unknown', '-1', '1.5']) assert.ok(Number.isNaN(parseAndroidUser(value)));
  const devices = devicesForApp(deviceSource(), candidate);
  const adb = { startServer() {}, devices: () => [{ id: 'R5GL43A7PCH', state: 'device' }, { id: target.serial, state: 'device' }], avd: () => target.avd, feature: () => 'true', currentUser: () => 10 };
  assert.equal(await findAndroid(adb, devices), target.serial);
  await assert.rejects(findAndroid({ ...adb, avd: () => 'other' }, devices), /AVD/);
  await assert.rejects(findAndroid({ ...adb, feature: () => 'false' }, devices), /not Android Automotive/);
  await assert.rejects(findAndroid({ ...adb, currentUser: () => 0 }, devices), /foreground user/);
  await assert.rejects(findAndroid({ ...adb, devices: () => [{ id: 'R5GL43A7PCH', state: 'device' }] }, devices, { waitMs: 0 }), e => e.code === 'HUB_PHONE_AWAY');
  const peek = peekS26({ lease: { device: { adb_id: 'R5GL43A7PCH', adb_port: 5037 } }, manifest: manifest(), devices, adbRunner: () => assert.fail('leased AAOS must not query the phone'), log() {} });
  assert.equal(peek.state, 'unknown');
  assert.equal(androidPreflightTarget(() => JSON.stringify(policySource()), repo, 'v1').id, resource);
  assert.equal(androidPreflightTarget(() => { throw Error('offline'); }, repo, 'v1').kind, 'unknown');
});

test('MOBI-76 real plan releases a wrong-user reservation and the next run and failed rerun take a fresh place', async t => {
  const f = fixture(t);
  const other = { ...f.env, GITHUB_RUN_ID: '55' };
  const before = f.git(f.root, ['--git-dir', join(f.root, 'origin.git'), 'rev-parse', 'main']);
  reserve(resource, { env: f.env, log() {} });
  reserve(resource, { env: other, now: () => Date.now() + 1000, log() {} });
  f.put(join(f.root, 'wrong-user'), '');
  const releases = [];
  await assert.rejects(plan(f.config('plan', ['--dry-run', 'false']), { env: f.env, home: f.root, policyFile: f.policyPath, fetchImpl: noLatest, releaser: (name, options) => { releases.push([name, options.reason]); return releaseReservation(name, options); }, log() {} }), e => /foreground user/.test(e.message) && e.refused === 'android-target');
  assert.deepEqual(releases, [[resource, 'refused']]);
  assert.deepEqual(listReservations(resource, { env: f.env }).map(r => r.key), [runKey(other)], 'only the refusing run is released');
  assert.ok(readEvents({ env: f.env }).some(e => e.event === 'release' && e.hold_kind === 'reservation' && e.run_key === runKey(f.env) && e.reason === 'refused'));
  assert.equal(f.git(f.root, ['--git-dir', join(f.root, 'origin.git'), 'rev-parse', 'main']), before);
  assert.equal(f.git(f.app, ['tag', '--list']), '');
  assert.equal(json(join(f.out, 'plan/hub-receipt-plan.json')).refused, 'android-target');
  rmSync(join(f.root, 'wrong-user'));
  // The contender holds its eligible place while the failed run's plan rerun enters as a new FIFO ticket.
  let entered, releaseHold;
  const holding = new Promise(resolve => { entered = resolve; });
  const unblock = new Promise(resolve => { releaseHold = resolve; });
  const contender = withLock(resource, async () => { entered(); await unblock; }, { env: other, timeoutMs: 5000, pollMs: 10, endsReservation: true, log() {} });
  const rerun = { ...f.env, GITHUB_RUN_ATTEMPT: '2' };
  let planned, pending;
  try {
    await Promise.race([holding, new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('contender failed to acquire')), 5000); timer.unref(); })]);
    assert.equal(readOwner(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)).run, other.GITHUB_RUN_ID);
    pending = plan(f.config('plan'), { env: rerun, home: f.root, policyFile: f.policyPath, fetchImpl: noLatest, log() {} });
    pending.catch(() => {});
    let queue = [];
    for (let i = 0; i < 200; i += 1) {
      queue = queueView(resource, { env: rerun });
      if (queue.some(entry => entry.run === rerun.GITHUB_RUN_ID && entry.kind === 'job')) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(listReservations(resource, { env: rerun }).some(r => r.key === runKey(rerun)), false);
    const own = queue.filter(entry => entry.run === rerun.GITHUB_RUN_ID);
    assert.equal(own.length, 1, JSON.stringify(queue));
    assert.equal(own[0].kind, 'job');
    assert.equal(own[0].place, 1);
    assert.equal(readOwner(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)).run, other.GITHUB_RUN_ID);
    releaseHold();
    await contender;
    planned = await pending;
  } finally { releaseHold(); await contender; if (pending) await pending.catch(() => {}); }
  assert.equal(planned.version, '0.2.12');
  assert.equal(listReservations(resource, { env: rerun }).length, 0);
});

test('MOBI-76 target refusals are explicit; failed and malformed probes remain transient', async t => {
  const f = fixture(t);
  const opts = { env: f.env, home: f.root, policyFile: f.policyPath, fetchImpl: noLatest, log() {} };
  for (const marker of ['wrong-avd', 'phone']) {
    reserve(resource, { env: f.env, log() {} });
    f.put(join(f.root, marker), '');
    await assert.rejects(plan(f.config('plan'), opts), e => e.refused === 'android-target');
    assert.equal(listReservations(resource, { env: f.env }).length, 0, marker);
    rmSync(join(f.root, marker));
  }
  const noTarget = deviceSource(); delete noTarget.android_targets;
  f.put(f.env.HUB_DEVICES, noTarget);
  reserve(resource, { env: f.env, log() {} });
  await assert.rejects(plan(f.config('plan'), opts), e => e.refused === 'android-target' && /not declared/.test(e.message));
  assert.equal(listReservations(resource, { env: f.env }).length, 0);
  f.put(f.env.HUB_DEVICES, deviceSource());
  for (const marker of ['user-error', 'invalid-user']) {
    const first = reserve(resource, { env: f.env, log() {} });
    f.put(join(f.root, marker), '');
    await assert.rejects(plan(f.config('plan'), opts), e => !e.refused);
    const rerun = { ...f.env, GITHUB_RUN_ATTEMPT: '2' };
    assert.equal(reserve(resource, { env: rerun, log() {} }).status, 'reused');
    assert.equal(listReservations(resource, { env: rerun })[0].reserved_at, first.reservation.reserved_at);
    rmSync(join(f.root, marker));
    const planned = await plan(f.config('plan'), { ...opts, env: rerun });
    assert.equal(planned.version, '0.2.12');
    assert.equal(listReservations(resource, { env: rerun }).length, 1);
    releaseReservation(resource, { env: rerun });
  }
  const devices = devicesForApp(deviceSource(), candidate);
  const adb = { startServer() {}, devices: () => [{ id: target.serial, state: 'device' }], avd: () => target.avd, feature: () => 'true', currentUser: () => 10, prop: () => 'wrong' };
  await assert.rejects(findAndroid(adb, { ...devices, android: { ...devices.android, model: 'expected' } }), e => e.refused === 'android-target');
  await assert.rejects(findAndroid({ ...adb, avd: () => '' }, devices), e => !e.refused);
  await assert.rejects(findAndroid({ ...adb, feature: () => 'unknown' }, devices), e => !e.refused);
  const phone = { startServer() {}, devices: () => [{ id: 'phone', state: 'device' }], prop: (_id, name) => name === 'ro.serialno' ? 'SERIAL' : 'wrong' };
  await assert.rejects(findAndroid(phone, { android: { serial: 'SERIAL', model: 'expected' } }), e => e.refused === 'android-target');
});

test('MOBI-76 identity evidence excludes ambiguous statuses without discarding real names', () => {
  for (const kind of ['avd', 'model']) {
    for (const status of ['OK', 'ko', 'device offline', 'device unauthorized', 'device not found']) {
      assert.throws(() => targetIdentityMismatch(status, status, kind, 'identity'), e => !e.refused, `${kind}: ${status}`);
    }
    for (const name of ['OK_Pixel', 'Device-Offline-Edition']) {
      targetIdentityMismatch(name, name, kind, 'identity');
      assert.throws(() => targetIdentityMismatch(name, 'expected', kind, 'identity'), e => e.refused === 'android-target');
    }
  }
});

test('MOBI-76 plan retains reservations for inconclusive AVD and model reads on emulator and phone', async t => {
  for (const kind of ['avd', 'emulator-model', 'phone-model']) {
    const f = fixture(t);
    const env = { ...f.env };
    let lock = resource;
    if (kind === 'phone-model') {
      env.FIXTURE_PHONE = '1';
      const p = policySource(); delete p.apps[repo].android.target; f.put(f.policyPath, p);
      lock = 'adb';
    } else if (kind === 'emulator-model') {
      const devices = deviceSource(); devices.android_targets[resource].model = 'Fixture AAOS'; f.put(env.HUB_DEVICES, devices);
    }
    const markers = kind === 'avd' ? ['malformed-avd', 'blank-avd', 'avd-error'] : ['malformed-model', 'blank-model', 'model-error'];
    for (const marker of markers) {
      const claim = reserve(lock, { env, log() {} });
      f.put(join(f.root, marker), '');
      await assert.rejects(plan(f.config('plan'), { env, home: f.root, policyFile: f.policyPath, fetchImpl: noLatest, log() {} }), e => !e.refused, `${kind}: ${marker}`);
      assert.equal(listReservations(lock, { env })[0].reserved_at, claim.reservation.reserved_at, `${kind}: ${marker}`);
      rmSync(join(f.root, marker));
      releaseReservation(lock, { env });
    }
    const diagnostics = kind === 'avd' ? ['OK', 'KO'] : ['device offline', 'device unauthorized', 'device not found', 'no devices found', 'offline', 'unauthorized', 'unknown'];
    for (const output of diagnostics) {
      const claim = reserve(lock, { env, log() {} });
      f.put(join(f.root, 'identity-output'), output);
      await assert.rejects(plan(f.config('plan'), { env, home: f.root, policyFile: f.policyPath, fetchImpl: noLatest, log() {} }), e => !e.refused, `${kind}: ${output}`);
      assert.equal(listReservations(lock, { env })[0].reserved_at, claim.reservation.reserved_at, `${kind}: ${output}`);
      rmSync(join(f.root, 'identity-output'));
      releaseReservation(lock, { env });
    }
    const mismatch = kind === 'avd' ? 'wrong-avd' : 'wrong-model';
    reserve(lock, { env, log() {} }); f.put(join(f.root, mismatch), '');
    await assert.rejects(plan(f.config('plan'), { env, home: f.root, policyFile: f.policyPath, fetchImpl: noLatest, log() {} }), e => e.refused === 'android-target', kind);
    assert.equal(listReservations(lock, { env }).length, 0, kind);
  }
});

test('monorepo plan rehearses only Auto version files; Android dry run targets AAOS and never installs', async t => {
  const f = fixture(t); f.install();
  const before = f.env.GITHUB_SHA;
  const planned = await plan(f.config('plan'), { env: f.env, home: f.root, policyFile: f.policyPath, fetchImpl: noLatest, log() {} });
  assert.deepEqual([planned.version, planned.android_code, planned.bumped], ['0.2.12', 14, false]);
  assert.equal(f.git(f.root, ['--git-dir', join(f.root, 'origin.git'), 'rev-parse', 'main']), before);
  assert.equal(f.git(f.app, ['status', '--porcelain']), '');
  const receipt = json(join(f.out, 'plan/hub-receipt-plan.json'));
  assert.deepEqual(receipt.bump.files, ['apps/auto/app/build.gradle.kts']);
  assert.equal(receipt.devices.android_target, resource);
  const lane = await android(f.config('android', ['--version', planned.version, '--android-code', String(planned.android_code), '--build-sha', planned.build_sha, '--bump-patch', planned.bump_patch]), { env: f.env, home: f.root, policyFile: f.policyPath, log() {} });
  assert.equal(lane.delivery.resource, resource);
  assert.equal(lane.delivery.verified, false);
  assert.ok(f.calls().every(call => call.port === '5045' && !call.args.includes('R5GL43A7PCH')));
  assert.ok(!f.calls().some(call => call.args.includes('install')));
});

test('signed APK identity, signer, in-place AAOS install and byte readback; no Quickdrop or Play dependency', async t => {
  const f = fixture(t); f.install();
  const config = f.config('android', ['--dry-run', 'false', '--version', '0.2.11', '--android-code', '13', '--build-sha', f.env.GITHUB_SHA]);
  const lane = await android(config, { env: f.env, home: f.root, policyFile: f.policyPath, smoke: async () => {}, log() {}, quickdropLink: () => assert.fail('AAOS must not enter phone Quickdrop') });
  assert.equal(lane.delivery.status, 'installed'); assert.equal(lane.delivery.verified, true);
  assert.equal(lane.quickdrop.status, 'skipped');
  assert.ok(f.calls().some(call => call.args.slice(2, 6).join(' ') === 'install -r --user 10'));
  assert.equal(json(join(f.root, 'installed.apk')).versionCode, 13);
  const routed = devicesForApp(deviceSource(), candidate);
  assert.equal(deviceOf(routed.android, { outcome: 'success', delivery: lane.delivery }, { stamp: new Date().toISOString() }).name, target.name);
  assert.equal(targetOf({ android: true }, routed).name, target.name);
  const released = [];
  releaseFinished({ env: f.env, devices: routed, needs: { android: { result: 'success' } }, releaser: name => { released.push(name); return { status: 'released' }; }, log() {} });
  assert.deepEqual(released, [resource]);
});

test('wrong artifact identity/signer and target identity refuse before install; newer target refuses downgrade', async t => {
  const f = fixture(t); f.install(99, '9.9.9');
  const config = f.config('android', ['--dry-run', 'false', '--version', '0.2.11', '--android-code', '13', '--build-sha', f.env.GITHUB_SHA]);
  const run = env => android(config, { env, home: f.root, policyFile: f.policyPath, log() {} });
  await assert.rejects(run({ ...f.env, FIXTURE_SIGNER: 'a'.repeat(64) }), /signer/i);
  await assert.rejects(run({ ...f.env, FIXTURE_PACKAGE: 'wrong.package' }), /APK is wrong.package/);
  await assert.rejects(run(f.env), /above the planned/);
  f.put(join(f.root, 'wrong-avd'), ''); await assert.rejects(run(f.env), /AVD/);
  assert.ok(!f.calls().some(call => call.args.includes('install')));
});

test('absent and busy AAOS lanes remain pending under the Resource queue, never S26', async t => {
  const f = fixture(t);
  const config = f.config('android', ['--dry-run', 'false', '--version', '0.2.11', '--android-code', '13', '--build-sha', f.env.GITHUB_SHA]);
  f.put(join(f.root, 'away'), '');
  const away = await android(config, { env: f.env, home: f.root, policyFile: f.policyPath, log() {} });
  assert.equal(away.delivery.status, 'pending');
  const lease = await acquireLease(resource, { env: f.env, id: 'aaos-holder', holder: 'fixture', why: 'AAOS contention regression', forMs: 60_000, log() {} });
  try {
    const busy = await android(config, { env: f.env, home: f.root, policyFile: f.policyPath, log() {}, lockOptions: { timeoutMs: 5, pollMs: 1 } });
    assert.equal(busy.delivery.status, 'pending');
    assert.ok([...readEvents({ env: f.env })].some(e => e.lock === resource && e.event === 'timeout'));
  } finally { releaseLease(resource, lease.lease_id, { env: f.env }); }
  assert.ok(!f.calls().some(call => call.args.includes('install')));
});

test('delayed catch-up uses AAOS lock/server/user and QA never installs the AAOS app', async t => {
  const f = fixture(t); f.install();
  const bytes = JSON.stringify({ package: pkg, versionName: '0.2.11', versionCode: 13 });
  const apk = join(f.root, 'candidate.apk'); f.put(apk, bytes);
  const block = { ...sampleLatest().android, package: pkg, version: '0.2.11', code: 13, signer_sha256: signer, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: Buffer.byteLength(bytes), key: 'holocene-auto/0.2.11/holocene-auto-0.2.11-13.apk', url: 'https://s3.delo.sh/builds/holocene-auto/0.2.11/holocene-auto-0.2.11-13.apk', quickdrop: null, device: { ...sampleLatest().android.device, name: target.name, model: target.name }, run: { ...sampleLatest().run, repo } };
  const latest = sampleLatest({ slug: candidate.slug, name: 'Holocene Auto', version: block.version, android: block, ios: null, run: block.run });
  const p = parsePolicy(JSON.stringify(policySource())); p.apps = { [repo]: p.apps[repo] };
  writeMode('live', { env: f.env, home: f.root });
  const events = [], locks = [];
  const ctx = linuxContext({ env: f.env, home: f.root, devices: deviceSource(), settings: settingsFrom(p), fetchImpl: noLatest, writer: { putJson() {} }, log() {}, emit: e => events.push(e), pages() {}, adbWaitMs: 1, lockWaitMs: 5 });
  ctx.store = { latest: async () => latest, inflight: async () => null, url: () => block.url };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch?.(); };
  ctx.fetchApk = async () => apk; ctx.checkApk = () => {};
  ctx.lock = async (name, fn) => { locks.push(name); return fn(); };
  ctx.record = async () => ({ changed: true });
  ctx.findPhone = () => assert.fail('AAOS must never discover S26');
  const done = await androidPass(ctx);
  assert.equal(done.results[0].kind, 'installed'); assert.equal(done.errors, 0);
  assert.ok(locks.includes(resource)); assert.ok(!locks.includes('adb'));
  assert.ok(!f.calls().some(call => call.args.includes('R5GL43A7PCH')));
  let qaOpened = false;
  ctx.qaPhones = () => ({ problems: [], phones: [{ name: 'QA', lock: 's24', serial: 'QA', allowed_users: [0] }] });
  ctx.qaAdb = () => { qaOpened = true; assert.fail('AAOS must never open a QA phone'); };
  assert.equal((await qaPass(ctx)).errors, 0);
  assert.equal(qaOpened, false);
});

test('gate reserves the selected AAOS Resource and rejects invalid monorepo manifests before any bump hook', async t => {
  const f = fixture(t);
  f.env.GITHUB_WORKFLOW_REF = `${repo}/.github/workflows/deploy.yml@refs/heads/main`;
  const run = () => gate(f.config('gate'), { env: f.env, home: f.root, policyFile: f.policyPath, fetchImpl: noLatest, s3Factory: () => ({ putText() {}, remove() {} }), log() {} });
  await run();
  assert.equal(listReservations(resource, { env: f.env }).length, 1);
  assert.equal(listReservations('adb', { env: f.env }).length, 0);
  assert.equal(releaseReservation(resource, { env: f.env }).status, 'released');
  for (const change of [m => { m.android.artifact = '../escape.apk'; }, m => { m.version.root = 'apps/auto'; }, m => { m.android.signer_sha256 = 'bad'; }, m => { m.android.package = 'wrong.package'; }]) {
    const bad = manifest(); change(bad); f.put(join(f.app, 'tools/ci/mobile-deploy.json'), bad);
    await assert.rejects(run(), /HUB_GATE_REFUSED/);
    assert.equal(f.git(f.app, ['rev-parse', 'HEAD']), f.env.GITHUB_SHA);
    assert.match(readFileSync(join(f.app, 'apps/auto/app/build.gradle.kts'), 'utf8'), /versionCode = 13/);
  }
});

test('broker AAOS takes use the target server and the same reservation FIFO as deployment', async t => {
  const f = fixture(t);
  const policy = parsePolicy(JSON.stringify(policySource()));
  const fleet = claims.fleetOf(deviceSource());
  const ports = [];
  const ctx = claims.createContext({ env: f.env, fleet, policy, adbFactory: ({ env }) => {
    ports.push(env.ANDROID_ADB_SERVER_PORT);
    return { startServer() {}, devices: () => [{ id: target.serial, state: 'device' }], avd: () => target.avd, feature: () => 'true', currentUser: () => 10 };
  } });
  const options = { holder: 'fixture', why: 'AAOS broker verification', forMs: 60_000, waitMs: 0, id: 'aaos-broker', holderPid: null, noConnect: false, phoneWaitMs: 1 };
  const resolved = claims.resolve(resource, { env: f.env, fleet, ids: false });
  const taken = await claims.take(resolved, options, ctx);
  assert.equal(taken.phone.lock, resource);
  assert.equal(taken.device.adb_id, target.serial);
  assert.deepEqual(ports, ['5045']);
  assert.equal(claims.leaseExports(taken).ANDROID_ADB_SERVER_PORT, '5045');
  assert.equal(claims.resolve('phone', { env: f.env, fleet, ids: false }).members.some(p => p.lock === resource), false);
  releaseLease(resource, taken.lease.lease_id, { env: f.env });
  reserve(resource, { env: f.env, policy, now: () => Date.now() - 1000, log() {} });
  assert.equal(queueView(resource, { env: f.env })[0].kind, 'reservation');
  await assert.rejects(acquireLease(resource, { env: { ...f.env, GITHUB_RUN_ID: '55' }, policy, id: 'behind-deploy', holder: 'fixture', why: 'FIFO', forMs: 60_000, waitMs: 1, pollMs: 1, log() {} }), error => error.code === 'HUB_LOCK_TIMEOUT');
  await withLock(resource, async () => {}, { env: f.env, timeoutMs: 100, endsReservation: true, log() {} });
  assert.equal(listReservations(resource, { env: f.env }).length, 0);
  reserve(resource, { env: f.env, policy, log() {} });
  assert.equal(claims.releaseReservations({ key: runKey(f.env) }, ctx)[0].name, resource);
});

test('read-only broker presence queries the target port; the phone track never claims an AAOS reading', async t => {
  const f = fixture(t);
  const ports = [];
  const wire = fakeWire({ listed: [{ id: target.serial, state: 'device' }] });
  const ctx = claims.createContext({ env: f.env, inventory: () => ({ adb_servers: [{ port: 5045 }] }), adbWire: (port, options) => { ports.push(port); return wire(port, options); } });
  const readings = await claims.phoneReadings(claims.fleetOf(deviceSource()), ctx);
  assert.equal(readings.get('aaos-fixture'), 'reachable');
  assert.equal(readings.get('s26'), 'unknown');
  assert.deepEqual(ports, [5045]);
  const snapshot = createSnapshot({ env: f.env, now: () => 100000, observe: async () => ({ inventory: { adb_servers: [{ port: 5045 }], emulators: [], xvfb: [] }, adb: { port: 5037, note: 'not observed', listed: [], serials: new Map(), checked_at: null }, adb_by_port: new Map([[5045, { port: 5045, note: null, listed: [{ id: target.serial, state: 'device' }], serials: new Map() }]]) }) });
  await snapshot.ready();
  const mixed = claims.createContext({ env: f.env, fleet: claims.fleetOf(deviceSource()), policy: loadPolicy(f.policyPath).policy, now: () => 100000, inventory: snapshot.inventory, adbQuery: snapshot.adbQuery, adbWire: () => assert.fail('snapshot consumers never open a query') });
  const view = await claims.statusView('linux', { audience: 'local' }, mixed);
  const reading = name => view.phones.find(phone => phone.device === name).reachability;
  assert.deepEqual([reading('s26').checked_at, reading('s26').stale], [null, true]);
  assert.deepEqual([reading('aaos-fixture').state, reading('aaos-fixture').checked_at, reading('aaos-fixture').stale], ['reachable', new Date(100000).toISOString(), false]);
  let handlers;
  let tracked;
  const records = seed(deviceSource(), { qaDevices: () => [] }).resources;
  const track = createTrack({ env: f.env, records: () => records, snapshot: { read: () => ({ inventory: { adb_servers: [{ port: 5037 }] } }), track() {} }, readings: { track: entries => { tracked = entries; } }, open: (port, callbacks) => { handlers = callbacks; return { close() {} }; } });
  track.ensure(); handlers.onDevices([{ id: target.serial, state: 'device' }]);
  assert.ok(tracked.every(entry => entry.id !== resource));
  track.stop();
});

const delay = ms => new Promise(done => setTimeout(done, ms));
async function until(predicate, message, ms = 6000) {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, message);
    await delay(10);
  }
}
const laneConfig = f => f.config('android', ['--dry-run', 'false', '--version', '0.2.11', '--android-code', '13', '--build-sha', f.env.GITHUB_SHA]);

test('MOBI-63 target crash after byte readback fails the lane and its receipt', async t => {
  const f = fixture(t); f.install();
  const smoke = async args => {
    assert.equal(args.id, target.serial); assert.equal(args.pkg, pkg); assert.equal(args.user, 10);
    assert.equal(typeof args.adb.smokeCall, 'function');
    assert.ok(f.calls().some(call => call.args.includes('sha256sum')));
    assert.ok(readOwner(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)));
    return immediateFatalSmoke()(args);
  };
  await assert.rejects(android(laneConfig(f), { env: f.env, home: f.root, policyFile: f.policyPath, smoke, log() {} }), /VerifyError/);
  const receipt = json(join(f.out, 'android', 'hub-receipt-android.json'));
  assert.equal(receipt.outcome, 'failure');
  assert.deepEqual([receipt.delivery.status, receipt.delivery.verified], ['crashed', false]);
  assert.match(receipt.delivery.reason, /VerifyError/);
});

for (const state of ['missing-user', 'matching-user', 'other-bytes', 'persistent-missing-user', 'wrong-readback-bytes']) {
  test(`equal global Android code requires pinned-user package and byte readback: ${state}`, async t => {
    const f = fixture(t); f.install(13, '0.2.11');
    if (state === 'other-bytes') f.put(join(f.root, 'installed.apk'), JSON.stringify({ package: pkg, versionName: '0.2.11', versionCode: 13, salt: 'old bytes' }));
    else if (state !== 'matching-user') f.put(join(f.root, state), '');
    const run = () => android(laneConfig(f), { env: f.env, home: f.root, policyFile: f.policyPath, smoke: async () => {}, log() {} });
    if (state === 'persistent-missing-user') await assert.rejects(run(), /readback: .*no package for Android user 10/);
    else if (state === 'wrong-readback-bytes') await assert.rejects(run(), /readback: base.apk .*sha256/);
    else {
      const lane = await run();
      assert.deepEqual([lane.delivery.status, lane.delivery.verified], ['installed', true]);
    }
    const installs = f.calls().filter(call => call.args.includes('install'));
    assert.equal(installs.length, state === 'matching-user' ? 0 : 1);
    assert.ok(f.calls().every(call => call.port === '5045'));
    for (const call of f.calls().filter(call => call.args.includes('path'))) assert.deepEqual(call.args.slice(4, 7), ['path', '--user', '10']);
    assert.ok(!f.calls().some(call => call.args.includes('sha256sum') && !call.args.at(-1)));
  });
}

test('actual async-adb broker takes and held plans use the target Resource; cancellation kills its child and frees the lock', async t => {
  const f = fixture(t);
  const policy = loadPolicy(f.policyPath).policy;
  const fleet = claims.fleetOf(deviceSource());
  const ctx = claims.createContext({ env: f.env, fleet, devices: deviceSource(), policy });
  const resolved = claims.resolve(resource, { env: f.env, fleet, ids: false });
  const options = { holder: 'fixture', why: 'async target verification', forMs: 60000, waitMs: 0, id: 'async-aaos-broker', holderPid: null, noConnect: false, phoneWaitMs: 1 };
  const taken = await claims.take(resolved, options, ctx);
  try {
    assert.deepEqual([taken.device.adb_id, taken.device.adb_port], [target.serial, 5045]);
    assert.equal(readOwner(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)).device.adb_id, target.serial);
    const before = f.calls().length;
    assert.equal((await plan(f.config('plan'), { env: f.env, home: f.root, policyFile: f.policyPath, fetchImpl: noLatest, log() {} })).android_code, 14);
    assert.equal(f.calls().length, before, 'held target plan never queries adb');
  } finally { releaseLease(resource, taken.lease.lease_id, { env: f.env }); }
  f.put(join(f.root, 'hang-feature'), '');
  const stop = new AbortController();
  t.after(() => stop.abort());
  const pending = claims.take(resolved, { ...options, id: 'cancel-aaos', signal: stop.signal }, { ...ctx, adbFactory: createAsyncAdb });
  const refused = assert.rejects(pending, error => error.name === 'AbortError');
  const pidFile = join(f.root, 'adb-child.pid');
  await until(() => existsSync(pidFile), 'real target feature child started');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const at = performance.now();
  stop.abort();
  await refused;
  assert.ok(performance.now() - at < 1000, 'cancellation does not wait for the 30s adb timeout');
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'aborted adb child exited');
  assert.equal(readOwner(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)), null);
  assert.ok(f.calls().every(call => call.port === '5045'));
});

test('absent-target discovery uses an abort-aware default poll timer', async () => {
  const stop = new AbortController();
  let listed = false;
  const pending = findAndroid({ startServer() {}, devices() { listed = true; return []; } }, { android: { ...target, resource } }, { waitMs: 10000, pollMs: 3000, signal: stop.signal });
  const rejected = assert.rejects(pending, error => error.name === 'AbortError');
  await until(() => listed, 'target discovery listed devices');
  await delay(0);
  const at = performance.now();
  stop.abort();
  await rejected;
  assert.ok(performance.now() - at < 1000, 'the default timer must not wait out the 3s poll after abort');
});

for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`CLI ${signal} during absent-target polling exits promptly with its Resource released`, async t => {
    const f = fixture(t); f.put(join(f.root, 'away'), '');
    const polling = join(f.root, 'polling.json');
    const wrapper = join(f.root, 'poll-cli.mjs');
    f.put(wrapper, `import { main } from ${JSON.stringify(new URL('../device/hub-device.mjs', import.meta.url).href)};
import { sleep } from ${JSON.stringify(new URL('./lib/pause.mjs', import.meta.url).href)};
import { loadPolicy } from ${JSON.stringify(new URL('./lib/policy.mjs', import.meta.url).href)};
import { writeFileSync } from 'node:fs';
process.exitCode = await main(${JSON.stringify(['lease', resource, '--for', '1m', '--why', 'absent target poll cancellation', '--wait', '10s', '--id', 'poll-abort'])}, {
  policy: loadPolicy(${JSON.stringify(f.policyPath)}).policy, hostKey: () => 'linux',
  sleep: (ms, signal) => { writeFileSync(${JSON.stringify(polling)}, JSON.stringify({ ms, has_signal: signal !== undefined })); return sleep(ms, signal); },
});`);
    const child = spawn(process.execPath, [wrapper], { env: { ...f.env, HOME: f.root, HUB_DEVICE_HOME: f.root, HUB_DEVICE_POLL_MS: '3000' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
    await until(() => existsSync(polling), `CLI entered its absent-target poll: ${stderr}`);
    assert.equal(json(polling).ms, 3000);
    assert.equal(readOwner(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)).lease_id, 'poll-abort');
    const callsBefore = f.calls().length;
    const at = performance.now();
    assert.ok(child.kill(signal));
    const result = await exited;
    const elapsed = Math.round(performance.now() - at);
    assert.deepEqual(result, { code: expected, signal: null }, stderr);
    assert.ok(elapsed < 1000, `${signal} waited ${elapsed}ms for the 3s discovery poll`);
    assert.equal(readOwner(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)), null);
    assert.equal(existsSync(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)), false);
    assert.deepEqual(queueView(resource, { env: f.env }), []);
    assert.equal(stdout, '', 'aborted discovery exports no lease environment');
    assert.equal(json(polling).has_signal, true, 'the real poll timer receives the CLI abort signal');
    assert.equal(f.calls().length, callsBefore, 'abort never starts another discovery attempt');
    assert.ok(f.calls().every(call => call.port === '5045'));
    console.log('AAOS_CLI_POLL_ABORT', JSON.stringify({ signal, exit: result.code, abort_ms: elapsed, resource_released: true }));
  });
}

function catchupFixture(t) {
  const f = fixture(t); f.install();
  const bytes = JSON.stringify({ package: pkg, versionName: '0.2.11', versionCode: 13 });
  const apk = join(f.root, 'candidate.apk'); f.put(apk, bytes);
  const block = { ...sampleLatest().android, package: pkg, version: '0.2.11', code: 13, signer_sha256: signer, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: Buffer.byteLength(bytes), key: 'holocene-auto/0.2.11/holocene-auto-0.2.11-13.apk', url: 'https://s3.delo.sh/builds/holocene-auto/0.2.11/holocene-auto-0.2.11-13.apk', quickdrop: null, device: { ...sampleLatest().android.device, name: target.name, model: target.name }, run: { ...sampleLatest().run, repo } };
  const latest = sampleLatest({ slug: candidate.slug, name: 'Holocene Auto', version: block.version, android: block, ios: null, run: block.run });
  const policy = loadPolicy(f.policyPath).policy;
  writeMode('live', { env: f.env, home: f.root });
  const ctx = linuxContext({ env: f.env, home: f.root, devices: deviceSource(), settings: settingsFrom(policy), fetchImpl: noLatest, writer: { putJson() {} }, log() {}, emit() {}, pages() {}, adbWaitMs: 1, lockWaitMs: 200 });
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch?.(); };
  ctx.fetchApk = async () => apk; ctx.checkApk = () => {};
  ctx.record = async () => ({ changed: true });
  return { f, ctx, latest, block };
}
for (const state of ['missing-user', 'matching-user', 'other-bytes', 'persistent-missing-user', 'wrong-readback-bytes']) {
  test(`catch-up equal global code verifies the pinned-user package and bytes: ${state}`, async t => {
    const { f, ctx, latest, block } = catchupFixture(t);
    f.install(13, '0.2.11');
    if (state === 'other-bytes') f.put(join(f.root, 'installed.apk'), JSON.stringify({ package: pkg, versionName: '0.2.11', versionCode: 13, salt: 'old bytes' }));
    else if (state !== 'matching-user') f.put(join(f.root, state), '');
    ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
    ctx.store = { latest: async () => latest, inflight: async () => null, url: () => block.url };
    const done = await androidPass(ctx);
    const failed = ['persistent-missing-user', 'wrong-readback-bytes'].includes(state);
    assert.equal(done.errors, failed ? 1 : 0);
    assert.equal(done.results[0].kind, failed ? 'failure' : state === 'matching-user' ? 'confirmed' : 'installed', JSON.stringify(done.results[0]));
    if (failed) assert.match(done.results[0].reason, state === 'persistent-missing-user' ? /readback: .*no package for Android user 10/ : /readback: base.apk .*sha256/);
    assert.equal(f.calls().filter(call => call.args.includes('install')).length, state === 'matching-user' ? 0 : 1);
    assert.ok(f.calls().every(call => call.port === '5045'));
    for (const call of f.calls().filter(call => call.args.includes('path'))) assert.ok(['path,--user,10', 'path,--user,0'].includes(call.args.slice(4, 7).join(',')));
  });
}

test('MOBI-62: real ADB adapter treats an unreadable selected-user path as unknown, without spending attempt two', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(12, '0.2.10');
  f.put(join(f.root, 'unreadable-user-path'), '');
  latest.android.device.failures = 2;
  ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
  ctx.store = { latest: async () => latest, inflight: async () => null, url: () => block.url };
  const done = await androidPass(ctx);
  assert.deepEqual([done.errors, done.results[0].kind, latest.android.device.failures], [0, 'idle', 2]);
  assert.match(done.results[0].message, /installed signer unknown/);
  assert.equal(f.calls().filter(call => call.args.includes('install')).length, 0);
  assert.equal(f.calls().filter(call => call.args.includes('path')).length, 1);
});

test('MOBI-62: a foreign global package on user 0 of the hub-owned AAOS emulator is migrated through the real adapter: re-identify, uninstall, then the user-10 install', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(12, '0.2.10');
  f.put(join(f.root, 'foreign-global'), '');
  f.env.FIXTURE_SIGNER = '5887662f'.padEnd(64, 'a');
  latest.android.device.failures = 2;
  ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
  ctx.store = { latest: async () => latest, inflight: async () => null, url: () => block.url };
  const done = await androidPass(ctx);
  assert.deepEqual([done.errors, done.results[0].kind], [1, 'signer-mismatch']);
  assert.doesNotMatch(f.calls().map(call => call.args.join(' ')).join('\n'), /\buninstall\b|\binstall\b/);
  assert.equal(json(join(f.root, 'installed.apk')).versionCode, 12);
});

const newDeploy = () => ({ version: '0.2.12', run: 'new-deploy', started_at: new Date().toISOString(), platforms: ['android'] });

test('catch-up rechecks target inflight under its lock after a different device batch waits', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  const phoneLatest = sampleLatest({ ios: null });
  Object.assign(phoneLatest.android, phoneApp.android);
  let publishing = false;
  const reads = [], locks = [];
  ctx.store = { latest: async slug => slug === candidate.slug ? latest : phoneLatest, inflight: async slug => {
    reads.push({ slug, publishing, locked: readOwner(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)) !== null });
    return slug === candidate.slug && publishing ? newDeploy() : null;
  }, url: () => block.url };
  ctx.findPhone = async () => 'private-phone-fixture';
  ctx.adb = { installed: () => ({ versionName: phoneLatest.android.version, versionCode: phoneLatest.android.code }), baseApk: () => '/fixture/base.apk', sha256: () => phoneLatest.android.sha256 };
  const held = await acquireLease('adb', { env: f.env, id: 'phone-holder', holder: 'fixture', why: 'delay first device batch', forMs: 60000, log() {} });
  const release = setTimeout(() => { publishing = true; releaseLease('adb', held.lease_id, { env: f.env }); }, 50);
  const realLock = ctx.lock;
  ctx.lock = (name, fn, options) => { locks.push(name); return realLock(name, fn, options); };
  try {
    const done = await androidPass(ctx);
    assert.equal(done.errors, 0);
    assert.equal(publishing, true);
    assert.deepEqual(locks, ['adb', 's3-tower-of-lost-things', resource, 's3-holocene-auto']);
    assert.ok(reads.some(read => read.slug === candidate.slug && !read.publishing));
    assert.ok(reads.some(read => read.slug === candidate.slug && read.publishing && read.locked), 'fresh inflight read holds the AAOS Resource');
    assert.ok(!done.results.some(result => result.slug === candidate.slug && result.kind === 'installed'));
    assert.equal(json(join(f.root, 'installed.apk')).versionCode, 12);
    assert.ok(!f.calls().some(call => call.args.includes('install')));
  } finally { clearTimeout(release); releaseLease('adb', held.lease_id, { env: f.env }); }
});

for (const unreadable of [false, true]) {
  test(`catch-up checks inflight again immediately before install after artifact preparation (${unreadable ? 'unreadable' : 'new deploy'})`, async t => {
    const { f, ctx, latest, block } = catchupFixture(t);
    ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
    let prepared = false;
    let lastLocked = false;
    ctx.store = { latest: async () => latest, inflight: async () => {
      if (prepared) {
        lastLocked = readOwner(join(f.env.HUB_LOCK_DIR, `${resource}.lock`)) !== null;
        if (unreadable) throw Error('inflight unavailable');
        return newDeploy();
      }
      return null;
    }, url: () => block.url };
    ctx.checkApk = () => { prepared = true; };
    const done = await androidPass(ctx);
    assert.equal(prepared, true);
    assert.equal(lastLocked, true);
    assert.equal(done.errors, unreadable ? 1 : 0);
    assert.equal(json(join(f.root, 'installed.apk')).versionCode, 12);
    assert.ok(!f.calls().some(call => call.args.includes('install')));
  });
}

test('MOBI-101: queued catch-up refuses a pointer moved by a competing writer', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
  let current = structuredClone(latest);
  ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, url: () => block.url };
  const held = await acquireLease(resource, { env: f.env, id: 'mobi101-diagnostic', holder: 'fixture', why: 'queue stale read', forMs: 60000, log() {} });
  let pass;
  try {
    ctx.lockWaitMs = 5000;
    pass = androidPass(ctx);
    await until(() => queueView(resource, { env: f.env }).some(entry => entry.kind === 'hub-job'), 'catch-up queued');
    await withLock(`s3-${candidate.slug}`, async () => {
      const newer = JSON.stringify({ package: pkg, versionName: '0.2.12', versionCode: 14 });
      current = structuredClone(current);
      current.version = '0.2.12';
      Object.assign(current.android, {
        version: '0.2.12', code: 14,
        key: 'holocene-auto/0.2.12/holocene-auto-0.2.12-14.apk',
        url: 'https://s3.delo.sh/builds/holocene-auto/0.2.12/holocene-auto-0.2.12-14.apk',
        bytes: Buffer.byteLength(newer), sha256: createHash('sha256').update(newer).digest('hex'),
      });
    }, { env: f.env, log() {} });
    assert.deepEqual(latestProblems(current, candidate.slug, ctx.settings.publicRoot, ctx.settings.apps[0]), []);
    releaseLease(resource, held.lease_id, { env: f.env });
    const done = await pass;
    assert.deepEqual(done.results, []);
    assert.equal(json(join(f.root, 'installed.apk')).versionCode, 12);
    assert.ok(!f.calls().some(call => call.args.includes('install')));
  } finally { releaseLease(resource, held.lease_id, { env: f.env }); if (pass) await pass; }
});

test('MOBI-118 dry release completes and releases the target while the app lock is held', async t => {
  const f = fixture(t); f.install();
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const held = withLock(`s3-${candidate.slug}`, () => new Promise(done => { release = done; entered(); }), { env: f.env, log() {} });
  await ready;
  const config = f.config('android', ['--dry-run', 'true', '--version', '0.2.11', '--android-code', '13', '--build-sha', f.env.GITHUB_SHA]);
  let smokes = 0, timer;
  const lane = android(config, { env: f.env, home: f.root, policyFile: f.policyPath, log() {}, smoke: async () => { smokes++; } });
  try {
    const result = await Promise.race([lane, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('dry lane waited for app lock')), 30000); })]);
    assert.equal(result.delivery.status, 'pending');
    assert.match(result.delivery.reason, /dry run/);
    assert.ok(readOwner(join(f.env.HUB_LOCK_DIR, `s3-${candidate.slug}.lock`)), 'app lock remains held');
    let targetAcquired = false;
    await withLock(resource, async () => { targetAcquired = true; }, { env: f.env, timeoutMs: 5000, pollMs: 10, log() {} });
    assert.equal(targetAcquired, true);
    assert.equal(smokes, 0);
    assert.ok(!f.calls().some(call => call.args.includes('install')));
  } finally {
    clearTimeout(timer);
    release();
    await held;
    await lane.catch(() => {});
  }
});

test('MOBI-118 release and catch-up both fence a changed-binding unknown predecessor', async t => {
  for (const predecessor of ['unknown', 'other-app', 'absent']) {
    const { f, ctx, latest, block } = catchupFixture(t);
    ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
    let smokes = 0;
    ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; };
    ctx.store = { latest: async () => structuredClone(latest), inflight: async () => null, url: () => block.url };
    const slug = predecessor === 'other-app' ? 'other-app' : candidate.slug;
    const r = { slug, repo, version: '0.2.10', code: 12, key: `${slug}/0.2.10/${slug}-0.2.10-12.apk`, sha256: 'a'.repeat(64), bytes: 42, signer_sha256: signer, commit: 'b'.repeat(40), run_id: '42', attempt: 1, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
    const fields = ['slug', 'repo', 'version', 'code', 'key', 'sha256', 'bytes', 'signer_sha256', 'commit', 'run_id', 'attempt', 'target', 'serial', 'port', 'user'];
    const id = createHash('sha256').update(JSON.stringify(fields.map(key => r[key]))).digest('hex');
    const slot = createHash('sha256').update(JSON.stringify([resource, slug])).digest('hex');
    const path = join(f.env.HUB_LOCK_DIR, 'recovery', `${slot}.json`);
    const bytes = JSON.stringify({ schema: 1, id, request: r, result: 'smoke-started' });
    if (predecessor !== 'absent') { mkdirSync(join(f.env.HUB_LOCK_DIR, 'recovery'), { recursive: true }); f.put(path, bytes); }
    const run = () => android(laneConfig(f), { env: f.env, home: f.root, policyFile: f.policyPath, smoke: async () => { smokes++; }, log() {} });
    if (predecessor === 'unknown') {
      await assert.rejects(run(), /smoke outcome unknown/);
      assert.equal(f.calls().filter(call => call.args.includes('install')).length, 0);
      await androidPass(ctx);
      assert.equal(f.calls().filter(call => call.args.includes('install')).length, 0);
      assert.equal(smokes, 0);
      assert.equal(readFileSync(path, 'utf8'), bytes);
      const next = { ...r, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, commit: block.commit, run_id: String(block.run.id), attempt: block.run.attempt };
      latest.android.device = { ...latest.android.device, status: 'failed', reason: 'fixture' };
      await assert.rejects(recoverAndroid(ctx, next, { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} }), /changed binding/);
      assert.equal(readFileSync(path, 'utf8'), bytes);
    } else {
      const lane = await run();
      assert.equal(lane.delivery.status, 'installed');
      assert.equal(f.calls().filter(call => call.args.includes('install')).length, 1);
      assert.equal(smokes, 1);
      const other = catchupFixture(t);
      other.ctx.settings.apps = other.ctx.settings.apps.filter(app => app.slug === candidate.slug);
      other.ctx.store = { latest: async () => structuredClone(other.latest), inflight: async () => null, url: () => other.block.url };
      let caughtSmokes = 0;
      other.ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); caughtSmokes++; };
      if (predecessor === 'other-app') {
        const otherPath = join(other.f.env.HUB_LOCK_DIR, 'recovery', `${slot}.json`);
        mkdirSync(join(other.f.env.HUB_LOCK_DIR, 'recovery'), { recursive: true });
        other.f.put(otherPath, bytes);
      }
      const result = await androidPass(other.ctx);
      assert.equal(result.results[0].kind, 'installed');
      assert.equal(other.f.calls().filter(call => call.args.includes('install')).length, 1);
      assert.equal(caughtSmokes, 1);
    }
  }
});

test('MOBI-101: recovery advances past a terminal predecessor but not an unknown one', async t => {
  for (const unknown of [false, true]) {
    const { f, ctx, latest, block } = catchupFixture(t); f.install(13, '0.2.11');
    ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
    let current = structuredClone(latest), smokes = 0;
    ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, url: () => block.url, writeLatest: async (_slug, doc) => { current = structuredClone(doc); } };
    ctx.record = (facts, options) => record(ctx, facts, options);
    ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; if (unknown) throw Error('timeout'); };
    await androidPass(ctx);
    const newer = JSON.stringify({ package: pkg, versionName: '0.2.12', versionCode: 14 });
    f.put(join(f.root, 'candidate.apk'), newer); f.install(14, '0.2.12');
    current.version = '0.2.12';
    Object.assign(current.android, { version: '0.2.12', code: 14, key: 'holocene-auto/0.2.12/holocene-auto-0.2.12-14.apk', url: 'https://s3.delo.sh/builds/holocene-auto/0.2.12/holocene-auto-0.2.12-14.apk', bytes: Buffer.byteLength(newer), sha256: createHash('sha256').update(newer).digest('hex') });
    current.android.device = { ...current.android.device, status: 'failed', by: null, reason: 'new run failed' };
    const b = current.android;
    const r = { slug: candidate.slug, repo, version: b.version, code: b.code, key: b.key, sha256: b.sha256, bytes: b.bytes, signer_sha256: signer, commit: b.commit, run_id: b.run.id, attempt: b.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
    const proof = { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} };
    if (unknown) { await assert.rejects(recoverAndroid(ctx, r, proof), /changed binding/); assert.equal(smokes, 1); }
    else { assert.equal((await recoverAndroid(ctx, r, proof)).result, 'verified'); assert.equal(smokes, 2); assert.equal(current.android.device.status, 'installed'); }
  }
});

test('MOBI-101: manual verified receipt rejects an unrelated installed pointer', async t => {
  const { f, ctx, latest, block } = catchupFixture(t); f.install(13, '0.2.11');
  latest.android.device = { ...latest.android.device, status: 'failed', reason: 'original smoke failed' };
  let current = structuredClone(latest), writes = 0, smokes = 0;
  ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, writeLatest: async () => { writes++; throw Error('before write'); } };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; };
  const r = { slug: candidate.slug, repo, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, signer_sha256: signer, commit: block.commit, run_id: block.run.id, attempt: block.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
  const proof = { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} };
  await assert.rejects(recoverAndroid(ctx, r, proof), /before write/);
  current.android.device = { ...current.android.device, status: 'installed', by: 'manual', reason: null, since: '2026-01-01T00:00:00Z' };
  await assert.rejects(recoverAndroid(ctx, r, proof), /generation differs/);
  assert.equal(writes, 1); assert.equal(smokes, 1);
});

test('MOBI-101: verify-only recovery survives an unknown write outcome without double dispatch', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  latest.android.device = { ...latest.android.device, status: 'failed', reason: 'original smoke failed' };
  let current = structuredClone(latest), writes = 0, smokes = 0;
  ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, writeLatest: async (_slug, doc) => { current = structuredClone(doc); writes++; throw new Error('reply lost after write'); } };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; };
  const r = { slug: candidate.slug, repo, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, signer_sha256: signer, commit: block.commit, run_id: block.run.id, attempt: block.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
  const proof = { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} };
  await assert.rejects(recoverAndroid(ctx, r, proof), /reply lost/);
  assert.equal(current.android.device.status, 'installed');
  const again = await recoverAndroid(ctx, r, proof);
  assert.equal(again.reconciled, true);
  assert.equal(writes, 1); assert.equal(smokes, 1);
  assert.ok(!f.calls().some(call => call.args.includes('install') || call.args.includes('uninstall')));
});

test('MOBI-101: verified recovery refuses a replaced device generation after uncertain settlement', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  latest.android.device = { ...latest.android.device, status: 'failed', reason: 'original smoke failed' };
  let writes = 0, smokes = 0;
  ctx.store = { latest: async () => structuredClone(latest), inflight: async () => null, writeLatest: async () => { writes++; throw new Error('write unavailable'); } };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; };
  const r = { slug: candidate.slug, repo, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, signer_sha256: signer, commit: block.commit, run_id: block.run.id, attempt: block.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
  const proof = { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} };
  await assert.rejects(recoverAndroid(ctx, r, proof), /write unavailable/);
  f.put(join(f.root, 'changed-generation'), '');
  await assert.rejects(recoverAndroid(ctx, r, proof), /receipt readback changed/);
  assert.equal(smokes, 1); assert.equal(writes, 1);
});

test('MOBI-101: recovery refuses every changed binding and unproved device generation', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  latest.android.device = { ...latest.android.device, status: 'failed', reason: 'original smoke failed' };
  let current = structuredClone(latest), writes = 0, smokes = 0;
  ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, writeLatest: async () => { writes++; } };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; };
  const r = { slug: candidate.slug, repo, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, signer_sha256: signer, commit: block.commit, run_id: block.run.id, attempt: block.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
  const proof = { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} };
  for (const patch of [{ repo: 'other/repo' }, { version: '0.2.12' }, { code: 14 }, { key: 'x/0.2.11/x.apk' }, { sha256: 'f'.repeat(64) }, { run_id: '999' }, { attempt: 2 }, { target: 'adb' }, { serial: 'emulator-5556' }, { port: 5046 }, { user: 0 }, { signer_sha256: 'f'.repeat(64) }, { commit: 'f'.repeat(40) }, { bytes: 99 }]) {
    await assert.rejects(recoverAndroid(ctx, { ...r, ...patch }, proof));
  }
  f.put(join(f.root, 'wrong-readback-bytes'), '');
  await assert.rejects(recoverAndroid(ctx, r, proof), /bytes or signer differ/);
  assert.equal(writes, 0); assert.equal(smokes, 0);
  assert.ok(!f.calls().some(call => call.args.includes('install') || call.args.includes('uninstall')));
});

test('MOBI-101: unknown smoke outcome refuses a second launch after restart', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  latest.android.device = { ...latest.android.device, status: 'failed', reason: 'original smoke failed' };
  let writes = 0, smokes = 0;
  ctx.store = { latest: async () => structuredClone(latest), inflight: async () => null, writeLatest: async () => { writes++; } };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; throw new Error('smoke timeout'); };
  const r = { slug: candidate.slug, repo, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, signer_sha256: signer, commit: block.commit, run_id: block.run.id, attempt: block.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
  const proof = { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} };
  await assert.rejects(recoverAndroid(ctx, r, proof), /smoke timeout/);
  ctx.home = join(f.root, 'another-home');
  await assert.rejects(recoverAndroid(ctx, r, proof), /outcome unknown/);
  assert.equal(smokes, 1); assert.equal(writes, 0);
  assert.ok(!f.calls().some(call => call.args.includes('install') || call.args.includes('uninstall')));
});

test('MOBI-101: pre-dispatch deferral is safely retryable', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  latest.android.device = { ...latest.android.device, status: 'failed', reason: 'original smoke failed' };
  let current = structuredClone(latest), calls = 0;
  ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, writeLatest: async (_slug, doc) => { current = structuredClone(doc); } };
  ctx.launchSmoke = async ({ beforeDispatch }) => { if (++calls === 1) throw new Error('locked'); beforeDispatch(); };
  const r = { slug: candidate.slug, repo, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, signer_sha256: signer, commit: block.commit, run_id: block.run.id, attempt: block.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
  const proof = { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} };
  await assert.rejects(recoverAndroid(ctx, r, proof), /locked/);
  assert.equal((await recoverAndroid(ctx, r, proof)).result, 'verified');
  assert.equal(calls, 2);
});

test('MOBI-101: scheduled settlement fences competing passes and manual recovery', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
  ctx.lockWaitMs = 5000;
  let current = structuredClone(latest), smokes = 0, writes = 0, completions = 0;
  ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, writeLatest: async (_slug, doc) => { if (current.android.device.status !== 'installed' && doc.android.device.status === 'installed') completions++; current = structuredClone(doc); writes++; }, url: () => block.url };
  let entered, release;
  const atRecord = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  ctx.record = async (facts, options) => { entered(); await gate; return record(ctx, facts, options); };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; };
  const first = androidPass(ctx);
  await atRecord;
  const second = androidPass(ctx);
  const r = { slug: candidate.slug, repo, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, signer_sha256: signer, commit: block.commit, run_id: block.run.id, attempt: block.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
  const proof = { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} };
  const manual = recoverAndroid(ctx, r, proof);
  await until(() => queueView(resource, { env: f.env }).filter(entry => entry.kind === 'hub-job').length >= 2, 'competitors queued');
  assert.equal(current.android.device.status, 'pending');
  assert.equal(smokes, 1);
  release();
  const [one, two, receipt] = await Promise.all([first, second, manual]);
  assert.equal(one.results.length, 1); assert.deepEqual(two.results, []);
  assert.equal(receipt.reconciled, true); assert.equal(receipt.result, 'scheduled-verified');
  assert.equal(current.android.device.status, 'installed');
  assert.equal(smokes, 1); assert.equal(completions, 1); assert.ok(writes >= 1);
  assert.equal([...readEvents({ env: f.env })].filter(event => event.event === 'delivered' && event.lock === resource).length, 1);
});

test('MOBI-101: scheduled pass competing with recovery cannot deliver or overwrite a failed block', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  latest.android.device = { ...latest.android.device, status: 'failed', reason: 'original smoke failed' };
  let current = structuredClone(latest), writes = 0, smokes = 0;
  ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
  ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, writeLatest: async (_slug, doc) => { current = structuredClone(doc); writes++; }, url: () => block.url };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; await new Promise(done => setTimeout(done, 100)); };
  const r = { slug: candidate.slug, repo, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, signer_sha256: signer, commit: block.commit, run_id: block.run.id, attempt: block.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
  const proof = { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} };
  const [receipt, pass] = await Promise.all([recoverAndroid(ctx, r, proof), androidPass(ctx)]);
  assert.equal(receipt.result, 'verified'); assert.deepEqual(pass.results, []);
  assert.equal(current.android.device.status, 'installed'); assert.equal(writes, 1); assert.equal(smokes, 1);
  assert.ok(!f.calls().some(call => call.args.includes('install') || call.args.includes('uninstall')));
});

test('MOBI-101: ambiguous event emission must not be repeated by scheduled resend', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
  let current = structuredClone(latest), emits = 0;
  ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, writeLatest: async (_slug, doc) => { current = structuredClone(doc); }, url: () => block.url };
  ctx.record = (facts, options) => record(ctx, facts, options);
  ctx.emit = () => { emits++; throw Error('ack lost after event acceptance'); };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); };
  await androidPass(ctx);
  assert.equal(emits, 1);
  await androidPass(ctx);
  assert.equal(emits, 1, 'an unknown accepted event must not be sent twice');
});

test('MOBI-101: scheduled verified proof cannot settle after device generation replacement', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
  let smokes = 0, writes = 0;
  ctx.store = { latest: async () => structuredClone(latest), inflight: async () => null, writeLatest: async () => { writes++; throw new Error('write unavailable'); }, url: () => block.url };
  ctx.record = (facts, options) => record(ctx, facts, options);
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; };
  assert.equal((await androidPass(ctx)).errors, 1);
  f.put(join(f.root, 'changed-generation'), '');
  const second = await androidPass(ctx);
  assert.equal(second.results[0].kind, 'idle');
  assert.match(second.results[0].message, /identity changed/);
  assert.equal(smokes, 1); assert.equal(writes, 1);
});

test('MOBI-101: unknown scheduled smoke fences manual and competing scheduled consumers', async t => {
  const { f, ctx, latest, block } = catchupFixture(t);
  f.install(13, '0.2.11');
  ctx.settings.apps = ctx.settings.apps.filter(app => app.slug === candidate.slug);
  let current = structuredClone(latest), smokes = 0;
  ctx.store = { latest: async () => structuredClone(current), inflight: async () => null, writeLatest: async (_slug, doc) => { current = structuredClone(doc); }, url: () => block.url };
  ctx.launchSmoke = async ({ beforeDispatch }) => { beforeDispatch(); smokes++; throw new Error('timeout'); };
  const first = await androidPass(ctx);
  assert.equal(first.results[0].kind, 'idle');
  ctx.home = join(f.root, 'different-home');
  const second = await androidPass(ctx);
  assert.equal(second.results[0].kind, 'idle');
  current.android.device.status = 'failed';
  const r = { slug: candidate.slug, repo, version: block.version, code: block.code, key: block.key, sha256: block.sha256, bytes: block.bytes, signer_sha256: signer, commit: block.commit, run_id: block.run.id, attempt: block.run.attempt, target: resource, serial: target.serial, port: target.adb_port, user: target.user };
  await assert.rejects(recoverAndroid(ctx, r, { tag: 'v1.2.98', commit: 'a'.repeat(40), modules: {} }), /outcome unknown/);
  assert.equal(smokes, 1);
  assert.ok(!f.calls().some(call => call.args.includes('install')));
});

test('MOBI-101: actual process restart preserves unknown and verified scheduled dispatch boundaries', async t => {
  for (const scenario of ['unknown', 'verified']) {
    const { f, ctx, latest, block } = catchupFixture(t);
    f.install(13, '0.2.11');
    const pointer = join(f.root, 'pointer.json'), count = join(f.root, 'smoke-count'), script = join(f.root, 'restart-fixture.mjs');
    f.put(pointer, latest); f.put(count, '');
    const entry = new URL('../catchup/catchup.mjs', import.meta.url).href;
    f.put(script, `import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { androidPass, linuxContext, settingsFrom } from ${JSON.stringify(entry)};
import { loadPolicy } from ${JSON.stringify(new URL('./lib/policy.mjs', import.meta.url).href)};
const root=process.env.AAOS_STATE, pointer=root+'/pointer.json', latest=()=>JSON.parse(readFileSync(pointer,'utf8'));
const settings=settingsFrom(loadPolicy(root+'/policy.json').policy); settings.apps=settings.apps.filter(x=>x.slug==='holocene-auto'); settings.events=false;
const ctx=linuxContext({env:process.env,home:root,devices:JSON.parse(readFileSync(root+'/devices.json','utf8')),settings,log(){},emit(){},pages(){},adbWaitMs:1,lockWaitMs:1000});
ctx.store={latest:async()=>latest(),inflight:async()=>null,url:()=>'',writeLatest:async(_slug,doc)=>{if(process.env.PHASE==='verified-first')throw Error('write unavailable');writeFileSync(pointer,JSON.stringify(doc));}};
ctx.fetchApk=async()=>root+'/candidate.apk'; ctx.checkApk=()=>{};
ctx.launchSmoke=async({beforeDispatch})=>{beforeDispatch();appendFileSync(root+'/smoke-count','x');if(process.env.PHASE==='unknown-first')process.exit(77);};
await androidPass(ctx);`);
    const run = (phase, home) => {
      try { execFileSync(process.execPath, [script], { env: { ...f.env, HOME: join(f.root, home), PHASE: phase }, timeout: 15000, stdio: 'pipe' }); return 0; }
      catch (error) { if (error.status !== null) return error.status; throw error; }
    };
    assert.equal(run(`${scenario}-first`, 'first-home'), scenario === 'unknown' ? 77 : 0);
    assert.equal(readFileSync(count, 'utf8'), 'x');
    assert.equal(run('restart', 'other-home'), 0);
    assert.equal(readFileSync(count, 'utf8'), 'x', 'restart never repeats dispatch');
    assert.equal(json(pointer).android.device.status, scenario === 'unknown' ? 'pending' : 'installed');
    assert.equal(f.calls().filter(call => call.args.includes('install')).length, 0);
  }
});

test('off-thread gather carries declared target servers as separate observations without starting one', async t => {
  const f = fixture(t);
  const devices = deviceSource(); devices.android_targets[resource].adb_port = 59457;
  const seen = await observeOffThread({ env: { ...f.env, HUB_DEVICES: join(f.root, 'not-a-file'), HUB_ADB_SERVER_PORT: '59456' }, devices });
  assert.equal(seen.adb.port, 59456);
  assert.ok(seen.adb_by_port instanceof Map);
  assert.equal(seen.adb_by_port.get(59457).port, 59457);
  assert.equal(seen.adb_by_port.get(59457).note, 'no adb server');
  assert.equal(f.calls().length, 0);
});

test('actual Hub API warm status serves target snapshot while a hung target refresh runs, without serialized query stalls', async t => {
  const f = fixture(t);
  let listener;
  class FakeServer extends EventEmitter {
    constructor(handler) { super(); listener = handler; }
    listen(port, host, cb) { process.nextTick(cb); return this; }
    address() { return { port: 1 }; }
    close(cb) { process.nextTick(cb); return this; }
  }
  const hung = fakeWire({ hang: true });
  const phone = fakeWire({ listed: [{ id: 'R5GL43A7PCH', state: 'device' }] });
  let clock = Date.now();
  const svc = await startHubApi({ env: f.env, now: () => clock, policy: loadPolicy(f.policyPath).policy, devices: deviceSource(), qaDevices: () => [], hostKey: () => 'linux', hostId: 'aaos-fixture', signals: new EventEmitter(), onPath: () => true, createServer: fn => new FakeServer(fn), log: { out() {}, err() {} }, inventory: () => ({ adb_servers: [{ port: 5037 }, { port: 5045 }], emulators: [], xvfb: [] }), adbWire: (port, options) => (port === 5045 ? hung : phone)(port, options) });
  const call = async url => {
    const req = { method: 'GET', url, async *[Symbol.asyncIterator]() {} };
    const res = Object.assign(new EventEmitter(), { writableFinished: false, writeHead(code) { this.status = code; }, end(text) { this.text = text; this.writableFinished = true; this.emit('close'); } });
    const at = performance.now(); await listener(req, res);
    return { ms: performance.now() - at, status: res.status, body: JSON.parse(res.text) };
  };
  try {
    const cold = await call('/status');
    assert.equal(cold.status, 200);
    assert.ok(hung.opened.length > 0, 'the real gather observed the target wire');
    assert.ok(hung.opened[0].signal.aborted, 'hung wire query was cancelled at its actual deadline');
    const targetReading = cold.body.hosts.linux.phones.find(entry => entry.lock === resource).reachability;
    assert.equal(targetReading.state, 'unknown');
    assert.equal(cold.body.hosts.linux.phones.find(entry => entry.lock === 'adb').reachability.state, 'reachable');
    const before = hung.opened.length;
    clock += 6000;
    const warm = await Promise.all([call('/status'), call('/status'), call('/status'), call('/health')]);
    for (const answer of warm) {
      assert.equal(answer.status, 200);
      assert.ok(answer.ms < 1000, `warm request took ${answer.ms}ms while target query hung`);
    }
    assert.equal(hung.opened.length - before, 1, 'one background refresh, never one query per request');
    assert.equal(warm[0].body.hosts.linux.phones.find(entry => entry.lock === resource).reachability.checked_at, targetReading.checked_at);
    await until(() => hung.opened.every(opened => opened.signal.aborted), 'background target query is cancelled at its deadline');
    console.log('AAOS_STATUS_NO_STALL', JSON.stringify({ cold_ms: Math.round(cold.ms), warm_ms: warm.map(answer => Math.round(answer.ms)), target_queries: hung.opened.length }));
  } finally { await svc.stop(); }
});
