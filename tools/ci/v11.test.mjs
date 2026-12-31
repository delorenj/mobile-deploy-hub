// v1.1 tests (design K): the policy and the gate, the caller template, pending devices, downgrade guards, the
// build directory (keys, content types, cache headers, order, forward-only pointers, retention, the writer's keys),
// Quickdrop and the front door. Everything runs against fakes: no MinIO, no adb, no Mac.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callerHash, checkCaller, normalizeCaller, templateFile } from './lib/caller.mjs';
import { parseConfig } from './lib/config.mjs';
import { loadDevices } from './lib/devices.mjs';
import { loadPolicy, parsePolicy, policyFile, tagOf, tagOnlyOf } from './lib/policy.mjs';
import * as hub from './hub.mjs';
import { hermetic, sampleLatest } from './test-fixtures.mjs';
import { acquireLease, listReservations, updateLease } from './lib/lock.mjs';
import { readEvents } from './lib/events.mjs';
import { checkRun, gate } from './hub.mjs';
import { playReleaseOf } from './lib/play.mjs';

hermetic(); // offline and outside any workflow job, on every host (test-fixtures.mjs)

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const template = readFileSync(templateFile, 'utf8');
const { policy } = loadPolicy();

async function script(path, body) {
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

// ---------------------------------------------------------------------------------------------------- the policy

test('the policy parses strictly: unknown keys, a "none" bump, hosted runners and a non-loopback writer are refused', () => {
  const text = readFileSync(policyFile, 'utf8');
  assert.equal(parsePolicy(text).schema, 1);
  const base = JSON.parse(text);
  const cases = {
    'unknown key': p => { p.extra = 1; },
    'none bump': p => { p.bump.levels.push('none'); },
    'default outside levels': p => { p.bump.default = 'none'; },
    'not strict': p => { p.event.strict = false; },
    'schema 1 manifests': p => { p.manifest_schema = [1, 2]; },
    'hosted runner': p => { p.runners.linux = ['ubuntu-latest']; },
    'public writer': p => { p.delivery.s3.write = 'https://s3.delo.sh'; },
    'bad accept hash': p => { p.callers.accept = ['abc']; },
    'unknown app key': p => { p.apps['delorenj/gruvato'].extra = true; },
    'lane typo': p => { p.apps['delorenj/gruvato'].lanes = ['android', 'ipad']; },
    'absent stops': p => { p.devices.absent = 'stop'; },
    'duplicate slug': p => { p.apps['delorenj/gruvato'].slug = 'green-in-between'; },
    'tag prefix not ending in v': p => { p.apps['AutomaticAI-io/navi'].tag_prefix = 'navi-'; },
    'version mode typo': p => { p.apps['AutomaticAI-io/navi'].version = 'tags'; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const copy = structuredClone(base);
    change(copy);
    assert.throws(() => parsePolicy(JSON.stringify(copy)), /policy\.json/, name);
  }
});

test('the policy preserves the six-app train order and appends Holocene Auto, and the front door agrees', async () => {
  assert.deepEqual(Object.entries(policy.apps).map(([repo, app]) => [repo, app.slug, app.lanes.join('+')]), [
    ['delorenj/tower-of-lost-things', 'tower-of-lost-things', 'android+ios'],
    ['delorenj/green-in-between', 'green-in-between', 'android+ios'],
    ['delorenj/gruvato', 'gruvato', 'android+ios'],
    ['AutomaticAI-io/navi', 'navi', 'android+ios'],
    ['delorenj/earshot', 'earshot', 'android'],
    ['delorenj/shortwave', 'shortwave', 'android'],
    ['delorenj/holocene', 'holocene-auto', 'android'],
  ]);
  // Earshot is Android-only: one lane, the S26, commit-versioned (version.properties), the key pinned in the policy.
  const earshot = policy.apps['delorenj/earshot'];
  assert.deepEqual([earshot.android.package, tagOf(earshot, '0.1.1'), tagOnlyOf(earshot), 'ios' in earshot], ['sh.delo.earshot', 'v0.1.1', false, false]);
  // Shortwave, the same shape: Android-only, version.properties, its own release key pinned here.
  const shortwave = policy.apps['delorenj/shortwave'];
  assert.deepEqual([shortwave.android.package, tagOf(shortwave, '0.1.1'), tagOnlyOf(shortwave), 'ios' in shortwave], ['sh.delo.shortwave', 'v0.1.1', false, false]);
  // v1.2: Navi lives in a monorepo whose main takes only reviewed pull requests: its own tag prefix, tag-only bumps.
  const navi = policy.apps['AutomaticAI-io/navi'];
  assert.deepEqual([tagOf(navi, '0.1.1'), tagOnlyOf(navi)], ['navi-v0.1.1', true]);
  assert.deepEqual([tagOf(policy.apps['delorenj/gruvato'], '0.2.4'), tagOnlyOf(policy.apps['delorenj/gruvato'])], ['v0.2.4', false]);
  // MOBI-54: Holocene Auto is Android-only and the first policy-selected AAOS target app: its lane lands on the
  // declared Resource (never the S26), its tags are auto-v* (a monorepo whose web versioning never mints v* tags),
  // and its hook bump commits to main like every commit-versioned app.
  const holocene = policy.apps['delorenj/holocene'];
  assert.equal(holocene.android.signer_sha256, '90d276cb82ddb16e72386c5d07c32de35396dc12723c61d9b9e5329703bfca17', 'the real release APK certificate, not just an AAB');
  assert.deepEqual([holocene.android.package, holocene.android.target, tagOf(holocene, '0.2.11'), tagOnlyOf(holocene), 'ios' in holocene], ['io.automaticai.holocene', 'res-holocene-auto', 'auto-v0.2.11', false, false]);
  for (const [repo, app] of Object.entries(policy.apps)) if (repo !== 'delorenj/holocene') assert.equal(app.android.target, undefined, `${repo} keeps the default phone lane`);
  const devices = loadDevices();
  assert.deepEqual(devices.android_targets?.[holocene.android.target], {
    name: 'Holocene Honda AAOS', serial: 'emulator-5554', model: 'IVI-SYSTEM', avd: 'HOLOC_9_Honda_API33', adb_port: 5037, user: 10,
  }, 'the pinned AAOS target is declared once in devices.json (verified against the live AVD 2026-11-30)');
  const { train } = await import('../deploy.mjs');
  assert.deepEqual([...train], Object.keys(policy.apps));
  assert.equal(loadPolicy().short.length, 8);
});

// ---------------------------------------------------------------------------------------------------- the caller

test('the current template is an accepted caller, and comments, blank lines and spacing do not change its hash', () => {
  assert.ok(policy.callers.accept.includes(callerHash(template)), 'policy.json callers.accept must list the sha256 of templates/deploy.yml (normalized)');
  const restyled = `# Tower's own words\n${template.replace(/\n/g, '\r\n').replace(/^(\s+)(type): /gm, '$1$2:    ')}\n\n   \n`;
  assert.equal(callerHash(restyled), callerHash(template));
  assert.match(normalizeCaller('a:   https://x.example/y\n'), /^a: https:\/\/x\.example\/y\n$/, '`://` keeps its form');
});

test('every caller deviation is refused: strict false, runners, manifest, no REAL, @main, an old tag, on: push, narrowed permissions', () => {
  const env = { GITHUB_REPOSITORY: 'delorenj/gruvato', GITHUB_WORKFLOW_REF: 'delorenj/gruvato/.github/workflows/deploy.yml@refs/heads/main' };
  const check = text => checkCaller({ policy, env, read: () => text, template: () => template });
  assert.equal(check(template).ref, 'refs/heads/main');
  const deviations = {
    'strict false': template.replace('      metered: ${{ inputs.metered }}\n', '      metered: ${{ inputs.metered }}\n      strict: false\n'),
    'hosted runners': template.replace('      metered: ${{ inputs.metered }}\n', '      metered: ${{ inputs.metered }}\n      linux_runner: \'["ubuntu-latest"]\'\n'),
    'another manifest': template.replace('manifest: tools/ci/mobile-deploy.json', 'manifest: other.json'),
    'no REAL': template.replace("'Deploy REAL'", "'Deploy'"),
    '@main': template.replace('mobile-deploy.yml@v1', 'mobile-deploy.yml@main'),
    'old tag': template.replace('mobile-deploy.yml@v1', 'mobile-deploy.yml@v1.0.0'),
    'on push': template.replace('on:\n  workflow_dispatch:', 'on:\n  push:\n  workflow_dispatch:'),
    'narrowed permissions': template.replace('  actions: read\n', ''),
  };
  for (const [name, text] of Object.entries(deviations)) {
    assert.notEqual(text, template, `${name}: the mutation applies`);
    assert.throws(() => check(text), /^Error: HUB_GATE_REFUSED caller: .*First difference/, name);
  }
  assert.throws(() => checkCaller({ policy, env: { ...env, GITHUB_WORKFLOW_REF: 'delorenj/gruvato/.github/workflows/sneaky.yml@refs/heads/main' }, read: () => template }), /HUB_GATE_REFUSED caller: .*only delorenj\/gruvato\/\.github\/workflows\/deploy\.yml/);
});

// ---------------------------------------------------------------------------------------------------- the gate

// Tower's pins, as policy.json carries them: the gate, plan and deliver hold a manifest and an APK to these.
const towerPin = policy.apps['delorenj/tower-of-lost-things'];
const towerPackage = towerPin.android.package;
const towerSigner = towerPin.android.signer_sha256;

function towerManifest(extra = {}) {
  return {
    schema: 2,
    project: { slug: 'tower-of-lost-things', name: 'Tower of Lost Things' },
    version: { read: 'node version.mjs', bump: 'node version.mjs bump' },
    android: { package: towerPackage, export: 'true', artifact: 'artifacts/App.apk', signer_sha256: towerSigner },
    ios: { bundle: towerPin.ios.bundle, device: 'true', device_artifact: 'App.xcarchive' },
    ...extra,
  };
}

const peer = (curAddr, online = true) => ({ Peer: { k: { DNSName: 'carries-macbook-air.burro-salmon.ts.net.', HostName: 'Carrie’s MacBook Air', Online: online, CurAddr: curAddr, Relay: 'nyc' } } });
const fakeS3 = () => ({ writes: [], putText(text, key, options) { this.writes.push({ op: 'put', key, text, options }); }, put(file, key, options) { this.writes.push({ op: 'put', key, file, options }); }, remove(key) { this.writes.push({ op: 'rm', key }); }, list() { return []; } });
const notFound = async () => ({ status: 404, ok: false, text: async () => '' });
const serve = (text, only = null) => async url => (only && !String(url).includes(only) ? { status: 404, ok: false, text: async () => '' } : { status: 200, ok: true, text: async () => text });
const noPhone = () => ({ startServer() {}, devices: () => [], prop() { throw new Error('offline'); } });

async function gateFixture({ manifest = towerManifest(), caller = template, repo = 'delorenj/tower-of-lost-things' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hub-gate-'));
  const app = join(root, 'app');
  await mkdir(join(app, '.github/workflows'), { recursive: true });
  await mkdir(join(app, 'tools/ci'), { recursive: true });
  await writeFile(join(app, '.github/workflows/deploy.yml'), caller);
  await writeFile(join(app, 'tools/ci/mobile-deploy.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  const output = join(root, 'output');
  await writeFile(output, '');
  const env = {
    PATH: process.env.PATH, HOME: root, GITHUB_REPOSITORY: repo, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/deploy.yml@refs/heads/main`,
    GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ID: '555', GITHUB_OUTPUT: output, HUB_REF: 'v1.1.0', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'),
  };
  const configure = (extra = [], more = {}) => ({ ...parseConfig(['gate', '--manifest', 'tools/ci/mobile-deploy.json', '--out', join(root, 'out'), ...extra], { ...env, ...more }), cwd: app });
  const s3 = fakeS3();
  const logs = [];
  const deps = (more = {}) => ({ env, home: root, fetchImpl: notFound, s3Factory: async () => s3, tailscale: () => peer('76.98.73.87:11349'), macProbe: () => ({ runner: 'alive', catchup: 'live' }), runnerStatus: () => ({ status: 'online', busy: false }), adbFactory: noPhone, adbRunner: () => { throw new Error('no adb in this test'); }, log: line => logs.push(line), ...more });
  const outputs = () => Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return { root, app, env, configure, s3, logs, deps, outputs, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('Play track reaches the gate through the workflow and composite action before plan can run', () => {
  const workflow = readFileSync(join(repoRoot, '.github/workflows/mobile-deploy.yml'), 'utf8');
  const gateJob = workflow.split('\n  gate:\n')[1].split('\n  preflight-ios:\n')[0];
  const planJob = workflow.split('\n  plan:\n')[1].split('\n  android:\n')[0];
  const action = readFileSync(join(repoRoot, 'actions/hub/action.yml'), 'utf8');
  assert.match(gateJob, /command: gate[\s\S]*?play: \$\{\{ inputs\.play \}\}[\s\S]*?track: \$\{\{ inputs\.track \}\}/);
  assert.match(planJob, /needs: \[gate, preflight-ios\]/);
  assert.match(planJob, /needs\.gate\.result == 'success'/);
  assert.match(planJob, /track: \$\{\{ inputs\.track \}\}/);
  assert.match(action, /HUB_TRACK: \$\{\{ inputs\.track \}\}/);
});

test('Play tracks are enforced by the real gate before probes or a bump, with explicit production opt-in', async () => {
  const f = await gateFixture();
  try {
    for (const dry of ['true', 'false']) {
      let reads = 0;
      await assert.rejects(gate(f.configure(['--play', 'true', '--track', 'production', '--dry-run', dry]), f.deps({ fetchImpl: async () => { reads++; throw new Error('unexpected network'); } })), /HUB_GATE_REFUSED play track: .*production.*policy allows internal.*Nothing was spent/);
      assert.equal(reads, 0);
      assert.deepEqual(f.s3.writes, []);
      assert.equal(existsSync(join(f.root, 'locks/adb.reservations')), false);
    }
    await gate(f.configure(['--play', 'true']), f.deps());
    const custom = JSON.parse(readFileSync(policyFile, 'utf8'));
    custom.apps[f.env.GITHUB_REPOSITORY].android.play_tracks = ['internal', 'production'];
    const policyPath = join(f.root, 'policy.json');
    await writeFile(policyPath, JSON.stringify(custom));
    await gate(f.configure(['--play', 'true', '--track', 'production']), f.deps({ policyFile: policyPath }));
    await assert.rejects(gate(f.configure(['--play', 'true', '--track', 'beta']), f.deps({ policyFile: policyPath })), /HUB_GATE_REFUSED play track: .*beta.*internal, production/);
    await gate(f.configure(['--play', 'false', '--track', 'production']), f.deps());
  } finally { await f.cleanup(); }
});

test('MOBI-12: Tower may request Play alpha as a draft or completed; every other track and a staged rollout refuse before anything is spent', async () => {
  const f = await gateFixture();
  try {
    for (const extra of [[], ['--track', 'internal'], ['--track', 'alpha'], ['--track', 'alpha', '--play-status', 'draft'], ['--track', 'alpha', '--play-status', 'completed']]) {
      await gate(f.configure(['--play', 'true', ...extra]), f.deps());
    }
    const writes = f.s3.writes.length;
    const offline = f.deps({ fetchImpl: async () => { throw new Error('unexpected network'); } });
    for (const dry of ['true', 'false']) {
      for (const track of ['beta', 'production', 'closed-two']) await assert.rejects(gate(f.configure(['--play', 'true', '--track', track, '--play-status', 'completed', '--dry-run', dry]), offline), /HUB_GATE_REFUSED play track: .*policy allows internal, alpha .*Nothing was spent/, track);
      for (const track of ['internal', 'alpha']) for (const status of ['inProgress', 'halted']) await assert.rejects(gate(f.configure(['--play', 'true', '--track', track, '--play-status', status, '--dry-run', dry]), offline), /HUB_GATE_REFUSED play status: .*draft or completed \(no staged rollout\)\. Nothing was spent/, `${track} ${status}`);
    }
    assert.equal(f.s3.writes.length, writes, 'a refusal writes nothing');
  } finally { await f.cleanup(); }
  const other = await gateFixture({ repo: 'delorenj/gruvato' });
  try {
    await assert.rejects(gate(other.configure(['--play', 'true', '--track', 'alpha']), other.deps()), /HUB_GATE_REFUSED play track: .*policy allows internal /, 'the grant is Tower\'s alone');
  } finally { await other.cleanup(); }
});

test('MOBI-12: the gate refuses a Play run without Android, and a draft where policy requires completed, before anything is read or spent', async () => {
  const f = await gateFixture();
  try {
    const custom = JSON.parse(readFileSync(policyFile, 'utf8'));
    custom.apps[f.env.GITHUB_REPOSITORY].android.play_required_tracks = ['internal', 'alpha'];
    const required = join(f.root, 'required.json');
    await writeFile(required, JSON.stringify(custom));
    let reads = 0;
    const offline = more => f.deps({ fetchImpl: async () => { reads++; throw new Error('unexpected network'); }, ...more });
    for (const dry of ['true', 'false']) {
      await assert.rejects(gate(f.configure(['--play', 'true', '--platform', 'ios', '--dry-run', dry]), offline()), /HUB_GATE_REFUSED play: .*needs the Android lane.*platform ios leaves it out\. Nothing was spent/);
      for (const track of ['internal', 'alpha']) await assert.rejects(gate(f.configure(['--play', 'true', '--track', track, '--play-status', 'draft', '--dry-run', dry]), offline({ policyFile: required })), /HUB_GATE_REFUSED play status: .*requires a completed release on internal and alpha.*Nothing was spent/, track);
    }
    assert.equal(reads, 0);
    assert.deepEqual(f.s3.writes, []);
    // An omitted status is told apart: a draft on this app's own default, completed on both tracks where policy requires them.
    const said = async (extra, more) => { f.logs.length = 0; await gate(f.configure(['--play', 'true', ...extra]), f.deps(more)); return f.logs.filter(line => line.startsWith('HUB_PLAY_RELEASE')); };
    assert.deepEqual(await said(['--track', 'alpha']), ['HUB_PLAY_RELEASE tracks=alpha status=draft (decided by the track default): a draft reaches no tester']);
    assert.deepEqual(await said([]), ['HUB_PLAY_RELEASE tracks=internal status=completed (decided by the track default); a draft instead if Google says the app was never published']);
    assert.deepEqual(await said(['--track', 'alpha', '--play-status', 'completed']), ['HUB_PLAY_RELEASE tracks=alpha status=completed (decided by the caller)']);
    for (const extra of [[], ['--track', 'alpha'], ['--track', 'alpha', '--play-status', 'completed']]) assert.deepEqual(await said(extra, { policyFile: required }), ['HUB_PLAY_RELEASE tracks=internal,alpha status=completed (decided by policy play_required_tracks)']);
  } finally { await f.cleanup(); }
});

test('MOBI-12: the shipped policy releases Green In Between completed on both tracks, and an iOS run without Play still passes', () => {
  const { policy } = loadPolicy();
  const repo = 'delorenj/green-in-between';
  const env = { GITHUB_REPOSITORY: repo, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/deploy.yml@refs/heads/main`, GITHUB_REF: 'refs/heads/main', HUB_REF: 'v1.1.0' };
  const run = extra => checkRun({ policy, env, read: () => template, config: parseConfig(['gate', '--manifest', policy.callers.manifest, ...extra], env) });
  const { app } = run(['--play', 'true', '--track', 'alpha']);
  assert.deepEqual(playReleaseOf({ track: 'alpha', requiredTracks: app.android.play_required_tracks }), { tracks: ['internal', 'alpha'], status: 'completed', by: 'policy play_required_tracks' });
  assert.throws(() => run(['--play', 'true', '--track', 'alpha', '--play-status', 'draft']), /HUB_GATE_REFUSED play status/);
  assert.throws(() => run(['--play', 'true', '--platform', 'ios']), /HUB_GATE_REFUSED play:/);
  assert.equal(run(['--platform', 'ios', '--track', 'alpha', '--play-status', 'draft']).app, app, 'the Play choices of a run without Play decide nothing');
});

test('MOBI-12: track and status travel front door -> caller -> workflow -> gate, plan and Play, and are sent only when named', () => {
  const base = { workflow: 'deploy.yml', dryRun: false, bump: 'patch', platform: 'android', testflight: false, play: true, dryHandoff: false };
  assert.deepEqual(dispatchArguments(base).filter(value => /^(track|play_status)=/.test(value)), [], 'a caller without the inputs still takes the dispatch');
  const named = parseArguments(['--play', 'true', '--platform', 'android', '--track', 'alpha', '--play-status', 'completed', '--dry-run', 'false']);
  assert.deepEqual(dispatchArguments(named).filter(value => /^(track|play_status)=/.test(value)), ['track=alpha', 'play_status=completed']);
  assert.deepEqual([parseArguments(['--track', '', '--play-status', '']).track, parseArguments([]).playStatus], ['', ''], 'mise passes blanks');
  assert.throws(() => parseArguments(['--track', 'alpha']), /need --play true/);
  assert.throws(() => parseArguments(['--play', 'true', '--platform', 'ios', '--track', 'alpha']), /need the Android lane/);
  assert.throws(() => parseArguments(['--play', 'true', '--track', 'bad/name']), /must be a Play track name/);
  for (const status of ['inProgress', 'halted', 'live']) assert.throws(() => parseArguments(['--play', 'true', '--play-status', status]), /play-status must be one of draft, completed/);
  assert.throws(() => parseArguments(['train', '--play', 'true', '--track', 'alpha']), /the train takes no --track/);
  assert.throws(() => parseArguments(['ship', '--track', 'alpha']), /ship takes no --track/);
  assert.match(template, /^ {6}track:\n {8}description: [^\n]*\n {8}type: string\n {8}default: internal$/m);
  for (const input of ['track', 'play_status']) assert.match(template, new RegExp(`^ {6}${input}: \\$\\{\\{ inputs\\.${input} \\}\\}$`, 'm'), input);
  const workflow = readFileSync(new URL('../../.github/workflows/mobile-deploy.yml', import.meta.url), 'utf8');
  for (const command of ['gate', 'plan', 'play']) {
    const step = workflow.slice(workflow.indexOf(`          command: ${command}\n`)).split(/\n {6}- |\n {2}[a-z-]+:\n/)[0];
    for (const input of ['track', 'play_status']) assert.match(step, new RegExp(`${input}: \\$\\{\\{ inputs\\.${input} \\}\\}`), `${command} ${input}`);
  }
});

test('the gate passes a well-formed run and reads the state of things: metered Mac, away S26, S3 probe put and removed', async () => {
  const f = await gateFixture();
  try {
    const result = await gate(f.configure(), f.deps());
    assert.deepEqual([result.ios_lane, result.mac_link, result.metered, result.slug, result.bundle], ['run', 'metered', true, 'tower-of-lost-things', towerPin.ios.bundle]);
    assert.ok(f.logs.some(line => /^HUB_CATCHUP_MODE big-chungus=watch mac=live$/.test(line)), 'the gate reads the catch-up mode on both hosts');
    assert.ok(f.logs.some(line => /^HUB_POLICY sha256=[0-9a-f]{8}$/.test(line)), f.logs.join('\n'));
    assert.ok(f.logs.some(line => /^HUB_MAC_LINK metered peer=carries-macbook-air runner=carries-macbook-air addr=76\.98\.73\.87/.test(line)), 'the gate checks this app\'s own Mac runner');
    assert.ok(f.logs.some(line => /^HUB_GATE ok policy=[0-9a-f]{8} mac=metered s26=away s3=ok/.test(line)), f.logs.join('\n'));
    assert.deepEqual(f.s3.writes.map(write => [write.op, write.key]), [['put', '.probe/555'], ['rm', '.probe/555']], 'the probe leaves nothing behind');
    assert.equal(f.outputs().ios_lane, 'run');
    const receipt = JSON.parse(readFileSync(join(f.root, 'out/gate/hub-receipt-gate.json'), 'utf8'));
    assert.equal(receipt.policy, loadPolicy().sha256, 'every receipt records the full policy digest');
  } finally { await f.cleanup(); }
});

// Story 3.1 (FR-9, AD-13): under a live Lease on `adb` the gate's S26 probe only Peeks, never starting a server or connecting.
test('the gate under a Lease on adb Peeks: present when the -L read works, unknown when it fails, and the adb factory is never used', async () => {
  const f = await gateFixture();
  try {
    const lease = await acquireLease('adb', { holder: 'agent-a', why: 'device proof', forMs: 30 * 60_000, id: 'held', env: f.env, log: () => {} });
    assert.equal(updateLease('adb', lease.lease_id, { device: { phone: 's26', serial: 'R5GL43A7PCH', adb_id: 'adb-R5GL43A7PCH-zz._adb-tls-connect._tcp', adb_port: 5038 } }, { env: f.env, ino: lease.lock_ino }), true);
    const argvs = [];
    const seen = [];
    const reading = (command, args, options) => { argvs.push(args); seen.push(options.env.RUNNER_TRACKING_ID); return 'Packages:\n  Package [x] (1):\n    versionCode=3\n'; };
    const factory = () => { throw new Error('findPhone must not run under a Lease'); };
    await gate(f.configure(), f.deps({ adbFactory: factory, adbRunner: reading }));
    assert.ok(f.logs.some(line => /^HUB_GATE ok policy=[0-9a-f]{8} mac=metered s26=present /.test(line)), f.logs.join('\n'));
    assert.ok(f.logs.some(line => /^HUB_S26_PEEK lease=held adb=adb-R5GL43A7PCH-zz\S* port=5038 /.test(line)), f.logs.join('\n'));
    assert.equal(argvs.length, 1);
    assert.deepEqual(argvs[0].slice(0, 5), ['-L', 'tcp:127.0.0.1:5038', '-s', 'adb-R5GL43A7PCH-zz._adb-tls-connect._tcp', 'shell']);
    assert.deepEqual(seen, ['']);
    for (const args of argvs) assert.doesNotMatch(args.join(' '), /(^| )(start-server|connect|mdns|getprop|kill-server)( |$)/);
    f.logs.length = 0;
    await gate(f.configure(), f.deps({ adbFactory: factory, adbRunner: () => { throw new Error('adb server is gone'); } }));
    assert.ok(f.logs.some(line => /^HUB_GATE ok policy=[0-9a-f]{8} mac=metered s26=unknown /.test(line)), f.logs.join('\n'));
  } finally { await f.cleanup(); }
});

// Story 2.5 (FR-9, AD-7): the gate reserves the S26 for a run that will install to it, and nothing on `adb` for an iOS-only run.
test('the gate reserves adb for a run with an Android lane (one claim, reused by a rerun), and an iOS-only run reserves nothing on adb', async () => {
  const f = await gateFixture();
  try {
    await gate(f.configure(), f.deps());
    assert.deepEqual(listReservations('adb', { env: f.env }).map(entry => [entry.key, entry.repo, entry.run, entry.live]), [['delorenj--tower-of-lost-things--555', 'delorenj/tower-of-lost-things', '555', true]]);
    assert.ok(f.logs.some(line => /^HUB_RESERVATION adb delorenj--tower-of-lost-things--555 until /.test(line)), f.logs.join('\n'));
    assert.deepEqual(listReservations('mac-ios', { env: f.env }), [], 'the gate reserves the S26 only: the Mac\'s is preflight-ios\'s');
    await gate(f.configure(), f.deps());
    assert.ok(f.logs.some(line => /^HUB_RESERVATION_REUSED adb /.test(line)), 'a rerun reuses it');
    assert.deepEqual([...readEvents({ env: f.env })].map(event => event.event), ['claim']);
  } finally { await f.cleanup(); }
  const iosOnly = await gateFixture();
  try {
    const result = await gate(iosOnly.configure(['--platform', 'ios']), iosOnly.deps());
    assert.equal(result.ios_lane, 'run');
    assert.equal(existsSync(join(iosOnly.root, 'locks/adb.reservations')), false, 'nothing was reserved on adb');
    assert.deepEqual([...readEvents({ env: iosOnly.env })], []);
  } finally { await iosOnly.cleanup(); }
});

test('a Reservation that cannot be made never fails the gate: it logs HUB_RESERVATION_FAILED and goes on', async () => {
  const f = await gateFixture();
  try {
    const asked = [];
    const result = await gate(f.configure(), f.deps({ reserver: (name, options) => { asked.push([name, options.env.GITHUB_RUN_ID]); throw new Error('the lock directory is read only\nsecond line'); } }));
    assert.equal(result.ios_lane, 'run');
    assert.deepEqual(asked, [['adb', '555']]);
    assert.ok(f.logs.some(line => line === 'HUB_RESERVATION_FAILED adb the lock directory is read only; the run goes on without a reserved place'), f.logs.join('\n'));
    assert.ok(f.logs.some(line => /^HUB_GATE ok /.test(line)));
  } finally { await f.cleanup(); }
});

test('a policy with no completion block keeps TestFlight opt-in and lets unavailable iOS lanes skip on real runs', async () => {
  const manifest = towerManifest({ ios: { ...towerManifest().ios, export: 'true', archive: 'App.tgz', receipt: 'app.json', store: { archive: 'Store.tgz', receipt: 'store.json', upload: 'true', assign: 'true', signer_sha1: 'F8A5C5309FC1B6C7DD7662A28EA822BE3309C351' } } });
  const f = await gateFixture({ manifest });
  const legacy = join(f.root, 'legacy-policy.json');
  const { completion, ...rest } = JSON.parse(readFileSync(policyFile, 'utf8'));
  writeFileSync(legacy, JSON.stringify(rest));
  try {
    assert.equal((await gate(f.configure(['--dry-run', 'false']), f.deps({ policyFile: legacy }))).testflight, false);
    assert.equal((await gate(f.configure(['--dry-run', 'false', '--testflight', 'true']), f.deps({ policyFile: legacy }))).testflight, true);
    const offline = f.deps({ policyFile: legacy, tailscale: () => peer('', false) });
    const skipped = await gate(f.configure(['--dry-run', 'false', '--testflight', 'true']), offline);
    assert.deepEqual([skipped.ios_lane, skipped.testflight], ['skip-offline', false]);
    const receipt = JSON.parse(readFileSync(join(f.root, 'out/gate/hub-receipt-gate.json'), 'utf8'));
    assert.deepEqual(receipt.gate.completion.required, { android: false, ios: false, testflight: false });
    assert.equal(receipt.gate.completion.lane_unavailable, 'skip');
  } finally { await f.cleanup(); }
});

test('an S26 that adb lists but cannot use (unauthorized) is away, not a red gate: away is the code, not the wording', async () => {
  const f = await gateFixture();
  try {
    const listed = () => ({ startServer() {}, devices: () => [{ id: 'adb-R5GL43A7PCH-x', state: 'unauthorized' }], prop() { throw new Error('device unauthorized'); } });
    const result = await gate(f.configure(), f.deps({ adbFactory: listed }));
    assert.equal(result.ios_lane, 'run');
    assert.ok(f.logs.some(line => /^HUB_GATE ok policy=[0-9a-f]{8} mac=metered s26=away s3=ok/.test(line)), f.logs.join('\n'));
  } finally { await f.cleanup(); }
});

test('the gate decides the iPad lane: home runs it, offline skips it, a metered link over budget defers it unless allowed', async () => {
  const f = await gateFixture();
  try {
    assert.equal((await gate(f.configure(), f.deps({ tailscale: () => peer('192.168.1.23:41641') }))).mac_link, 'home');
    assert.equal((await gate(f.configure(), f.deps({ tailscale: () => peer('', false) }))).ios_lane, 'skip-offline');
    assert.equal((await gate(f.configure(), f.deps({ macProbe: () => ({ runner: 'missing', catchup: 'live' }) }))).ios_lane, 'skip-offline', 'no Runner.Listener of this app\'s own runner on the Mac');
    assert.equal((await gate(f.configure(), f.deps({ runnerStatus: () => ({ status: 'offline', busy: false }) }))).ios_lane, 'skip-offline', 'GitHub shows this app\'s Mac runner offline');
    assert.equal((await gate(f.configure(), f.deps({ macProbe: () => null }))).ios_lane, 'skip-offline', 'off the LAN, an ssh with no answer is a Mac that is gone');
    assert.equal((await gate(f.configure(), f.deps({ macProbe: () => null, tailscale: () => peer('192.168.1.23:41641') }))).ios_lane, 'run', 'on the LAN, a failed ssh alone does not skip the iPad');
    const heavy = JSON.stringify(sampleLatest({ mac_bytes: 400 * 1024 * 1024 }));
    assert.equal((await gate(f.configure(), f.deps({ fetchImpl: serve(heavy) }))).ios_lane, 'skip-metered');
    assert.ok(f.logs.some(line => /^HUB_IOS_DEFERRED /.test(line)));
    assert.equal((await gate(f.configure(['--metered', 'allow']), f.deps({ fetchImpl: serve(heavy) }))).ios_lane, 'run');
    assert.equal((await gate(f.configure(['--platform', 'android']), f.deps())).ios_lane, 'skip-platform');
  } finally { await f.cleanup(); }
});

test('an Android-only app never puts the Mac in scope, whatever platform the run asks for', async () => {
  // Navi carried this case until it gained its iOS lane; a synthetic policy keeps it (the seam is policyBanner's
  // file argument, which only tests pass).
  const navi = policy.apps['AutomaticAI-io/navi'];
  const manifest = {
    schema: 2,
    project: { slug: 'navi', name: 'Navi' },
    version: { read: 'node v.mjs', bump: 'node v.mjs bump' },
    android: { package: navi.android.package, export: 'true', artifact: 'a/App.apk', signer_sha256: navi.android.signer_sha256 },
  };
  const androidOnly = structuredClone(policy);
  androidOnly.apps['AutomaticAI-io/navi'] = { slug: 'navi', lanes: ['android'], tag_prefix: 'navi-v', version: 'tag', android: navi.android };
  delete androidOnly.shared_bundle_allowlist['AutomaticAI-io/navi']; // the allowlist names iOS apps only
  const f = await gateFixture({ manifest, repo: 'AutomaticAI-io/navi' });
  try {
    const policyPath = join(f.root, 'policy.json');
    await writeFile(policyPath, JSON.stringify(androidOnly));
    let asked = false;
    const result = await gate(f.configure(['--platform', 'both']), f.deps({ policyFile: policyPath, tailscale: () => { asked = true; return peer('192.168.1.23:41641'); } }));
    assert.deepEqual([result.ios_lane, result.slug], ['skip-platform', 'navi']);
    assert.equal(asked, false, 'the Mac is not even probed');
  } finally { await f.cleanup(); }
});

// MOBI-15: the live policy against the gate, every app, each with the manifest its pins imply (an iOS app declares ios.store).
function pinnedManifest(app) {
  const store = { archive: 'Store.tgz', receipt: 'store.json', upload: 'true', assign: 'true', signer_sha1: 'F8A5C5309FC1B6C7DD7662A28EA822BE3309C351', ...(app.ios?.store_bundle ? { bundle: app.ios.store_bundle } : {}) };
  return {
    schema: 2,
    project: { slug: app.slug, name: app.slug },
    version: { read: 'node v.mjs', bump: 'node v.mjs bump' },
    ...(app.android ? { android: { package: app.android.package, export: 'true', artifact: 'a/App.apk', signer_sha256: app.android.signer_sha256 } } : {}),
    ...(app.ios ? { ios: { bundle: app.ios.bundle, device: 'true', device_artifact: 'App.xcarchive', export: 'true', archive: 'App.tgz', receipt: 'app.json', store } } : {}),
  };
}

test('the current policy passes the gate for all seven apps, with one shared-bundle warning each for Tower, Gruvato and Navi', async () => {
  assert.equal(Object.keys(policy.apps).length, 7);
  const warned = [];
  for (const [repo, app] of Object.entries(policy.apps)) {
    const f = await gateFixture({ manifest: pinnedManifest(app), repo });
    try {
      const result = await gate(f.configure(['--platform', 'both']), f.deps({ env: { ...f.env, HUB_GATE_ADB_WAIT_MS: '1' } }));
      assert.equal(result.slug, app.slug, repo);
      const shared = f.logs.filter(line => /^::warning::HUB_POLICY shared_bundle /.test(line));
      if (shared.length > 0) warned.push(repo);
      assert.equal(shared.length, repo in policy.shared_bundle_allowlist ? 1 : 0, `${repo}: ${f.logs.join('\n')}`);
    } finally { await f.cleanup(); }
  }
  assert.deepEqual(warned.sort(), Object.keys(policy.shared_bundle_allowlist).sort());
});

test('the gate refuses a shared-id app that is not allowlisted, before anything is spent', async () => {
  const strict = structuredClone(policy);
  delete strict.shared_bundle_allowlist['delorenj/gruvato'];
  const f = await gateFixture({ manifest: pinnedManifest(strict.apps['delorenj/gruvato']), repo: 'delorenj/gruvato' });
  try {
    const policyPath = join(f.root, 'policy.json');
    await writeFile(policyPath, JSON.stringify(strict));
    await assert.rejects(() => gate(f.configure(), f.deps({ policyFile: policyPath })), /HUB_GATE_REFUSED bundle split: delorenj\/gruvato .*\(sh\.delo\.gruvato\)/);
    assert.deepEqual(f.s3.writes, [], 'refused before the write probe');
  } finally { await f.cleanup(); }
});

test('the gate refuses before anything is spent: schema 1, a dropped lane, another repo, strict false, runners, v2 inputs, a real run off a release', async () => {
  const cases = [
    [{ manifest: JSON.stringify({ schema: 1, version: 'x', android: {} }) }, [], /HUB_GATE_REFUSED manifest schema 1/],
    [{ manifest: (() => { const m = towerManifest(); delete m.ios; return m; })() }, [], /HUB_GATE_REFUSED lanes/],
    [{ manifest: towerManifest({ project: { slug: 'gruvato', name: 'G' } }) }, [], /HUB_GATE_REFUSED slug/],
    [{ repo: 'delorenj/someone-else' }, [], /HUB_GATE_REFUSED repo/],
    [{}, ['--strict', 'false'], /HUB_GATE_REFUSED inputs: strict/],
    [{}, ['--linux-runner', '["self-hosted","Linux","gpu"]'], /HUB_GATE_REFUSED inputs: linux_runner/],
    [{}, ['--channel', 'play'], /HUB_GATE_REFUSED inputs: android_channel/],
    [{}, ['--build', '12'], /HUB_GATE_REFUSED inputs: android_channel and build/],
    [{ caller: template.replace('@v1', '@main') }, [], /HUB_GATE_REFUSED caller/],
  ];
  for (const [fixture, flags, refusal] of cases) {
    const f = await gateFixture(fixture);
    try {
      await assert.rejects(gate(f.configure(flags), f.deps()), refusal, String(refusal));
      assert.equal(f.s3.writes.length, 0, 'refused before the probe');
    } finally { await f.cleanup(); }
  }
  const f = await gateFixture();
  try {
    await assert.rejects(gate(f.configure(['--dry-run', 'false']), f.deps({ env: { ...f.env, HUB_REF: 'main' } })), /HUB_GATE_REFUSED hub_ref main/);
    await assert.rejects(gate(f.configure(['--dry-run', 'false']), f.deps({ env: { ...f.env, GITHUB_REF: 'refs/heads/topic' } })), /HUB_GATE_REFUSED ref/);
    await assert.rejects(gate(f.configure(), f.deps({ s3Factory: async () => { throw new Error('op read failed'); } })), /HUB_GATE_REFUSED s3: the build directory write probe failed/);
    await assert.rejects(gate(f.configure(), f.deps({ fetchImpl: serve('{"schema":9}') })), /HUB_GATE_REFUSED s3: .*latest\.json/);
  } finally { await f.cleanup(); }
});

test('the v2 path is gone: no ios-upload command, no v2 exports, no schema 1 lane code', () => {
  for (const name of ['iosUpload', 'planV2', 'androidV2', 'iosExportV2', 'parseVersion', 'tagVersion']) assert.equal(hub[name], undefined, name);
  assert.throws(() => parseConfig(['ios-upload'], {}), /Usage/);
  const sources = readdirSync(join(repoRoot, 'tools/ci/commands')).map(name => readFileSync(join(repoRoot, 'tools/ci/commands', name), 'utf8')).join('\n');
  assert.doesNotMatch(sources, /schema === 1|manifest\.schema === 1/);
});


// ---------------------------------------------------------------------------------------------------- the build directory

import { createS3, jobWriter, mcEnvironment, pruneVersions } from './lib/s3.mjs';
import { dropApk } from './lib/quickdrop.mjs';
import { apkKey, ipaKey, parseLatest } from './lib/latest.mjs';
import { deliver, mergeLatest } from './hub.mjs';
import { deployTrain, dispatchArguments, parseArguments } from '../deploy.mjs';

const secret = 'S3cr3t-writer-key-0123456789';
const credentials = { access: 'mobile-deploy-hub', secret };

test('the writer\'s keys reach only the mc child\'s environment: never argv, never a log, never another credential', () => {
  const calls = [];
  const runner = (command, args, options) => { calls.push({ command, args, env: options.env }); return { ok: true, status: 0, stdout: '', stderr: '' }; };
  const s3 = createS3({ policy, credentials, env: { PATH: '/bin', GH_TOKEN: 'gh-secret', MC_HOST_other: 'http://x:y@z' }, runner });
  s3.putText('{}', 'tower-of-lost-things/latest.json');
  s3.remove('tower-of-lost-things/inflight.json');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.command, 'mc');
    assert.ok(!call.args.join(' ').includes(secret), 'the secret is never in argv');
    assert.equal(call.env.MC_HOST_builds, `http://mobile-deploy-hub:${secret}@127.0.0.1:9012`);
    assert.equal(call.env.GH_TOKEN, undefined);
    assert.equal(call.env.MC_HOST_other, undefined);
  }
  assert.deepEqual(calls[0].args.slice(0, 5), ['--quiet', '--no-color', '--disable-pager', 'cp', '--attr']);
  assert.equal(calls[0].args[5], 'Content-Type="application/json";Cache-Control="no-cache"');
  assert.match(calls[0].args.at(-1), /^builds\/builds\/tower-of-lost-things\/latest\.json$/);
  const failing = createS3({ policy, credentials, env: {}, runner: () => ({ ok: false, status: 1, stdout: '', stderr: `mc: <ERROR> http://mobile-deploy-hub:${secret}@127.0.0.1:9012 refused` }) });
  assert.throws(() => failing.remove('x/y.json'), error => !error.message.includes(secret) && /<redacted>/.test(error.message));
  assert.throws(() => mcEnvironment({}, credentials, 'https://s3.delo.sh'), /loopback only/);
});

// A staged APK and IPA as the lanes leave them, with fake build tools that read the fake APK.
async function deliverFixture({ iosSent = true, iosStatus = 'pending', androidStatus = 'pending' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hub-deliver-'));
  const app = join(root, 'app');
  const out = join(root, 'out');
  const sdk = join(root, 'sdk/build-tools/35.0.0');
  await Promise.all([app, out, sdk].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(join(app, 'mobile-deploy.json'), JSON.stringify(towerManifest()));
  await script(join(sdk, 'apksigner'), `echo "Signer #1 certificate SHA-256 digest: ${towerSigner}"`);
  await script(join(sdk, 'aapt2'), 'set -- $(cat "$3"); echo "package: name=\'$1\' versionCode=\'$3\' versionName=\'$2\'"');
  const staging = join(root, '.cache/mobile-deploy-hub/staging/delorenj-tower-of-lost-things/777');
  await mkdir(join(staging, 'android'), { recursive: true });
  await mkdir(join(staging, 'ios'), { recursive: true });
  const apkName = 'tower-of-lost-things-0.2.2-5.apk';
  await writeFile(join(staging, 'android', apkName), `${towerPackage} 0.2.2 5`);
  const sha = text => execFileSync('sha256sum', [], { input: text }).toString().slice(0, 64);
  const apkSha = sha(`${towerPackage} 0.2.2 5`);
  const ipaName = 'tower-of-lost-things-0.2.2-5.ipa';
  if (iosSent) await writeFile(join(staging, 'ios', ipaName), 'ipa bytes');
  const receipts = join(out, 'receipts');
  await mkdir(receipts, { recursive: true });
  await writeFile(join(receipts, 'hub-receipt-plan.json'), JSON.stringify({ lane: 'plan', version: '0.2.2', sha: 'b'.repeat(40) }));
  await writeFile(join(receipts, 'hub-receipt-android.json'), JSON.stringify({ lane: 'android', outcome: 'success', version: '0.2.2', staged: { name: apkName, bytes: 22, sha256: apkSha }, quickdrop: { status: 'written', name: apkName }, delivery: { platform: 'android', status: androidStatus, reason: androidStatus === 'pending' ? "not on big-chungus's adb" : null, sha256: apkSha } }));
  await writeFile(join(receipts, 'hub-receipt-ios.json'), JSON.stringify({ lane: 'ios', outcome: 'success', version: '0.2.2', ipa: { verified: true, sha256: sha('ipa bytes'), bytes: 9, build: '5', sent: iosSent, staged_name: iosSent ? ipaName : null }, delivery: { platform: 'ios', status: iosStatus, reason: iosStatus === 'pending' ? 'asleep or away' : null }, mac_bytes: { in: 1000, out: 9 } }));
  const env = { PATH: process.env.PATH, ANDROID_HOME: join(root, 'sdk'), JAVA_HOME: join(root, 'java'), GITHUB_REPOSITORY: 'delorenj/tower-of-lost-things', GITHUB_RUN_ID: '777', GITHUB_RUN_ATTEMPT: '1', HUB_REF: 'v1.1.0', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_NEEDS: JSON.stringify({ plan: { result: 'success' }, android: { result: 'success' }, ios: { result: 'success' } }) };
  const configure = (extra = []) => ({ ...parseConfig(['deliver', '--manifest', 'mobile-deploy.json', '--out', out, '--version', '0.2.2', '--android-code', '5', '--build-sha', 'b'.repeat(40), ...extra], env), cwd: app });
  const s3 = fakeS3();
  const pages = { writes: [] };
  const logs = [];
  return { root, staging, env, configure, s3, logs, apkSha, pages, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('deliver publishes in order: versioned objects, manifest.plist, latest.json, then the pages; then retention and inflight', async () => {
  const f = await deliverFixture();
  try {
    const inflight = JSON.stringify({ version: '0.2.2', run: { repo: 'delorenj/tower-of-lost-things', id: '777', attempt: 1, url: null }, started_at: '2026-10-09T20:00:00Z', platforms: ['android', 'ios'] });
    const result = await deliver(f.configure(['--dry-run', 'false']), { env: f.env, home: f.root, fetchImpl: serve(inflight, 'tower-of-lost-things/inflight.json'), s3Factory: async () => f.s3, log: line => f.logs.push(line) });
    const keys = f.s3.writes.map(write => `${write.op} ${write.key}`);
    const at = key => keys.indexOf(key);
    assert.ok(at('put tower-of-lost-things/0.2.2/tower-of-lost-things-0.2.2-5.apk') >= 0, keys.join('\n'));
    assert.ok(at('put tower-of-lost-things/0.2.2/tower-of-lost-things-0.2.2-5.ipa') >= 0);
    assert.ok(at('put tower-of-lost-things/0.2.2/tower-of-lost-things-0.2.2-5.ipa') < at('put tower-of-lost-things/ios/manifest.plist'));
    assert.ok(at('put tower-of-lost-things/ios/manifest.plist') < at('put tower-of-lost-things/latest.json'));
    assert.ok(at('put tower-of-lost-things/latest.json') < at('put tower-of-lost-things/index.html'));
    assert.ok(at('put tower-of-lost-things/index.html') < at('put index.html'));
    assert.equal(keys.at(-1), 'rm tower-of-lost-things/inflight.json');
    const latest = parseLatest(f.s3.writes.find(write => write.key === 'tower-of-lost-things/latest.json').text, { base: policy.delivery.s3.public });
    assert.deepEqual([latest.android.device.status, latest.ios.device.status, latest.mac_bytes], ['pending', 'pending', 1009]);
    assert.equal(latest.android.quickdrop, 'builds/tower-of-lost-things-0.2.2-5.apk');
    assert.equal(latest.ios.install_url, 'itms-services://?action=download-manifest&url=https://s3.delo.sh/builds/tower-of-lost-things/ios/manifest.plist');
    assert.match(f.s3.writes.find(write => write.key === 'tower-of-lost-things/ios/manifest.plist').text, /<string>software-package<\/string>[\s\S]*tower-of-lost-things-0\.2\.2-5\.ipa/);
    assert.deepEqual(result.published.apk, latest.android.url);
    assert.ok(f.logs.some(line => /^HUB_PUBLISHED tower-of-lost-things 0\.2\.2/.test(line)), f.logs.join('\n'));
  } finally { await f.cleanup(); }
});

test('iOS delivery rerun after a later action failure retains and republishes the exact IPA', async () => {
  const f = await deliverFixture();
  try {
    const config = { ...f.configure(['--dry-run', 'false']), scope: 'ios' };
    const invoke = env => deliver(config, { env, home: f.root, fetchImpl: notFound, s3Factory: async () => f.s3, log: () => {} });
    const path = join(f.staging, 'ios', 'tower-of-lost-things-0.2.2-5.ipa');
    await invoke(f.env);
    assert.equal(readFileSync(path, 'utf8'), 'ipa bytes');
    // A later composite publish failure reruns deliver while ios remains successful.
    await invoke({ ...f.env, GITHUB_RUN_ATTEMPT: '2' });
    assert.equal(readFileSync(path, 'utf8'), 'ipa bytes');
    assert.equal(f.s3.writes.filter(write => write.op === 'put' && write.key.endsWith('.ipa')).length, 2);
    writeFileSync(path, 'tampered');
    await assert.rejects(invoke({ ...f.env, GITHUB_RUN_ATTEMPT: '3' }), /staged IPA has sha256/);
  } finally { await f.cleanup(); }
});

test('a dry run deliver checks and renders everything and writes nothing', async () => {
  const f = await deliverFixture({ iosSent: false });
  try {
    const result = await deliver(f.configure(), { env: f.env, home: f.root, fetchImpl: notFound, s3Factory: async () => { throw new Error('a dry run must not ask for the writer'); }, log: line => f.logs.push(line) });
    assert.equal(result.dryRun, true);
    assert.equal(f.s3.writes.length, 0);
    assert.ok(f.logs.some(line => /^HUB_PUBLISH_DRY_RUN would publish .*tower-of-lost-things-0\.2\.2-5\.apk.*nothing was written$/.test(line)), f.logs.join('\n'));
    assert.equal(existsSync(join(f.staging, 'android')), false, 'Android staging is removed');
    assert.ok(result.published.ota, 'the would-be links reach the checked event');
  } finally { await f.cleanup(); }
});

test('the pointer only moves forward: an older run keeps the newer block and uploads none of its bytes', async () => {
  const f = await deliverFixture();
  try {
    const newer = sampleLatest({ version: '0.2.3' });
    newer.android = { ...newer.android, version: '0.2.3', code: 9, key: apkKey('tower-of-lost-things', '0.2.3', 9), url: `https://s3.delo.sh/builds/${apkKey('tower-of-lost-things', '0.2.3', 9)}`, run: { ...newer.run, id: '900' } };
    newer.ios = { ...newer.ios, version: '0.2.3', build: '9', key: ipaKey('tower-of-lost-things', '0.2.3', '9'), url: `https://s3.delo.sh/builds/${ipaKey('tower-of-lost-things', '0.2.3', '9')}`, run: { ...newer.run, id: '900' } };
    await deliver(f.configure(['--dry-run', 'false']), { env: f.env, home: f.root, fetchImpl: serve(JSON.stringify(newer), 'tower-of-lost-things/latest.json'), s3Factory: async () => f.s3, log: line => f.logs.push(line) });
    assert.ok(f.logs.filter(line => /^HUB_POINTER kept 0\.2\.3/.test(line)).length === 2, f.logs.join('\n'));
    assert.ok(!f.s3.writes.some(write => /0\.2\.2-5\.(apk|ipa)$/.test(write.key)), 'no older bytes uploaded');
    assert.ok(!f.s3.writes.some(write => /latest\.json$|index\.html$/.test(write.key)), 'no block moved: latest.json, its top level and the pages stay as they are');
    assert.ok(f.logs.some(line => /^HUB_PUBLISHED nothing for android and ios: the pointer stays/.test(line)), f.logs.join('\n'));
  } finally { await f.cleanup(); }
});

test('an iPad installed over a metered link has no over-the-air copy, and its manifest.plist goes away', async () => {
  const f = await deliverFixture({ iosSent: false, iosStatus: 'installed' });
  try {
    await deliver(f.configure(['--dry-run', 'false']), { env: f.env, home: f.root, fetchImpl: notFound, s3Factory: async () => f.s3, log: () => {} });
    const written = parseLatest(f.s3.writes.find(write => write.key === 'tower-of-lost-things/latest.json').text);
    assert.deepEqual([written.ios.key, written.ios.install_url, written.ios.device.status, written.ios.device.by], [null, null, 'installed', 'deploy']);
    assert.ok(f.s3.writes.some(write => write.op === 'rm' && write.key === 'tower-of-lost-things/ios/manifest.plist'));
  } finally { await f.cleanup(); }
});

test('a rerun of the same release keeps a device state the run did not see (the catch-up may have installed it)', () => {
  const current = sampleLatest();
  current.android.device = { ...current.android.device, status: 'installed', by: 'catch-up', reason: null };
  const next = structuredClone(sampleLatest().android);
  const merged = mergeLatest({ current, candidates: { android: next, ios: null }, top: { slug: current.slug, name: current.name, version: '0.2.2', commit: current.commit, hub_ref: 'v1.1.0', run: current.run, correlation: current.correlation }, stamp: '2026-10-09T21:00:00Z', log: () => {} });
  assert.deepEqual([merged.pointer.android, merged.latest.android.device.status, merged.latest.android.device.by], ['replaced', 'installed', 'catch-up']);
});

test('retention: current APK and IPA only, and nothing latest.json names', () => {
  const objects = [];
  for (let patch = 1; patch <= 7; patch += 1) {
    objects.push({ key: `gruvato/0.2.${patch}/gruvato-0.2.${patch}-${2000 + patch}.apk`, size: 1 }, { key: `gruvato/0.2.${patch}/receipt.json`, size: 1 });
    objects.push({ key: `gruvato/0.2.${patch}/gruvato-0.2.${patch}-0.2.${patch}.ipa`, size: 1 });
  }
  objects.push({ key: 'gruvato/latest.json', size: 1 }, { key: 'gruvato/ios/manifest.plist', size: 1 });
  const removed = [];
  const s3 = { list: () => objects, remove: key => removed.push(key) };
  const latest = { android: { version: '0.2.7', key: 'gruvato/0.2.7/gruvato-0.2.7-2007.apk' }, ios: { version: '0.2.7', key: 'gruvato/0.2.7/gruvato-0.2.7-0.2.7.ipa' } };
  pruneVersions({ s3, policy, slug: 'gruvato', latest });
  const left = objects.map(item => item.key).filter(key => !removed.includes(key));
  assert.deepEqual(left.filter(key => key.endsWith('.apk')).map(key => key.split('/')[1]), ['0.2.7']);
  assert.deepEqual(left.filter(key => key.endsWith('.ipa')), ['gruvato/0.2.7/gruvato-0.2.7-0.2.7.ipa'], 'an old IPA URL is a 404: OTA can never offer a downgrade');
  assert.ok(left.includes('gruvato/latest.json') && left.includes('gruvato/ios/manifest.plist'));
  assert.ok(!left.some(key => /0\.2\.[12]\//.test(key)), 'old version folders go entirely');
});

// ---------------------------------------------------------------------------------------------------- Quickdrop

test('Quickdrop: a regular file through Syncthing\'s temporary name, one per app, and a size cap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hub-quickdrop-'));
  try {
    const dir = join(root, 'quickdrop/builds');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'tower-of-lost-things-0.2.1-4.apk'), 'old');
    await writeFile(join(dir, 'green-in-between-0.0.20-20.apk'), 'other app');
    await writeFile(join(root, 'Jarads.apk'), 'his');
    const apk = join(root, 'App.apk');
    await writeFile(apk, 'new apk bytes');
    const logs = [];
    const dropped = dropApk({ apk, dir, name: 'tower-of-lost-things-0.2.2-5.apk', slug: 'tower-of-lost-things', maxBytes: 120e6, log: line => logs.push(line) });
    assert.equal(dropped.status, 'written');
    const info = lstatSync(join(dir, 'tower-of-lost-things-0.2.2-5.apk'));
    assert.ok(info.isFile() && !info.isSymbolicLink());
    assert.deepEqual(readdirSync(dir).sort(), ['green-in-between-0.0.20-20.apk', 'tower-of-lost-things-0.2.2-5.apk'], 'the older Tower APK is gone, other apps stay, no temporary file is left');
    assert.match(logs[0], /^HUB_QUICKDROP tower-of-lost-things-0\.2\.2-5\.apk 13 bytes; removed tower-of-lost-things-0\.2\.1-4\.apk$/);
    const big = dropApk({ apk, dir, name: 'gruvato-0.2.5-2005.apk', slug: 'gruvato', maxBytes: 5, log: line => logs.push(line) });
    assert.equal(big.status, 'skipped');
    assert.match(logs.at(-1), /^HUB_QUICKDROP_SKIPPED 13 bytes/);
    assert.equal(existsSync(join(dir, 'gruvato-0.2.5-2005.apk')), false);
    assert.throws(() => dropApk({ apk, dir, name: '../evil.apk', slug: 'gruvato', maxBytes: 1e9 }), /not a hub APK name/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------------- the front door

import * as frontDoor from '../deploy.mjs';

function fakeGh({ red = false, conclusion = () => 0, repo = 'delorenj/gruvato' } = {}) {
  const calls = [];
  let dispatched = 0;
  const runs = () => [
    ...(red ? [{ databaseId: 10, headSha: 'a'.repeat(40), event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', url: 'https://x/10', displayTitle: 'Deploy REAL both bump=patch', createdAt: red === true ? '2026-10-08T12:00:00Z' : red }] : []),
    ...(dispatched > 0 ? [{ databaseId: 20 + dispatched, headSha: 'a'.repeat(40), event: 'workflow_dispatch', status: 'in_progress', url: `https://x/${20 + dispatched}`, displayTitle: 'Deploy (dry run)' }] : []),
  ];
  const gh = (args, options = {}) => {
    calls.push(args.join(' '));
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify(runs());
    if (args[0] === 'repo') return `${repo}\n`;
    if (args[0] === 'api' && args.some(arg => /commits\/main$/.test(arg))) return `${'a'.repeat(40)}\n`;
    if (args[0] === 'api' && args.some(arg => /actions\/runners$/.test(arg))) return JSON.stringify([{ name: 'mac', status: 'offline', labels: ['self-hosted', 'macOS'] }]);
    if (args[0] === 'api' && args.includes('Accept: application/vnd.github.raw')) {
      if (args.some(arg => /tools\/ci\/policy\.json/.test(arg))) return JSON.stringify({ apps: { [repo]: { lanes: ['android', 'ios'], android: {} } } });
      if (args.some(arg => /deploy\.yml/.test(arg))) return '    with:\n      manifest: tools/ci/mobile-deploy.json\n';
      return JSON.stringify({ schema: 2, android: {}, ios: {} });
    }
    if (args[0] === 'workflow' && args[1] === 'run') { dispatched += 1; return ''; }
    if (args[0] === 'api' && args.some(arg => /actions\/runs\/\d+$/.test(arg))) return JSON.stringify({ status: 'completed', conclusion: conclusion(args) === 0 ? 'success' : 'failure' });
    return '';
  };
  return { gh, calls };
}

test('the front door: no iPad proof ledger, --metered passes through, and the train is Jarad\'s order', () => {
  for (const gone of ['ledgerPath', 'readLedger', 'recordProof', 'proofFor']) assert.equal(frontDoor[gone], undefined, gone);
  const options = parseArguments(['--metered', 'allow', '--dry-run', 'false']);
  assert.deepEqual([options.metered, options.dryRun, options.mode], ['allow', false, 'deploy']);
  assert.ok(dispatchArguments(options).includes('metered=allow'));
  assert.throws(() => parseArguments(['--metered', 'sure']), /metered must be one of auto, allow/);
  assert.equal(parseArguments(['train']).mode, 'train');
  assert.throws(() => parseArguments(['train', '--repo', 'delorenj/gruvato']), /drop --repo/);
});

const completionReaderFixture = (_gh, repo, id) => ({ schema: 1, repo, run: { id: String(id), attempt: 1 }, verdict: 'COMPLETE', platform: 'both', dry_run: true, bumped: true, summary: 'verified', required: [], targets: [], owed: [], failure: null });

test('a red last real run earns an offer of the rerun, never a refusal; an offline Mac and an away S26 earn notes', async () => {
  const { gh, calls } = fakeGh({ red: true });
  const logs = [];
  const now = () => Date.parse('2026-10-09T12:00:00Z');
  const result = await frontDoor.deploy(parseArguments(['--dry-run', 'false', '--repo', 'delorenj/gruvato']), { gh, completionReader: (...args) => ({ ...completionReaderFixture(...args), dry_run: false }), git: () => 'main\n', adb: args => (args[0] === 'devices' ? 'List of devices attached\n' : ''), host: 'big-chungus', prompt: null, log: line => logs.push(line), sleep: async () => {}, timeoutMs: 5000, pollMs: 1, now });
  assert.equal(result.status, 0);
  assert.ok(logs.some(line => /^DEPLOY_LAST_REAL_RED 10 failure .*gh run rerun 10 --failed/.test(line)), logs.join('\n'));
  // Past the 7-day window its receipts and staging are gone, so a rerun would publish nothing: no offer.
  const old = fakeGh({ red: '2026-09-30T12:00:00Z' });
  const oldLogs = [];
  let asked = false;
  await frontDoor.deploy(parseArguments(['--dry-run', 'false', '--repo', 'delorenj/gruvato']), { gh: old.gh, git: () => 'main\n', prompt: async () => { asked = true; return 'y'; }, log: line => oldLogs.push(line), sleep: async () => {}, timeoutMs: 5000, pollMs: 1, now });
  assert.equal(asked, false, 'no rerun offered for a run older than 7 days');
  assert.ok(oldLogs.some(line => /^DEPLOY_LAST_REAL_RED 10 failure .*9 days old, past the 7-day window/.test(line)), oldLogs.join('\n'));
  assert.ok(old.calls.some(call => /^workflow run deploy\.yml/.test(call)), 'a new version is dispatched instead');
  assert.ok(logs.some(line => /^DEPLOY_NOTE the iPad lane will be skipped: mac offline/.test(line)));
  assert.ok(logs.some(line => /^DEPLOY_NOTE the S26 is away; it will be pending/.test(line)));
  assert.ok(calls.some(call => /^workflow run deploy\.yml --ref main --repo delorenj\/gruvato .*-f metered=auto$/.test(call)), calls.join('\n'));
}, { timeout: 60_000 });

// A dispatch fake for dispatchRun: `answers` says what each `gh workflow run` does (an Error throws; 'ghost' throws
// HTTP 500 yet starts a run), and `runs` is what `gh run list` would show.
function flakyDispatch(answers) {
  const sha = 'a'.repeat(40);
  const runs = [{ databaseId: 5, headSha: sha, event: 'workflow_dispatch', status: 'completed', url: 'https://x/5' }];
  let sent = 0;
  const gh = () => {
    const answer = answers[sent];
    sent += 1;
    const start = () => runs.push({ databaseId: 10 + sent, headSha: sha, event: 'workflow_dispatch', status: 'queued', url: `https://x/${10 + sent}` });
    if (answer === 'ghost') { start(); throw new Error('gh workflow failed: could not create workflow dispatch event: HTTP 500 (https://api.github.com/...)'); }
    if (answer instanceof Error) throw answer;
    start();
    return '';
  };
  const logs = [];
  let listFails = 0;
  const listRuns = () => { if (listFails > 0) { listFails -= 1; throw new Error('gh run failed: HTTP 502'); } return runs; };
  const base = { gh, listRuns, retries: frontDoor.dispatchRetries, after: 5, sha, sleep: async () => {}, log: line => logs.push(line), pollMs: 1, timeoutMs: 50, args: ['workflow', 'run', 'deploy.yml'] };
  return { base, logs, sent: () => sent, failList: n => { listFails = n; } };
}

const http500 = new Error('gh workflow failed: could not create workflow dispatch event: HTTP 500 (https://api.github.com/repos/delorenj/tower-of-lost-things/actions/workflows/379324587/dispatches)');

test('a dispatch GitHub answers with a 5xx is sent again once no run appeared, and never when one did', async () => {
  assert.equal(frontDoor.transientDispatchError(http500), true);
  assert.equal(frontDoor.transientDispatchError(new Error('gh workflow failed: HTTP 502: Bad Gateway')), true);
  assert.equal(frontDoor.transientDispatchError(new Error('gh workflow failed: read tcp: connection reset by peer')), true);
  assert.equal(frontDoor.transientDispatchError(new Error('gh workflow failed: HTTP 422: Unexpected inputs provided')), false);
  assert.equal(frontDoor.transientDispatchError(new Error('gh workflow failed: HTTP 404: Not Found')), false);

  // 500, nothing ran: the second attempt starts the run.
  const retry = flakyDispatch([http500, 'ok']);
  let sent = 0;
  const started = await frontDoor.dispatchRun({ ...retry.base, onSent: () => { sent += 1; } });
  assert.deepEqual(started.map(run => run.databaseId), [12]);
  assert.equal(retry.sent(), 2);
  assert.equal(sent, 1, 'onSent marks the accepted dispatch');
  assert.match(retry.logs.join('\n'), /^DEPLOY_DISPATCH_RETRY attempt 2 of 3: attempt 1 failed \(gh workflow failed: could not create workflow dispatch event: HTTP 500/m);

  // 500, but the run started anyway: that run is used, the dispatch is not sent again.
  const ghost = flakyDispatch(['ghost', 'ok']);
  const found = await frontDoor.dispatchRun({ ...ghost.base, prefix: 'SHIP' });
  assert.deepEqual(found.map(run => run.databaseId), [11]);
  assert.equal(ghost.sent(), 1, 'a run that appeared after a 5xx is never dispatched a second time');
  assert.match(ghost.logs.join('\n'), /^SHIP_DISPATCH_RECOVERED attempt 1 failed .* but started run 11; not sending it again$/m);

  // The run list failing too while GitHub is down reads as "nothing seen yet", not as the end of the retry.
  const listing = flakyDispatch([http500, 'ok']);
  listing.failList(3);
  assert.deepEqual((await frontDoor.dispatchRun(listing.base)).map(run => run.databaseId), [12]);

  // A REAL run on the sha after a failed dry attempt is someone else's: never adopted, the dry dispatch goes again.
  const foreign = flakyDispatch([http500, 'ok']);
  const realRuns = foreign.base.listRuns();
  realRuns.push({ databaseId: 9, headSha: 'a'.repeat(40), event: 'workflow_dispatch', status: 'queued', url: 'https://x/9', displayTitle: 'Deploy REAL both bump=patch' });
  const mine = await frontDoor.dispatchRun(foreign.base);
  assert.equal(foreign.sent(), 2);
  assert.ok(mine.some(run => run.databaseId === 12));

  // A real dispatch (retries 0) is never sent twice: a late run would be a second real run and a second bump.
  const real = flakyDispatch([http500, 'ok']);
  await assert.rejects(frontDoor.dispatchRun({ ...real.base, retries: 0 }), /HTTP 500/);
  assert.equal(real.sent(), 1);

  // A 4xx is the caller's fault: thrown at once, never retried.
  const bad = flakyDispatch([new Error('gh workflow failed: HTTP 422: Unexpected inputs provided'), 'ok']);
  await assert.rejects(frontDoor.dispatchRun(bad.base), /HTTP 422/);
  assert.equal(bad.sent(), 1);

  // A 5xx every time: three attempts, then the error, as before.
  const down = flakyDispatch([http500, http500, http500, 'ok']);
  await assert.rejects(frontDoor.dispatchRun(down.base), /HTTP 500/);
  assert.equal(down.sent(), 3);
  assert.equal(down.logs.filter(line => line.startsWith('DEPLOY_DISPATCH_RETRY')).length, 2);
});

test('the front door and the release dry runs ride out one HTTP 500 on the dispatch', async () => {
  const { gh: inner, calls } = fakeGh();
  let failed = false;
  const gh = (args, options) => {
    if (args[0] === 'workflow' && args[1] === 'run' && !failed) { failed = true; calls.push(args.join(' ')); throw http500; }
    return inner(args, options);
  };
  const logs = [];
  const result = await frontDoor.deploy(parseArguments(['--dry-run', 'true', '--repo', 'delorenj/gruvato']), { gh, completionReader: completionReaderFixture, git: () => 'main\n', log: line => logs.push(line), sleep: async () => {}, timeoutMs: 50, pollMs: 1 });
  assert.equal(result.status, 0, logs.join('\n'));
  assert.equal(calls.filter(call => /^workflow run deploy\.yml/.test(call)).length, 2);
  assert.ok(logs.some(line => /^DEPLOY_DISPATCH_RETRY attempt 2 of 3/.test(line)), logs.join('\n'));
  assert.ok(logs.some(line => /^DEPLOY_RUN 21 /.test(line)), logs.join('\n'));

  // The same HTTP 500 on a REAL deploy is thrown, as before: it is never sent a second time.
  const realCalls = [];
  const realGh = (args, options) => {
    if (args[0] === 'workflow' && args[1] === 'run') { realCalls.push(args.join(' ')); throw http500; }
    return fakeGh().gh(args, options);
  };
  await assert.rejects(frontDoor.deploy(parseArguments(['--dry-run', 'false', '--repo', 'delorenj/gruvato']), { gh: realGh, git: () => 'main\n', log: () => {}, sleep: async () => {}, timeoutMs: 50, pollMs: 1 }), /HTTP 500/);
  assert.equal(realCalls.length, 1);
});

test('the train dispatches Tower, then Green In Between, then Gruvato, and stops at the first red run', async () => {
  const seen = [];
  const { gh } = fakeGh({ conclusion: () => (seen.length === 2 ? 1 : 0) });
  const logged = [];
  const recordingGh = (args, options) => { if (args[0] === 'workflow') seen.push(args[args.indexOf('--repo') + 1]); return gh(args, options); };
  const result = await deployTrain(parseArguments(['train']), { gh: recordingGh, completionReader: completionReaderFixture, git: () => 'main\n', log: line => logged.push(line), sleep: async () => {}, timeoutMs: 5000, pollMs: 1 });
  assert.deepEqual(seen, ['delorenj/tower-of-lost-things', 'delorenj/green-in-between']);
  assert.equal(result.stopped, 'delorenj/green-in-between');
  assert.equal(result.status, 1);
  assert.ok(logged.some(line => /^DEPLOY_TRAIN stopped at delorenj\/green-in-between/.test(line)));
});

// ---------------------------------------------------------------------------------------------------- conformance and release

import { checkApp, miseTasks, scriptsOf } from '../conformance.mjs';
import { flipInnerRefs, notesMaxBytes, notesPath, pauseCandybarsOf, pinTag, releaseNotes, remoteTag, rollbackFor, rollbackLine, stopUnitsOf, tagArgs, tagMessage, unitsIn } from '../release.mjs';

test('conformance: the template caller and a clean app pass; uploads, bumps, tags and announcements outside the hub fail', () => {
  const app = { slug: 'gruvato', lanes: ['android', 'ios'] };
  const manifest = JSON.stringify(towerManifest({ project: { slug: 'gruvato', name: 'Gruvato' } }));
  const files = {
    '.github/workflows/deploy.yml': template,
    'tools/ci/mobile-deploy.json': manifest,
    '.github/workflows/website.yml': 'jobs:\n  site:\n    runs-on: [self-hosted, Linux]\n',
    'mise.toml': '[tasks."android:build"]\nrun = "scripts/android/build.sh"\n[tasks."version"]\nrun = "\'{{config_root}}/.mise/scripts/versioning.sh\' current"\n[tasks."deploy:check"]\nrun = "node --test tools/ci/mobile-deploy.test.mjs"\n',
    'scripts/android/build.sh': 'pnpm tauri android build\n',
    'tools/ci/mobile-deploy.test.mjs': "assert.doesNotMatch(mise, /version:bump|bb-emit/)\n",
  };
  const open = extra => ({ read: path => { const all = { ...files, ...extra }; if (!(path in all)) throw Object.assign(new Error('404'), { code: 'ENOENT' }); return all[path]; }, list: () => Object.keys({ ...files, ...extra }).filter(path => path.startsWith('.github/workflows/')) });
  assert.deepEqual(checkApp({ repo: 'delorenj/gruvato', app, policy, ...open({}) }), []);
  const bad = checkApp({ repo: 'delorenj/gruvato', app, policy, ...open({
    '.github/workflows/deploy.yml': template.replace('@v1', '@main'),
    '.github/workflows/sideload.yml': 'steps:\n  - run: gh release create v1 app.apk\n',
    'mise.toml': `${files['mise.toml']}[tasks.build]\nrun = "scripts/release/bump-build-version.sh && pnpm build"\n[tasks.ship]\nrun = "bb-emit --type x"\n[tasks.tag]\nrun = "git tag -a v1.2.3 -m x"\n`,
    'scripts/release/bump-build-version.sh': 'git tag -a "$v"\n',
  }) });
  for (const expected of [/deploy\.yml: not an accepted copy/, /sideload\.yml: gh release create\/upload outside the hub/, /task build: the task would bump/, /task ship: the task would announce/, /task tag: the task would tag/]) {
    assert.ok(bad.some(problem => expected.test(problem)), `${expected}\n${bad.join('\n')}`);
  }
  assert.deepEqual(miseTasks('[tasks."a:b"]\nrun = "x"\n[env]\nX = 1\n[tasks.c]\nrun = "y"\n').map(task => task.name), ['a:b', 'c']);
  assert.deepEqual(scriptsOf('run = "scripts/a.sh && node tools/b.mjs && \'{{config_root}}/.mise/scripts/v.sh\' x"'), ['scripts/a.sh', 'tools/b.mjs', '.mise/scripts/v.sh']);
});

test('conformance: package-only scaffold bump/sync tasks still refuse without an app exception', () => {
  for (const [task, command] of [['version:bump', 'bump patch'], ['version:bump-minor', 'bump minor'], ['version:bump-major', 'bump major'], ['version:sync', 'sync']]) {
    const files = {
      '.github/workflows/deploy.yml': template,
      'tools/ci/mobile-deploy.json': JSON.stringify(towerManifest()),
      'mise.toml': `[tasks."${task}"]\nrun = "{{config_root}}/.mise/scripts/versioning.sh ${command}"\n`,
      '.mise/version-files.conf': 'json package.json\n',
    };
    const open = { read: path => files[path], list: () => ['.github/workflows/deploy.yml'] };
    const problems = checkApp({ repo: 'fixture/monorepo', app: policy.apps['delorenj/tower-of-lost-things'], policy, ...open });
    assert.ok(problems.includes(`fixture/monorepo mise task ${task}: the task would bump outside the hub`), problems.join('\n'));
  }
});

test('release flips every inner actions/hub ref to the exact tag in one edit', () => {
  const text = readFileSync(join(repoRoot, '.github/workflows/mobile-deploy.yml'), 'utf8');
  const flipped = flipInnerRefs(text, 'v1.2.3');
  assert.deepEqual([...new Set([...flipped.matchAll(/uses: delorenj\/mobile-deploy-hub\/actions\/hub@(\S+)/g)].map(match => match[1]))], ['v1.2.3']);
  assert.equal(flipped.split('\n').length, text.split('\n').length);
});

// Story 2.8: docs/hub-releases.md carries each hub release's notes into its tag annotation (one mechanism for every release).
test('release notes: the section of the tag, bounded by the next heading, trimmed; no section or an empty one is null', () => {
  const text = '# Hub release notes\n\nintro\n\n## v1.2.47 (next)\n\nnewer\n\n## v1.2.46\n\nfirst line\n\n### Sub heading\n- item\n\n## v1.2.4\n\nolder\n';
  assert.equal(releaseNotes(text, 'v1.2.46'), 'first line\n\n### Sub heading\n- item');
  assert.equal(releaseNotes(text, 'v1.2.4'), 'older', 'v1.2.4 is not a prefix match of v1.2.46, and the last section ends at the end of the file');
  assert.equal(releaseNotes(text, 'v1.2.47'), 'newer', 'a heading may carry more words after the tag');
  assert.equal(releaseNotes(text, 'v1.2.9'), null);
  assert.equal(releaseNotes('## v1.2.5\n\n## v1.2.6\nx\n', 'v1.2.5'), null, 'an empty section is no section');
  assert.equal(releaseNotes(undefined, 'v1.2.5'), null);
});

test('release notes: the annotation is the header, the notes, then the dry-run lines; without notes it is exactly what it was', () => {
  assert.equal(tagMessage('v1.2.46', 'Release dry runs pending.', 'a\nb'), 'mobile-deploy-hub v1.2.46\n\na\nb\n\nRelease dry runs pending.');
  assert.equal(tagMessage('v1.2.46', 'Release dry runs pending.', null), 'mobile-deploy-hub v1.2.46\n\nRelease dry runs pending.');
  assert.equal(tagMessage('v1.2.46', 'Release dry runs pending.'), 'mobile-deploy-hub v1.2.46\n\nRelease dry runs pending.');
  assert.deepEqual(tagArgs('v1.2.46', null, 'm'), ['tag', '-a', '--cleanup=whitespace', 'v1.2.46', '-m', 'm']);
  assert.deepEqual(tagArgs('v1.2.46', 'abc', 'm', { force: true }), ['tag', '-f', '-a', '--cleanup=whitespace', 'v1.2.46', 'abc', '-m', 'm']);
});

test('release notes: git keeps a notes heading in the annotation (--cleanup=whitespace), and re-annotating keeps the notes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hub-notes-'));
  try {
    const run = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
    run('init', '-q', '-b', 'main');
    await writeFile(join(root, 'f'), 'x');
    run('add', 'f');
    run('commit', '-q', '-m', 'one');
    const notes = releaseNotes('## v1.2.46\n\nintro\n\n### Read this first\n- fairness\n', 'v1.2.46');
    run(...tagArgs('v1.2.46', null, tagMessage('v1.2.46', 'Release dry runs pending.', notes)));
    const annotation = () => run('tag', '-l', '--format=%(contents)', 'v1.2.46').trimEnd();
    assert.equal(annotation(), 'mobile-deploy-hub v1.2.46\n\nintro\n\n### Read this first\n- fairness\n\nRelease dry runs pending.');
    const commit = run('rev-parse', 'HEAD').trim();
    run(...tagArgs('v1.2.46', commit, tagMessage('v1.2.46', 'Release dry runs, all green:\nrepo: green 1', notes), { force: true }));
    assert.match(annotation(), /^mobile-deploy-hub v1\.2\.46\n\nintro\n\n### Read this first\n- fairness\n\nRelease dry runs, all green:\nrepo: green 1$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// MOBI-37 review: the Node 26 leg of check.yml must run on Node 26. The workflow hands each leg its major as NODE_MATRIX_MAJOR;
// this test fails the leg whose `mise run --tool node@<n>` override did not take (it would otherwise pass on the task's own Node 24).
test('check.yml runs the suite on Node 24 and Node 26, and each leg proves the Node it ran on', () => {
  const text = readFileSync(join(repoRoot, '.github/workflows/check.yml'), 'utf8');
  assert.match(text, /^\s+node: \['24', '26'\]$/m);
  assert.match(text, /^\s+- run: mise run --tool node@\$\{\{ matrix\.node \}\} check\n\s+env:\n\s+NODE_MATRIX_MAJOR: \$\{\{ matrix\.node \}\}$/m);
  assert.match(text, /install_args: node@\$\{\{ matrix\.node \}\} actionlint@1\.7\.12/);
  const expected = process.env.NODE_MATRIX_MAJOR;
  if (expected !== undefined) assert.equal(process.versions.node.split('.')[0], expected, `this leg is named Node ${expected} and ran on Node ${process.versions.node}`);
});

// MOBI-37 review: a notes file must never be able to break or silently drop out of a release.
test('release notes: a CRLF file reads like an LF one, a NUL is dropped, odd text survives, and a huge section is cut to fit one git argument', async () => {
  assert.equal(releaseNotes('# Notes\r\n\r\n## v1.2.46\r\n\r\nfirst\r\n\r\n### Sub\r\n- item\r\n\r\n## v1.2.4\r\nolder\r\n', 'v1.2.46'), 'first\n\n### Sub\n- item', 'a CRLF heading is still the heading');
  assert.equal(releaseNotes('## v1.2.46\na\0b\n', 'v1.2.46'), 'ab', 'a NUL cannot go in a process argument');
  const odd = '`$(rm -rf x)` "quoted" \'single\' \\ back \u00e9\u4e2d\ud83d\ude80 -m --cleanup=strip';
  assert.equal(releaseNotes(`## v1.2.46\n${odd}\n`, 'v1.2.46'), odd);
  const huge = releaseNotes(`## v1.2.46\n${'\u4e2d'.repeat(200_000)}\n\n## v1.2.47\nnext\n`, 'v1.2.46');
  assert.ok(Buffer.byteLength(huge) < notesMaxBytes + 200, 'cut near the cap, notes line included');
  assert.match(huge, /\(the notes were cut here: the whole v1\.2\.46 section is in docs\/hub-releases\.md\)$/);
  assert.doesNotMatch(huge, /\uFFFD/, 'no half character at the cut');
  const root = await mkdtemp(join(tmpdir(), 'hub-notes-big-'));
  try {
    const run = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
    run('init', '-q', '-b', 'main');
    await writeFile(join(root, 'f'), 'x');
    run('add', 'f');
    run('commit', '-q', '-m', 'one');
    const status = Array.from({ length: 6 }, (_, index) => `delorenj/app-${index}: green 4534191${index} https://github.com/delorenj/app-${index}/actions/runs/4534191${index}`).join('\n');
    run(...tagArgs('v1.2.46', null, tagMessage('v1.2.46', `Release dry runs (strict, --dry-handoff true, at v1), all green:\n${status}`, huge)));
    assert.match(run('tag', '-l', '--format=%(contents)', 'v1.2.46'), /all green:\ndelorenj\/app-0: green/, 'a git tag with the largest notes the release allows still goes through');
    run(...tagArgs('v1.2.47', null, tagMessage('v1.2.47', 'pending', releaseNotes(`## v1.2.47\n${odd}\n`, 'v1.2.47'))));
    assert.ok(run('tag', '-l', '--format=%(contents)', 'v1.2.47').includes(odd), 'odd characters reach the annotation unchanged');
  } finally { await rm(root, { recursive: true, force: true }); }
});

// Story 5.10 (NFR-2, AD-47): every release states its rollback, computed from where the major tag pointed before it.
test('rollback: pinTag picks the highest release tag numerically and ignores other names; rollbackLine names the tag, the commit, or none', () => {
  assert.equal(pinTag(['v1.2.9', 'v1.2.10', 'v1', 'foo']), 'v1.2.10', 'numeric, not lexical; v1 and foo are not release tags');
  assert.equal(pinTag(['v1.2.51']), 'v1.2.51');
  assert.equal(pinTag(['v1.10.0', 'v1.9.99', 'v2.0.0-rc1', 'v1.2.3.4']), 'v1.10.0');
  assert.equal(pinTag(['v1', 'foo', 'v1.2']), null);
  assert.equal(pinTag([]), null);
  assert.equal(pinTag(undefined), null);
  const golden = "Roll back: move v1 back to v1.2.51 (git tag -f v1 'v1.2.51^{commit}' && git push -f origin refs/tags/v1), then run mise run hosts:install on big-chungus from a clean checkout at v1.2.51 (it installs the Mac through hub-mac).";
  assert.equal(rollbackLine({ major: 'v1', previous: { object: 'a'.repeat(40), commit: 'b'.repeat(40) }, previousTag: 'v1.2.51' }), golden);
  const commit = 'deadbeef0123456789abcdef0123456789abcdef';
  assert.equal(rollbackLine({ major: 'v1', previous: { object: commit, commit }, previousTag: null }), `Roll back: move v1 back to ${commit} (git tag -f v1 '${commit}^{commit}' && git push -f origin refs/tags/v1), then run mise run hosts:install on big-chungus from a clean checkout at ${commit} (it installs the Mac through hub-mac).`);
  assert.equal(rollbackLine({ major: 'v1', previous: null }), 'Roll back: none: v1 is new with this release.');
  assert.equal(rollbackLine({ major: 'v2', previous: null, previousTag: 'v2.0.1' }), 'Roll back: none: v2 is new with this release.', 'a new major has nothing to go back to, whatever tags exist');
});

// Story 6.12 (NFR-2): a release that adds a service says to stop it before the rollback target's hosts:install.
test('rollback: unitsIn lists the .service basenames of an ls-tree listing, sorted, and a failed lookup is null', () => {
  assert.deepEqual(unitsIn('tools/hosts/units/install.sh\ntools/hosts/units/b.service\ntools/hosts/units/a.service\n'), ['a.service', 'b.service']);
  assert.deepEqual(unitsIn('install.sh\nb.service\na.service'), ['a.service', 'b.service'], 'bare names too');
  assert.deepEqual(unitsIn('tools/hosts/units/install.sh'), []);
  assert.deepEqual(unitsIn(''), [], 'a successful lookup of nothing is an empty list');
  assert.deepEqual(unitsIn({ ok: true, out: 'tools/hosts/units/a.service' }), ['a.service']);
  for (const failed of [null, undefined, { ok: false, out: '' }]) assert.equal(unitsIn(failed), null);
});

test('rollback: stopUnits puts the systemctl stop before the hosts:install of the target, and none is byte-identical to before', () => {
  const previous = { object: 'a'.repeat(40), commit: 'b'.repeat(40) };
  const before = rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52' });
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52', stopUnits: [] }), before);
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52', stopUnits: undefined }), before);
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52', stopUnits: ['mobile-deploy-hub-api.service'] }),
    "Roll back: move v1 back to v1.2.52 (git tag -f v1 'v1.2.52^{commit}' && git push -f origin refs/tags/v1), then stop what this release added and v1.2.52 does not install (systemctl --user disable --now mobile-deploy-hub-api.service on big-chungus), then run mise run hosts:install on big-chungus from a clean checkout at v1.2.52 (it installs the Mac through hub-mac).");
  assert.ok(rollbackLine({ major: 'v1', previous, stopUnits: ['a.service', 'b.service'] }).includes('(systemctl --user disable --now a.service b.service on big-chungus), then run mise run hosts:install'));
  assert.equal(rollbackLine({ major: 'v1', previous: null, stopUnits: ['a.service'] }), 'Roll back: none: v1 is new with this release.');
});

test('rollback: stopUnitsOf is the units at HEAD minus the units at the rollback target; a failed target lookup lists every unit at HEAD', () => {
  const lookups = answers => (args, options) => { assert.deepEqual([args[0], args[1], args[3], options], ['ls-tree', '--name-only', 'tools/hosts/units/', { allowFail: true }]); return answers[args[2]] ?? { ok: false, out: '' }; };
  const listing = (...names) => ({ ok: true, out: ['install.sh', ...names].map(name => `tools/hosts/units/${name}`).join('\n') });
  const head = listing('mobile-deploy-hub-api.service', 'old.service');
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ HEAD: head, prev: listing('old.service') })), ['mobile-deploy-hub-api.service']);
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ HEAD: head, prev: listing('old.service', 'mobile-deploy-hub-api.service') })), [], 'nothing added');
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ HEAD: head, prev: { ok: true, out: '' } })), ['mobile-deploy-hub-api.service', 'old.service'], 'the target has no units directory');
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ HEAD: head })), ['mobile-deploy-hub-api.service', 'old.service'], 'a failed lookup stops everything: stopping first is always safe');
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ prev: listing('old.service') })), [], 'nothing to name when HEAD cannot be read');
});

test('rollback: git ls-tree of the real repo names the Hub API unit at HEAD and none at v1.2.52', t => {
  const lookup = commit => ({ ok: true, out: execFileSync('git', ['ls-tree', '--name-only', commit, 'tools/hosts/units/'], { cwd: repoRoot, encoding: 'utf8' }) });
  assert.ok(unitsIn(lookup('HEAD')).includes('mobile-deploy-hub-api.service'));
  try { execFileSync('git', ['rev-parse', '--verify', '-q', 'v1.2.52^{commit}'], { cwd: repoRoot, stdio: 'ignore' }); } catch { t.skip('v1.2.52 is not fetched here'); return; }
  assert.deepEqual(unitsIn(lookup('v1.2.52')), []);
  assert.ok(stopUnitsOf('HEAD', 'v1.2.52').includes('mobile-deploy-hub-api.service'));
});

// Story 9.7: a release that adds a LaunchAgent says to boot it out of the Mac before the rollback target's hosts:install.
test('rollback: unitsIn takes the suffix of what it lists (.plist for the Mac\'s LaunchAgents) and defaults to .service', () => {
  const listing = 'tools/hosts/units/install.sh\ntools/hosts/units/b.service\ntools/hosts/units/sh.delo.mobile-deploy-hub.host-agent.plist\ntools/hosts/units/a.plist';
  assert.deepEqual(unitsIn(listing, '.plist'), ['a.plist', 'sh.delo.mobile-deploy-hub.host-agent.plist']);
  assert.deepEqual(unitsIn(listing), ['b.service']);
  assert.deepEqual(unitsIn({ ok: true, out: listing }, '.plist').length, 2);
  for (const failed of [null, undefined, { ok: false, out: '' }]) assert.equal(unitsIn(failed, '.plist'), null);
});

test('rollback: stopAgents is one quoted ssh hub-mac command: launchctl bootout and the plist to remove, and none is byte-identical to before', () => {
  const previous = { object: 'a'.repeat(40), commit: 'b'.repeat(40) };
  const before = rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52' });
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52', stopAgents: [] }), before);
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52', stopAgents: undefined }), before);
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52', stopUnits: ['mobile-deploy-hub-api.service'] }), rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52', stopUnits: ['mobile-deploy-hub-api.service'], stopAgents: [] }));
  const label = 'sh.delo.mobile-deploy-hub.host-agent';
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52', stopAgents: [`${label}.plist`] }),
    `Roll back: move v1 back to v1.2.52 (git tag -f v1 'v1.2.52^{commit}' && git push -f origin refs/tags/v1), then stop what this release added and v1.2.52 does not install (on the Mac, run ssh hub-mac 'launchctl bootout gui/$(id -u)/${label}; rm -f ~/Library/LaunchAgents/${label}.plist'), then run mise run hosts:install on big-chungus from a clean checkout at v1.2.52 (it installs the Mac through hub-mac).`);
  const both = rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52', stopUnits: ['mobile-deploy-hub-api.service'], stopAgents: [`${label}.plist`] });
  assert.ok(both.includes(`(systemctl --user disable --now mobile-deploy-hub-api.service on big-chungus; on the Mac, run ssh hub-mac 'launchctl bootout gui/$(id -u)/${label}; rm -f ~/Library/LaunchAgents/${label}.plist'), then run mise run hosts:install`), both);
  assert.equal(rollbackLine({ major: 'v1', previous: null, stopAgents: [`${label}.plist`] }), 'Roll back: none: v1 is new with this release.');
});

test('rollback: stopUnitsOf with the .plist suffix is the LaunchAgents at HEAD that the rollback target lacks', () => {
  const lookups = answers => (args, options) => { assert.deepEqual([args[0], args[1], args[3], options], ['ls-tree', '--name-only', 'tools/hosts/units/', { allowFail: true }]); return answers[args[2]] ?? { ok: false, out: '' }; };
  const listing = (...names) => ({ ok: true, out: ['install.sh', 'x.service', ...names].map(name => `tools/hosts/units/${name}`).join('\n') });
  const head = listing('sh.delo.mobile-deploy-hub.host-agent.plist');
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ HEAD: head, prev: listing() }), '.plist'), ['sh.delo.mobile-deploy-hub.host-agent.plist']);
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ HEAD: head, prev: head }), '.plist'), []);
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ HEAD: head }), '.plist'), ['sh.delo.mobile-deploy-hub.host-agent.plist'], 'a failed target lookup lists every agent at HEAD');
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ prev: head }), '.plist'), []);
  assert.deepEqual(stopUnitsOf('HEAD', 'prev', lookups({ HEAD: head, prev: listing() })), [], 'the default suffix still lists services only, and x.service is in both');
});

test('rollback: rollbackFor reads .service and .plist at HEAD against the target and names both stops, several agents in one quoted command', () => {
  const previous = { object: 'a'.repeat(40), commit: 'prev' };
  const files = (...names) => ({ ok: true, out: ['install.sh', ...names].map(name => `tools/hosts/units/${name}`).join('\n') });
  const run = answers => args => answers[args[2]] ?? { ok: false, out: '' };
  const label = 'sh.delo.mobile-deploy-hub.host-agent';
  const line = rollbackFor({ major: 'v1', previous, previousTag: 'v1.2.52', run: run({ HEAD: files('mobile-deploy-hub-api.service', `${label}.plist`, 'sh.delo.mobile-deploy-hub.next.plist', 'old.service'), prev: files('old.service') }) });
  assert.ok(line.includes("(systemctl --user disable --now mobile-deploy-hub-api.service on big-chungus; on the Mac, run ssh hub-mac 'launchctl bootout gui/$(id -u)/sh.delo.mobile-deploy-hub.host-agent; rm -f ~/Library/LaunchAgents/sh.delo.mobile-deploy-hub.host-agent.plist; launchctl bootout gui/$(id -u)/sh.delo.mobile-deploy-hub.next; rm -f ~/Library/LaunchAgents/sh.delo.mobile-deploy-hub.next.plist'), then run mise run hosts:install"), line);
  const none = rollbackFor({ major: 'v1', previous, previousTag: 'v1.2.52', run: run({ HEAD: files('old.service'), prev: files('old.service') }) });
  assert.equal(none, rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.52' }));
  assert.equal(rollbackFor({ major: 'v1', previous: null, run: () => assert.fail('no lookup for a new major') }), 'Roll back: none: v1 is new with this release.');
});

// Story 13.3: a release that adds a project candybar says to pause it, first, before the rollback target's hosts:install.
test('rollback: pauseCandybars puts `candybar pause <name>` first in the stops, and none is byte-identical to before', () => {
  const previous = { object: 'a'.repeat(40), commit: 'b'.repeat(40) };
  const before = rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.65' });
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.65', pauseCandybars: [] }), before);
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.65', pauseCandybars: undefined }), before);
  assert.equal(rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.65', pauseCandybars: ['mobile-deploy-hub-health'] }),
    "Roll back: move v1 back to v1.2.65 (git tag -f v1 'v1.2.65^{commit}' && git push -f origin refs/tags/v1), then stop what this release added and v1.2.65 does not install (candybar pause mobile-deploy-hub-health on big-chungus), then run mise run hosts:install on big-chungus from a clean checkout at v1.2.65 (it installs the Mac through hub-mac).");
  const label = 'sh.delo.mobile-deploy-hub.host-agent';
  const all = rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.65', pauseCandybars: ['a', 'b'], stopUnits: ['x.service'], stopAgents: [`${label}.plist`] });
  assert.ok(all.includes('(candybar pause a on big-chungus; candybar pause b on big-chungus; systemctl --user disable --now x.service on big-chungus; on the Mac, run ssh hub-mac'), all);
  assert.equal(rollbackLine({ major: 'v1', previous: null, pauseCandybars: ['a'] }), 'Roll back: none: v1 is new with this release.');
});

test('rollback: pauseCandybarsOf is the candybars at HEAD minus those at the target; a failed lookup of either names nothing', () => {
  const lookups = answers => (args, options) => { assert.deepEqual([args[0], args[1], args[3], options], ['ls-tree', '--name-only', '.candybars/', { allowFail: true }]); return answers[args[2]] ?? { ok: false, out: '' }; };
  const listing = (...names) => ({ ok: true, out: names.map(name => `.candybars/${name}`).join('\n') });
  const head = listing('a.candybar.toml', 'a', 'b.candybar.toml', 'b', 'README.md');
  assert.deepEqual(pauseCandybarsOf('HEAD', 'prev', lookups({ HEAD: head, prev: listing('b.candybar.toml', 'b') })), ['a']);
  assert.deepEqual(pauseCandybarsOf('HEAD', 'prev', lookups({ HEAD: head, prev: head })), [], 'nothing added');
  assert.deepEqual(pauseCandybarsOf('HEAD', 'prev', lookups({ HEAD: head, prev: { ok: true, out: '' } })), ['a', 'b'], 'the target has no candybars: every job at HEAD is added');
  assert.deepEqual(pauseCandybarsOf('HEAD', 'prev', lookups({ HEAD: head })), [], 'a failed target lookup names nothing: pausing a job the target also runs would stop it');
  assert.deepEqual(pauseCandybarsOf('HEAD', 'prev', lookups({ prev: head })), [], 'nothing to name when HEAD cannot be read');
  assert.deepEqual(pauseCandybarsOf('HEAD', 'prev', lookups({ HEAD: listing('z.candybar.toml', 'a.candybar.toml'), prev: listing() })), ['a', 'z'], 'sorted');
  assert.deepEqual(pauseCandybarsOf('HEAD', 'prev', lookups({ HEAD: { ok: true, out: '.candybars/x.candybar.toml.bak\n.candybars/x.toml' }, prev: listing() })), [], 'only .candybar.toml names count');
});

test('rollback: rollbackFor names the candybar HEAD adds, first in the stops', () => {
  const previous = { object: 'a'.repeat(40), commit: 'prev' };
  const files = (...names) => ({ ok: true, out: names.join('\n') });
  const run = answers => args => answers[`${args[2]} ${args[3]}`] ?? { ok: false, out: '' };
  const answers = {
    'HEAD .candybars/': files('.candybars/a.candybar.toml', '.candybars/b.candybar.toml'), 'prev .candybars/': files('.candybars/b.candybar.toml'),
    'HEAD tools/hosts/units/': files('tools/hosts/units/x.service'), 'prev tools/hosts/units/': files(),
  };
  const line = rollbackFor({ major: 'v1', previous, previousTag: 'v1.2.65', run: run(answers) });
  assert.ok(line.includes('(candybar pause a on big-chungus; systemctl --user disable --now x.service on big-chungus), then run mise run hosts:install'), line);
  assert.ok(line.indexOf('candybar pause a on big-chungus') < line.indexOf('then run mise run hosts:install'));
  const none = rollbackFor({ major: 'v1', previous, previousTag: 'v1.2.65', run: run({ ...answers, 'prev .candybars/': answers['HEAD .candybars/'], 'prev tools/hosts/units/': answers['HEAD tools/hosts/units/'] }) });
  assert.equal(none, rollbackLine({ major: 'v1', previous, previousTag: 'v1.2.65' }));
  const lost = rollbackFor({ major: 'v1', previous, previousTag: 'v1.2.65', run: run({ ...answers, 'prev .candybars/': undefined }) });
  assert.ok(!lost.includes('candybar pause'), 'a failed lookup of the target names no pause');
});

test('rollback: HEAD against v1.2.65 names the health candybar before hosts:install', t => {
  try { execFileSync('git', ['rev-parse', '--verify', '-q', 'v1.2.65^{commit}'], { cwd: repoRoot, stdio: 'ignore' }); } catch { t.skip('v1.2.65 is not fetched here'); return; }
  const previous = { object: 'a'.repeat(40), commit: execFileSync('git', ['rev-parse', 'v1.2.65^{commit}'], { cwd: repoRoot, encoding: 'utf8' }).trim() };
  const run = args => { const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' }); return { ok: result.status === 0, out: (result.stdout ?? '').trim() }; };
  assert.deepEqual(pauseCandybarsOf('HEAD', previous.commit, run).includes('mobile-deploy-hub-health'), true);
  const line = rollbackFor({ major: 'v1', previous, previousTag: 'v1.2.65', run });
  assert.ok(line.includes('candybar pause mobile-deploy-hub-health on big-chungus'), line);
  assert.ok(line.indexOf('candybar pause mobile-deploy-hub-health on big-chungus') < line.indexOf('then run mise run hosts:install'));
});

test('rollback: the real units directory holds exactly the Host Agent LaunchAgent as a .plist (and the Hub API and enroll consumer units as .services)', () => {
  const names = readdirSync(join(repoRoot, 'tools/hosts/units')).join('\n');
  assert.deepEqual(unitsIn(names, '.plist'), ['sh.delo.mobile-deploy-hub.host-agent.plist']);
  assert.deepEqual(unitsIn(names), ['mobile-deploy-hub-api.service', 'mobile-deploy-hub-enroll.service']);
});

test('remoteTag: a failed ls-remote throws (never "the tag is new"); a successful lookup of nothing is null', () => {
  const answer = (ok, out) => () => ({ ok, out });
  assert.throws(() => remoteTag('v1', answer(false, '')), /ls-remote for v1 failed/);
  assert.equal(remoteTag('v1', answer(true, '')), null);
  assert.deepEqual(remoteTag('v1', answer(true, 'aaa\trefs/tags/v1\nbbb\trefs/tags/v1^{}')), { object: 'aaa', commit: 'bbb' });
});

test('rollback: the annotation puts the line between the notes and the status, and without it is byte-identical to before', () => {
  const line = 'Roll back: move v1 back to v1.2.51 (...).';
  assert.equal(tagMessage('v1.2.52', 'Release dry runs pending.', 'a\nb', line), 'mobile-deploy-hub v1.2.52\n\na\nb\n\nRoll back: move v1 back to v1.2.51 (...).\n\nRelease dry runs pending.');
  assert.equal(tagMessage('v1.2.52', 'pending', null, line), 'mobile-deploy-hub v1.2.52\n\nRoll back: move v1 back to v1.2.51 (...).\n\npending');
  assert.equal(tagMessage('v1.2.52', 'pending', 'n', null), tagMessage('v1.2.52', 'pending', 'n'));
  assert.equal(tagMessage('v1.2.52', 'pending', 'n', undefined), 'mobile-deploy-hub v1.2.52\n\nn\n\npending');
  assert.equal(tagMessage('v1.2.52', 'pending', null, ''), 'mobile-deploy-hub v1.2.52\n\npending');
});

test('rollback: git keeps the line through every re-annotation (pending, unknown, red, green), computed from the tags on the commit v1 pointed at', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hub-rollback-'));
  try {
    const run = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
    run('init', '-q', '-b', 'main');
    await writeFile(join(root, 'f'), 'x');
    run('add', 'f');
    run('commit', '-q', '-m', 'one');
    const old = run('rev-parse', 'HEAD').trim();
    // v1.2.49 was tagged and rolled back; v1 stood on v1.2.48 (and v1.2.9 is older by number, newer by letters)
    for (const name of ['v1.2.9', 'v1.2.48', 'foo']) run('tag', '-a', '-m', name, name);
    run('tag', '-f', 'v1', old);
    await writeFile(join(root, 'f'), 'y');
    run('commit', '-q', '-am', 'two');
    run('tag', '-a', '-m', 'rolled back', 'v1.2.49');
    const previous = { object: run('rev-parse', 'v1').trim(), commit: run('rev-parse', 'v1^{commit}').trim() };
    assert.equal(previous.commit, old);
    const previousTag = pinTag(run('tag', '--list', 'v*', '--points-at', previous.commit).split('\n').filter(Boolean));
    assert.equal(previousTag, 'v1.2.48', 'from where v1 pointed, not the previous number (v1.2.49)');
    const rollback = rollbackLine({ major: 'v1', previous, previousTag });
    const notes = releaseNotes('## v1.2.52\n\nintro\n\n### Read this\n- item\n', 'v1.2.52');
    const annotation = () => run('tag', '-l', '--format=%(contents)', 'v1.2.52').trimEnd();
    run(...tagArgs('v1.2.52', null, tagMessage('v1.2.52', 'Release dry runs pending.', notes, rollback)));
    assert.equal(annotation(), `mobile-deploy-hub v1.2.52\n\nintro\n\n### Read this\n- item\n\n${rollback}\n\nRelease dry runs pending.`);
    const commit = run('rev-parse', 'HEAD').trim();
    for (const status of ['Release dry runs: UNKNOWN at a/b\nx', 'Release dry runs: RED at a/b; v1 not moved.\nx', 'Release dry runs (strict), all green:\nx']) {
      run(...tagArgs('v1.2.52', commit, tagMessage('v1.2.52', status, notes, rollback), { force: true }));
      assert.equal(annotation(), `mobile-deploy-hub v1.2.52\n\nintro\n\n### Read this\n- item\n\n${rollback}\n\n${status}`);
    }
    assert.match(annotation(), /Roll back: move v1 back to v1\.2\.48 \(git tag -f v1 'v1\.2\.48\^\{commit\}'/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the v1.2.46 release notes say what a reader of the tag must know', () => {
  const notes = releaseNotes(readFileSync(notesPath, 'utf8'), 'v1.2.46');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.46 section');
  assert.match(notes, /fairness holds only among runs on this pin and later/i);
  assert.match(notes, /older pins age out within 30 days/i);
  for (const word of [/Event Log/, /Queue/, /Reservations?/, /Deadlines?/, /Lease cap/, /concurrency group/i, /HUB_LOCK_TIMEOUT/, /wording/i, /hosts:install/]) assert.match(notes, word);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.equal(releaseNotes(readFileSync(notesPath, 'utf8'), 'v9.9.9'), null);
});

test('the v1.2.52 release notes (Epic 5) say what a reader of the tag must know: no service, the rollback, and every operator-visible change', () => {
  const notes = releaseNotes(readFileSync(notesPath, 'utf8'), 'v1.2.52');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.52 section');
  assert.match(notes, /Nothing in this release is a service/);
  assert.match(notes, /Rolling back is `hosts:install` of `v1\.2\.51`/);
  assert.match(notes, /v1\.2\.51/);
  for (const word of [/reachability/, /deploy_target/, /--match/, /`phone`/, /discover/, /host-key/, /HUB_HOST_UNKNOWN/, /HUB_NO_MATCH/, /HUB_POOL_CROSS_HOST/, /registry\.reachability_max_age_s/, /Test changes you will see/, /hub-device\.test\.mjs/, /lease\.test\.mjs/, /emulator\.test\.mjs/, /Roll back:/]) assert.match(notes, word);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
});

test('the v1.2.53 release notes (Epic 6) say what a reader of the tag must know: the service, AD-25, the stop on rollback, the Mac, and hosts:smoke', () => {
  const notes = releaseNotes(readFileSync(notesPath, 'utf8'), 'v1.2.53');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.53 section');
  assert.match(notes, /The deploy path ignores the Registry and the API \(AD-25\)/);
  assert.match(notes, /A stopped API only disables Registry writes/);
  assert.match(notes, /holds keep working/);
  assert.match(notes, /deploy targets change only by hub release/);
  assert.match(notes, /installs a service on big-chungus/);
  assert.match(notes, /Mac gets no service: only the `hub-device` and `host-key` changes/);
  assert.match(notes, /systemctl --user disable --now mobile-deploy-hub-api\.service/);
  assert.match(notes, /Rolling back is `hosts:install` of `v1\.2\.52`/);
  assert.match(notes, /mise run hosts:smoke/);
  for (const word of [/HUB_SMOKE_OK/, /HUB_API_DOWN/, /registry\.json/, /Test changes you will see/, /reservation\.test\.mjs/, /emulator\.test\.mjs/, /hub-device\.test\.mjs/, /hostkey\.test\.mjs/, /test-fixtures\.mjs/, /Roll back:/, /HUB_DEVICE_REGISTERED/, /HUB_RESOURCE_RETIRED/]) assert.match(notes, word);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(readFileSync(notesPath, 'utf8').indexOf('## v1.2.53') < readFileSync(notesPath, 'utf8').indexOf('## v1.2.52'), 'newest first');
});

test('the v1.2.66 release notes (Epic 13) say what a reader of the tag must know: no port and no metrics file in the hub, nothing alerts on the Mac, the rules arrive with Epic 17, the paused job, the probe smoke, the rollback, the test changes', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.66');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.66 section');
  const changes = notes.slice(notes.indexOf('### Test changes you will see'));
  for (const word of [
    /Epic 13/, /on top of v1\.2\.65/, /Story 13\.1/, /Story 13\.2/, /MOBI-7/, /farm snapshot/, /local CLI, not a route/, /`onReadError`/, /every return shape is unchanged/,
    /opens no port and writes no metrics file/, /the probe is the only writer/, /Nothing alerts on the Mac \(NFR-8\)/, /Prometheus rules[^.]*Epic 17/, /`33GOD\/monitoring`/,
    /`mobile_deploy_hub_service_up\{service="hub-api"\}`/, /`mobile_deploy_hub_probe_timestamp_seconds`/, /`mobile_deploy_hub_peer_view_age_seconds\{host\}`/, /`mobile_deploy_hub_peer_unreachable\{host\}`/, /`mobile_deploy_hub_signals\{host,kind\}`/,
    /bounded to the host keys/, /`starving`, `pending`, `away`, `retire`/, /created paused/, /`candybar resume mobile-deploy-hub-health`/, /read it back through the Candybar API/, /`candybar run mobile-deploy-hub-health --wait`/,
    /`probeCheck`/, /`--no-probe`/, /HUB_SMOKE probe:/, /`HUB_SMOKE_OK` line is unchanged/, /world-readable/, /`up 1`/,
    /`contract` stays 1/, /No route, response key or error code is added/, /no unit or plist is added/, /The Mac needs nothing/, /`tools\/probe\/`/, /`V1C` table/,
    /Pause the job first: `candybar pause mobile-deploy-hub-health`/, /`candybar pause <name> on big-chungus`/, /`Roll back:`/, /rolling back is `hosts:install` of `v1\.2\.65`/, /--allow-downgrade/, /clean checkout at `v1\.2\.65`/,
  ]) assert.match(notes, word);
  for (const suite of [
    'tools/device/emulator.test.mjs', 'tools/ci/v11.test.mjs', 'tools/hosts/smoke.test.mjs', 'tools/deploy-path.test.mjs',
    'tools/candybars.test.mjs', 'tools/device/farm-lifecycle.test.mjs', 'tools/device/farm-read-health.test.mjs', 'tools/device/farm-snapshot.test.mjs', 'tools/probe/health-probe.test.mjs',
  ]) assert.ok(changes.includes(`\`${suite}\``), `the test-changes list names ${suite}`);
  assert.doesNotMatch(notes, /`contract` (is|becomes|moves to) 2/);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(Buffer.byteLength(notes) < notesMaxBytes, 'the section fits a tag annotation whole');
  assert.ok(text.indexOf('## v1.2.66') !== -1 && text.indexOf('## v1.2.66') < text.indexOf('## v1.2.65'), 'newest first');
});

test('the v1.2.65 release notes (Epic 12) say what a reader of the tag must know: the method, the low-data rule, that pinned readers ignore the route, the V1C table, MOBI-9, the rollback, the capacity smoke, the test changes', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.65');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.65 section');
  const changes = notes.slice(notes.indexOf('### Test changes you will see'));
  for (const word of [
    /Epic 12/, /on top of v1\.2\.64/, /`GET \/capacity`/, /`hub-device capacity`/, /Story 12\.1/, /Story 12\.2/, /Story 12\.3/, /Story 12\.4/, /Story 12\.5/, /Story 12\.6/,
    /bounded trace replay/, /c \+ 1/, /measured figures[^.]*always come from logged outcomes/, /always a `\{lo, hi\}` range/, /Erlang C times Allen-Cunneen/, /only where its math is valid/,
    /low-data rule/, /replayed range and no point number/, /`model: null`/, /`queue\.eta_low_data_min_holds`/,
    /additive to contract 1, Hub API only, and pinned readers ignore it/, /`contract` stays 1/, /no error code is added/,
    /no deploy command imports a v1c module/i, /tools\/deploy-path\.test\.mjs/, /`V1C` table/, /MOBI-9/, /release-notes\.json/, /No unit or plist is added/,
    /Rolling back is `hosts:install` of `v1\.2\.64`/, /--allow-downgrade/, /clean checkout at `v1\.2\.64`/, /`provenance` key/, /rolling forward, not back/,
    /`capacityCheck`/, /`--no-capacity`/, /HUB_SMOKE capacity:/, /`hub-device capacity --pool phone --days/, /`HUB_SMOKE_OK` line is unchanged/, /`\?days=14` is a `bad-query`/, /Test changes you will see/,
  ]) assert.match(notes, word);
  for (const suite of [
    'tools/ci/editions.test.mjs', 'tools/ci/play-evidence.test.mjs', 'tools/ci/release-notes.test.mjs', 'tools/ci/v11.test.mjs', 'tools/ci/v3.test.mjs', 'tools/host-agent/server.test.mjs',
    'tools/hub-api/contract.test.mjs', 'tools/hub-api/leak.test.mjs', 'tools/thresholds.test.mjs', 'tools/hosts/smoke.test.mjs', 'tools/deploy-path.test.mjs',
    'tools/ci/release-notes-integrity.test.mjs', 'tools/ci/release-notes-review-regressions.test.mjs', 'tools/device/capacity-cli.test.mjs', 'tools/hub-api/capacity-answer.test.mjs',
    'tools/hub-api/capacity-fold-reader.test.mjs', 'tools/hub-api/capacity-fold-timing.test.mjs', 'tools/hub-api/capacity-fold.test.mjs', 'tools/registry/capacity.test.mjs',
  ]) assert.ok(changes.includes(`\`${suite}\``), `the test-changes list names ${suite}`);
  assert.doesNotMatch(notes, /`contract` (is|becomes|moves to) 2/);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(Buffer.byteLength(notes) < notesMaxBytes, 'the section fits a tag annotation whole');
  assert.ok(text.indexOf('## v1.2.65') !== -1 && text.indexOf('## v1.2.65') < text.indexOf('## v1.2.64'), 'newest first');
});

test('the v1.2.69 release notes say v1.2.68 was red in a Green-in-Between hook, never on v1, and that its section ships whole', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.69');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.69 section');
  for (const word of [/no hub change/, /never on `v1`/, /Green-in-Between/, /`ios\.device`/, /Everything in the v1\.2\.68 section below ships in this pin/, /candybar pause mobile-deploy-hub-health/, /`v1\.2\.65`/, /--allow-downgrade/]) assert.match(notes, word);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(text.indexOf('## v1.2.69') < text.indexOf('## v1.2.68'), 'newest first');
});

test('the v1.2.68 release notes say v1.2.67 was red on a transient Navi lane, never on v1, and that its section ships whole', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.68');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.68 section');
  for (const word of [/no hub change/, /never on `v1`/, /Navi/, /transient/, /Everything in the v1\.2\.67 section below ships in this pin/, /candybar pause mobile-deploy-hub-health/, /`v1\.2\.65`/, /--allow-downgrade/]) assert.match(notes, word);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(text.indexOf('## v1.2.68') < text.indexOf('## v1.2.67'), 'newest first');
});

test('the v1.2.67 release notes say v1.2.66 was red on a full build store, never on v1, and that its section ships whole', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.67');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.67 section');
  for (const word of [/v1\.2\.66 \(Epic 13/, /no hub change/, /never on `v1`/, /Navi/, /minimum free drive threshold/, /Everything in the v1\.2\.66 section below ships in this pin/, /candybar pause mobile-deploy-hub-health/, /`v1\.2\.65`/, /--allow-downgrade/]) assert.match(notes, word);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(text.indexOf('## v1.2.67') < text.indexOf('## v1.2.66'), 'newest first');
});

test('the v1.2.64 release notes say v1.2.63 was red in an app hook, never on v1, and that its section ships whole', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.64');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.64 section');
  for (const word of [/v1\.2\.63 \(Epic 11/, /no hub change/, /never on `v1`/, /Gruvato/, /`notices-check`/, /Everything in the v1\.2\.63 section below ships in this pin/, /`v1\.2\.62`/, /--allow-downgrade/]) assert.match(notes, word);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(text.indexOf('## v1.2.64') < text.indexOf('## v1.2.63'), 'newest first');
});

test('the v1.2.63 release notes (Epic 11) say what a reader of the tag must know: every new field is additive, the pending-close rule, the deploy path, the rollback, the signals smoke, the test changes', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.63');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.63 section');
  const changes = notes.slice(notes.indexOf('### Test changes you will see'));
  for (const word of [
    /Epic 11/, /on top of v1\.2\.62/, /`signals`/, /`capacity`/, /`claimant_kind`/, /`holds`/, /`holds_more`/, /`delivered`/, /`noteDelivered`/, /`since`/, /`tools\/registry\/signals\.mjs`/,
    /`\/status` carries `signals` in every frame/, /Signals section/, /by name/, /`HUB_DEVICE_AWAY`/,
    /Every new field is additive to contract 1 and ignored by pinned readers/, /`contract` stays 1/, /adds no hub error code/,
    /closes only at a `delivered`/, /same-repo `refused`/, /same-repo deploy `acquire`/, /never closes on time/, /`hub-job` acquire/,
    /deploy path's only touches go through `lock\.mjs`/, /no deploy command imports a v1c module/, /tools\/deploy-path\.test\.mjs/, /No unit or plist is added/,
    /Rolling back is `hosts:install` of `v1\.2\.62`/, /--allow-downgrade/, /clean checkout at `v1\.2\.62`/, /`delivered` events stay in the log/,
    /`signalsCheck`/, /`--no-signals`/, /`signals\.starving`/, /`starving_at`/, /`signals\.starvation_wait_min`/, /HUB_SMOKE signals:/, /`HUB_SMOKE_OK` line is unchanged/, /Test changes you will see/,
  ]) assert.match(notes, word);
  for (const suite of [
    'tools/catchup/catchup.test.mjs', 'tools/ci/access.test.mjs', 'tools/ci/editions.test.mjs', 'tools/ci/event-vocabulary.test.mjs', 'tools/ci/hub.test.mjs', 'tools/ci/policy.test.mjs', 'tools/ci/v11.test.mjs',
    'tools/device/claims.test.mjs', 'tools/device/forward.test.mjs', 'tools/device/status-view.test.mjs', 'tools/host-agent/push.test.mjs', 'tools/host-agent/server.test.mjs', 'tools/hosts/hosts.test.mjs', 'tools/hosts/smoke.test.mjs',
    'tools/hub-api/agent-push.test.mjs', 'tools/hub-api/changes.test.mjs', 'tools/hub-api/contract.test.mjs', 'tools/hub-api/forward.test.mjs', 'tools/hub-api/reachability-discovery.test.mjs',
    'tools/hub-api/reservation-force-release.test.mjs', 'tools/hub-api/server.test.mjs', 'tools/hub-api/status.test.mjs', 'tools/registry/reachability.test.mjs',
    'tools/ci/timeout-holds.test.mjs', 'tools/device/status-signals-cli.test.mjs', 'tools/hub-api/pending.test.mjs', 'tools/hub-api/readings-since.test.mjs', 'tools/hub-api/reservation-forward.test.mjs',
    'tools/hub-api/status-signals.test.mjs', 'tools/registry/signals.test.mjs', 'tools/thresholds.test.mjs',
  ]) assert.ok(changes.includes(`\`${suite}\``), `the test-changes list names ${suite}`);
  assert.doesNotMatch(notes, /`contract` (is|becomes|moves to) 2/);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(Buffer.byteLength(notes) < notesMaxBytes, 'the section fits a tag annotation whole');
  assert.ok(text.indexOf('## v1.2.63') !== -1 && text.indexOf('## v1.2.63') < text.indexOf('## v1.2.62'), 'newest first');
});

test('the v1.2.60 release notes (Epic 10) say what a reader of the tag must know: the replica, history, utilisation, the frozen contract, what pinned readers ignore, v1c, the rollback, the history smoke', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.60');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.60 section');
  const changes = notes.slice(notes.indexOf('### Test changes you will see'));
  for (const word of [
    /Epic 10/, /`replicas\/`/, /`HUB_EVENT_DIR\/replicas\/<host>\/<YYYY-MM>\.jsonl`/, /byte-for-byte/, /`POST \/agent\/push`/, /`events`/, /`HUB_REPLICA_GAP`/, /keeps no cursor/, /`POST \/agent\/sync`/,
    /`GET \/history/, /opaque per-host cursor/, /`partial`/, /`synced_through`/, /`unreachable_ranges`/, /`cross_host_order: display-only`/, /Nothing is ever compacted or deleted/,
    /`GET \/utilisation/, /`held`, `idle_while_reserved`, `idle`, `away` or `unknown`/, /never a walk of the whole log per request/,
    /`tools\/hub-api\/contract-freeze\.json` is a floor/, /only additions pass/, /`Calls` cell/, /`GET \/capacity` is reserved for v1c and absent/, /QA leak sweep/, /`env\.ANDROID_SERIAL`/, /`dedicated_qa`/,
    /`contract` stays 1/, /ignores the Registry \(`registry\.json`\)/, /ignores `replicas\/`/, /`registry-\*`, `reachability`, `host-reachability` and `prune`/,
    /Deploy jobs and the catch-ups never depend on either service/, /tools\/deploy-path\.test\.mjs/, /AD-22, AD-25/,
    /v1c adds `GET \/capacity`/, /Holocene page/, /No unit or plist is added/, /moving `v1` back/, /hosts:install -- --allow-downgrade/, /clean checkout at `v1\.2\.59`/, /Leave `replicas\/` in place/,
    /hosts:smoke -- --lanes --history/, /`partial: false`/, /HUB_SMOKE history:/, /`HUB_SMOKE_OK` line is unchanged/, /sleep\/wake proof is by hand/, /Test changes you will see/,
    /Play evidence \(GRUV-184/, /`HUB_PLAY_BUNDLE_VERIFIED`/, /`HUB_PLAY_BUNDLE_MISMATCH`/, /`HUB_PLAY_BUNDLE_RETAINED`/, /`play-bundle` run artifact/, /`HUB_PLAY_READBACK_OK`/, /`HUB_PLAY_READBACK_MISMATCH`/, /`HUB_PLAY_READBACK_RETAINED`/, /`play_readback=<versionCode>`/, /`play-readback` job/, /never committed/, /`HUB_PLAY_BUNDLE_READ`/, /reverts to the old template/, /play-evidence\.test\.mjs/,
  ]) assert.match(notes, word);
  for (const suite of [
    'tools/device/claims.test.mjs', 'tools/device/lease-lane.test.mjs', 'tools/host-agent/push.test.mjs', 'tools/host-agent/server.test.mjs', 'tools/hub-api/agent-push.test.mjs',
    'tools/hub-api/contract.test.mjs', 'tools/hub-api/unreachable.test.mjs', 'tools/hosts/smoke.test.mjs', 'tools/ci/v11.test.mjs',
    'tools/device/lease-view.test.mjs', 'tools/host-agent/replicate.test.mjs', 'tools/hub-api/{history,leak,replica,utilisation}.test.mjs', 'tools/registry/{history,utilisation}.test.mjs',
    'tools/ci/play-evidence.test.mjs', 'tools/ci/hub.test.mjs', 'tools/ci/v3.test.mjs', 'tools/ci/deadline.test.mjs',
  ]) assert.ok(changes.includes(suite), `the test-changes list names ${suite}`);
  assert.doesNotMatch(notes, /`contract` (is|becomes|moves to) 2/);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(Buffer.byteLength(notes) < notesMaxBytes, 'the section fits a tag annotation whole');
  assert.ok(text.indexOf('## v1.2.60') !== -1 && text.indexOf('## v1.2.60') < text.indexOf('## v1.2.59'), 'newest first');
});

test('the v1.2.58 release notes (Epic 9) say what a reader of the tag must know: the Host Agent, the client, forwarding, the lane leases, the push, offline, the LaunchAgent, the rollback, the lanes smoke', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.58');
  const changes = notes?.slice(notes.indexOf('### Test changes you will see')) ?? '';
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.58 section');
  for (const word of [
    /Host Agent/, /`127\.0\.0\.1:8795`/, /`sh\.delo\.mobile-deploy-hub\.host-agent`/, /host-agent\.out\.log/, /`tools\/hub-client\.mjs` is the one cross-host transport/, /`X-Hub-Forwarded`/, /`HUB_WRONG_HOST`/,
    /`lease ipad` and `lease mac` take the `ios-lane`/, /60 min/, /`--no-connect`/, /`POST \/agent\/push`/, /changes and only changes/, /no timer/, /reads `offline`/, /`host-unreachable`/, /`host-reachability`/,
    /services agree/, /`contract` stays 1/, /Deploy jobs and the iPad catch-up are unchanged/, /HUB_MAC_BUSY/, /tools\/deploy-path\.test\.mjs/,
    /Rolling back is `hosts:install` of `v1\.2\.57`/, /launchctl bootout/, /ssh hub-mac/, /Roll back:/, /hosts:smoke -- --lanes/, /HUB_SMOKE_OK/, /opt-in/, /Test changes you will see/,
  ]) assert.match(notes, word);
  for (const suite of ['v11', 'deploy-path', 'claims', 'lease-match', 'hostkey', 'hosts', 'cancel', 'contract', 'extend-release', 'force-release', 'leases', 'hub-client', 'smoke', 'forward-cli', 'forward', 'lease-lane', 'push', 'server', 'agent-push', 'unreachable', 'hub-client-forward']) {
    assert.match(changes, new RegExp(`\\b${suite}\\b`), `the test-changes list names ${suite}`);
  }
  assert.doesNotMatch(notes, /`contract` (is|becomes|moves to) 2/);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(text.indexOf('## v1.2.58') !== -1 && text.indexOf('## v1.2.58') < text.indexOf('## v1.2.57'), 'newest first');
});

test('the v1.2.57 release notes (Epic 8) say what a reader of the tag must know: the status and the stream, the 2 s, keepalive, restart safety, the contract readback, the rollback, the smoke', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.57');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.57 section');
  for (const word of [
    /`GET \/status`/, /`GET \/stream`/, /within 2 s/, /`retry: 3000`/, /`ready`/, /`reset`/, /`: keepalive`/, /`api\.stream_keepalive_s` \(15 s\)/,
    /HUB_API_RESTARTING/, /`retry: requeue`/, /emulators the service started keep running/, /worker thread/, /track-devices-l/,
    /`contract` stays 1/, /hosts:install` now reads `contract` back/, /HUB_API_CONTRACT/, /No service unit is added/,
    /Rolling back is `hosts:install` of `v1\.2\.56`/, /hosts:smoke -- --restart/, /--no-stream/, /Test changes you will see/,
    /eta\.test\.mjs/, /clock\.test\.mjs/, /claims\.test\.mjs/, /hub-device\.test\.mjs/, /status-view\.test\.mjs/, /contract\.test\.mjs/, /hub-client\.test\.mjs/,
    /hosts\.test\.mjs/, /hostkey\.test\.mjs/, /smoke\.test\.mjs/, /snapshot/, /event-loop/, /changes/, /restart\.test\.mjs|restart\}\.test\.mjs/, /HUB_SMOKE_OK/, /Roll back:/,
  ]) assert.match(notes, word);
  assert.doesNotMatch(notes, /`contract` (is|becomes|moves to) 2/);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(text.indexOf('## v1.2.57') !== -1 && text.indexOf('## v1.2.57') < text.indexOf('## v1.2.56'), 'newest first');
});

test('the v1.2.56 release notes (Epic 7) say what a reader of the tag must know: Job Holds, the caps, the rollback, the routes and verbs, the smoke', () => {
  const text = readFileSync(notesPath, 'utf8');
  const notes = releaseNotes(text, 'v1.2.56');
  assert.ok(notes, 'docs/hub-releases.md has a v1.2.56 section');
  assert.match(notes, /A Job Hold .* cannot be force-released/);
  assert.match(notes, /gh run cancel/);
  assert.match(notes, /capped at 60 min in total, and any Lease at 48 h/);
  assert.match(notes, /refused while anyone waits/);
  assert.match(notes, /`contract` stays 1/);
  assert.match(notes, /No service unit is added/);
  assert.match(notes, /Rolling back is `hosts:install` of `v1\.2\.55`/);
  assert.match(notes, /keeps its expiry under `v1\.2\.55`/);
  assert.match(notes, /hosts:smoke -- --holds-on s24/);
  assert.match(notes, /--no-holds/);
  for (const word of [/POST \/leases`/, /\/leases\/\{id\}\/extend/, /\/leases\/\{id\}\/force-release/, /\/requests\/\{id\}\/cancel/, /\/reservations\/\{run_key\}\/force-release/, /force-release --reservation/, /HUB_LEASE_EXTEND_REFUSED/, /exits 76/, /host lock <name> is held by/, /Test changes you will see/, /claims\.test\.mjs/, /hub-device\.test\.mjs/, /lease\.test\.mjs/, /pool-request\.test\.mjs/, /emulator\.test\.mjs/, /emulator-fixtures\.mjs/, /deploy-path\.test\.mjs/, /contract\.test\.mjs/, /HUB_SMOKE_OK/, /Roll back:/]) assert.match(notes, word);
  assert.ok(notes.split('\n').every(line => !line.startsWith('## ')), 'no line of the section may look like a heading of the next release');
  assert.ok(text.indexOf('## v1.2.56') !== -1 && text.indexOf('## v1.2.56') < text.indexOf('## v1.2.55'), 'newest first');
});

// v1.x never removes or retypes a caller input: callers pinned @v1 must keep working when v1 moves (D1). New inputs are
// additive; an app that has not copied the new template simply never passes them (their defaults apply).
test('the v1 caller surface is frozen: every workflow_call input keeps its name, type and default', () => {
  const workflow = readFileSync(join(repoRoot, '.github/workflows/mobile-deploy.yml'), 'utf8');
  const block = workflow.slice(workflow.indexOf('    inputs:\n'), workflow.indexOf('\npermissions:'));
  const inputs = [...block.matchAll(/^ {6}([\w]+):\n(?: {8}description: [^\n]*\n)? {8}type: (\w+)\n {8}default: ([^\n]*)$/gm)].map(match => `${match[1]}:${match[2]}=${match[3]}`);
  assert.deepEqual(inputs, [
    'manifest:string=mobile-deploy.json', 'platform:string=both', 'bump:string=patch', 'testflight:boolean=false', 'play:boolean=false',
    'dry_run:boolean=true', 'dry_handoff:boolean=false', 'strict:boolean=true', 'metered:string=auto', "linux_runner:string='[\"self-hosted\",\"Linux\"]'",
    "mac_runner:string='[\"self-hosted\",\"macOS\"]'", "wif_provider:string=''", "play_sa:string=''", 'android_channel:string=sideload', 'track:string=internal',
    "play_status:string=''", "play_readback:string=''", 'play_listing:boolean=false', "build:string=''",
  ]);
  for (const name of ['dry_run', 'bump', 'platform', 'testflight', 'play', 'dry_handoff', 'metered', 'play_readback']) assert.match(template, new RegExp(`^ {6}${name}: \\$\\{\\{ inputs\\.${name} \\}\\}$`, 'm'), `the template passes ${name}`);
});

// ---------------------------------------------------------------------------------------------------- the delta handoff

import { receiveHandoff, retried, sendHandoffDelta, treeDigest } from './lib/handoff.mjs';

test('the Xcode handoff is a tree delta into the Mac cache, cloned per run, checked by tree_sha256 and packed back for the hook', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hub-handoff-'));
  try {
    const src = join(root, 'src');
    await mkdir(join(src, 'A.xcodeproj'), { recursive: true });
    await writeFile(join(src, 'A.xcodeproj/project.pbxproj'), 'pbx');
    await writeFile(join(src, 'A.pck'), 'pck bytes');
    const tgz = join(root, 'A-ipad.tgz');
    execFileSync('tar', ['-C', src, '-czf', tgz, '.']);
    const calls = [];
    const runner = (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      if (command === 'tar') execFileSync('tar', args);
      return command === 'rsync' ? 'Total bytes sent: 1,234\nTotal bytes received: 56\n' : '';
    };
    const env = { GITHUB_REPOSITORY: 'delorenj/tower-of-lost-things', GITHUB_RUN_ID: '42' };
    const logs = [];
    const sent = await sendHandoffDelta({ host: 'hub-mac', base: 'Library/Caches/mobile-deploy-hub/handoff', cache: 'Library/Caches/mobile-deploy-hub/handoff-cache', archives: [{ name: 'A-ipad.tgz', tgz }], receipts: [], unpackInto: join(root, 'trees'), env, runner, log: line => logs.push(line) });
    assert.deepEqual(sent.mac_bytes, { in: 1234, out: 56 });
    assert.equal(sent.archives[0].mode, 'tree');
    assert.equal(sent.archives[0].tree_sha256, (await treeDigest(src)).sha256);
    assert.ok(calls.some(call => /^rsync --stats --info=progress2 --partial-dir=\.rsync-partial -e ssh .* -rlpt -z --checksum --delete .*\/A-ipad\.tree\/ hub-mac:Library\/Caches\/mobile-deploy-hub\/handoff-cache\/delorenj-tower-of-lost-things\/A-ipad\/$/.test(call)), calls.join('\n'));
    assert.ok(calls.some(call => /cp -cR 'Library\/Caches\/mobile-deploy-hub\/handoff-cache\/delorenj-tower-of-lost-things\/A-ipad' 'Library\/Caches\/mobile-deploy-hub\/handoff\/delorenj-tower-of-lost-things\/42\/A-ipad\.tree'/.test(call)), 'the run gets its own clone');
    assert.ok(logs.some(line => /^HUB_MAC_BYTES in=1234 out=56/.test(line)) && logs.some(line => /^HUB_HANDOFF_DELTA bytes=1290 A-ipad\.tgz=tree/.test(line)));

    // The Mac side: the run's clone checked against tree_sha256 and packed into the tarball the hook reads.
    const home = join(root, 'mac');
    const clone = join(home, 'Library/Caches/mobile-deploy-hub/handoff/delorenj-tower-of-lost-things/42/A-ipad.tree');
    await mkdir(clone, { recursive: true });
    execFileSync('cp', ['-R', `${src}/.`, clone]);
    const into = join(root, 'into');
    await receiveHandoff({ names: ['A-ipad.tgz'], expected: {}, archives: sent.archives, base: 'Library/Caches/mobile-deploy-hub/handoff', into, env, home, log: () => {} });
    assert.match(execFileSync('tar', ['-tzf', join(into, 'A-ipad.tgz')]).toString(), /A\.xcodeproj\/project\.pbxproj/);
    await writeFile(join(clone, 'A.pck'), 'other bytes');
    await assert.rejects(receiveHandoff({ names: ['A-ipad.tgz'], expected: {}, archives: sent.archives, base: 'Library/Caches/mobile-deploy-hub/handoff', into, env, home, log: () => {} }), /tree_sha256 .* the ios-export receipt says/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a connection step to the Mac is retried with growing waits; other errors fail at once', () => {
  let tries = 0;
  const waits = [];
  const sleep = ms => waits.push(ms);
  assert.equal(retried(() => { tries += 1; if (tries < 3) throw new Error('Connection timed out during banner exchange'); return 'ok'; }, { sleep }), 'ok');
  assert.deepEqual(waits, [15_000, 45_000]);
  let other = 0;
  assert.throws(() => retried(() => { other += 1; throw new Error('rsync: protocol mismatch'); }, { sleep }), /protocol mismatch/);
  assert.equal(other, 1, 'not a connection error: no retry');
  assert.throws(() => retried(() => { throw new Error('rsync to hub-mac failed (exit 255)'); }, { attempts: 2, sleep }), /exit 255/);
});

test('a Mac that stays unreachable fails the handoff without falling back to sending the tarball', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hub-handoff-down-'));
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/a'), 'a');
    const tgz = join(root, 'A-ipad.tgz');
    execFileSync('tar', ['-C', join(root, 'src'), '-czf', tgz, '.']);
    const calls = [];
    const runner = (command, args) => {
      calls.push(command);
      if (command === 'tar') { execFileSync('tar', args); return ''; }
      if (command === 'rsync') throw new Error('rsync A-ipad to hub-mac failed (exit 255)\nConnection closed by UNKNOWN port 65535');
      return '';
    };
    await assert.rejects(sendHandoffDelta({ host: 'hub-mac', base: 'b', cache: 'c', archives: [{ name: 'A-ipad.tgz', tgz }], unpackInto: join(root, 'trees'), env: { GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1' }, runner, log: () => {}, retryOptions: { sleep: () => {} } }), /stayed unreachable during the Xcode handoff.*Re-run failed jobs/);
    assert.equal(calls.filter(command => command === 'rsync').length, 4, 'four tries of the tree delta, no tarball fallback');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the deploy jobs write the real bucket only inside a workflow job, or on purpose with HUB_S3_LOCAL=1', async () => {
  await assert.rejects(jobWriter(policy, {}), /only inside a workflow job/);
  await assert.rejects(gate(...await (async () => { const f = await gateFixture(); return [f.configure(), { ...f.deps(), s3Factory: null, env: { ...f.env, GITHUB_ACTIONS: '' } }]; })()), /HUB_GATE_REFUSED s3: .*only inside a workflow job/);
});
