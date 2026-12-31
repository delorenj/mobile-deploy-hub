// The released policy carries a completion block (MOBI-52: TestFlight is owed by every store app). An absent block still
// parses to the old v1.2.25 defaults, which is the rollback; the fuller contract (devices required) is tested as a fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaultGroups, iosVersionOf, loadPolicy, maxReruns, parsePolicy, playTracksOf, policyFile, queueJobs, requiredTargets, testflightPolicyOf } from './lib/policy.mjs';

const source = readFileSync(policyFile, 'utf8');

test('Play track policy defaults to internal and validates explicit per-app allowlists strictly', () => {
  const base = JSON.parse(source);
  for (const [repo, app] of Object.entries(base.apps)) {
    if (app.android) assert.deepEqual(app.android.play_tracks, ['delorenj/green-in-between', 'delorenj/tower-of-lost-things'].includes(repo) ? ['internal', 'alpha'] : ['internal'], repo);
  }
  const repo = 'delorenj/tower-of-lost-things';
  const copy = structuredClone(base);
  delete copy.apps[repo].android.play_tracks;
  assert.deepEqual(playTracksOf(parsePolicy(JSON.stringify(copy)).apps[repo]), ['internal']);
  copy.apps[repo].android.play_tracks = ['internal', 'production', 'closed-test_1'];
  assert.deepEqual(playTracksOf(parsePolicy(JSON.stringify(copy)).apps[repo]), ['internal', 'production', 'closed-test_1']);
  for (const bad of [null, 'production', [], [''], ['production', 'production'], ['bad/name'], [' production'], [3], ['a'.repeat(65)]]) {
    copy.apps[repo].android.play_tracks = bad;
    assert.throws(() => parsePolicy(JSON.stringify(copy)), /android\.play_tracks/, JSON.stringify(bad));
  }
});

test('loadPolicy parses the repo policy: TestFlight owed by every store app, an offline Mac skips the iOS lane and Android still ships', () => {
  const { policy, sha256, short } = loadPolicy();
  assert.match(sha256, /^[0-9a-f]{64}$/);
  assert.equal(short, sha256.slice(0, 8));
  assert.deepEqual(policy.completion, { required: { devices: 'never', testflight: 'store' }, lane_unavailable: 'skip', reruns: 0 });
  // Every app keeps the shape the gate, deliver and the catch-up read: no per-app TestFlight switch anywhere. The optional
  // testflight block (JIMB-466) only says where a store build goes and how its iOS version moves; it has no `enabled`.
  for (const [repo, app] of Object.entries(policy.apps)) {
    assert.deepEqual(Object.keys(app.testflight ?? {}).filter(key => !['groups', 'train'].includes(key)), [], `${repo}.testflight has groups and train only: TestFlight is the manifest's ios.store under the one rule`);
    if (app.ios) assert.deepEqual(Object.keys(app.ios).filter(key => !['bundle', 'store_bundle'].includes(key)), [], `${repo}.ios keeps bundle and store_bundle only`);
  }
  assert.equal(parsePolicy(source).completion.reruns, 0);
});

test('a bad completion block is refused, whatever it gets wrong', () => {
  const base = JSON.parse(source);
  base.completion = { required: { devices: 'lanes', testflight: 'store' }, lane_unavailable: 'refuse', reruns: 1 };
  const cases = {
    'completion is not an object': p => { p.completion = 'refuse'; },
    'unknown completion key': p => { p.completion.pending_stale_h = 24; },
    'no required': p => { delete p.completion.required; },
    'required unknown key': p => { p.completion.required.play = 'store'; },
    'required without testflight': p => { delete p.completion.required.testflight; },
    'devices narrowed': p => { p.completion.required.devices = 'android'; },
    'testflight optional': p => { p.completion.required.testflight = 'optional'; },
    'testflight boolean': p => { p.completion.required.testflight = true; },
    'lane_unavailable ignore': p => { p.completion.lane_unavailable = 'ignore'; },
    'no lane_unavailable': p => { delete p.completion.lane_unavailable; },
    'reruns negative': p => { p.completion.reruns = -1; },
    'reruns fractional': p => { p.completion.reruns = 1.5; },
    'reruns as text': p => { p.completion.reruns = '1'; },
    'reruns over the cap': p => { p.completion.reruns = maxReruns + 1; },
    'a per-app testflight switch': p => { p.apps['delorenj/tower-of-lost-things'].ios.testflight = { enabled: true }; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const copy = structuredClone(base);
    change(copy);
    assert.throws(() => parsePolicy(JSON.stringify(copy)), /policy\.json: /, name);
  }
  // The edges that are allowed: no automatic reruns, the v1.2 skip as a rollback, TestFlight never required.
  for (const change of [p => { p.completion.reruns = 0; }, p => { p.completion.reruns = maxReruns; }, p => { p.completion.lane_unavailable = 'skip'; }, p => { p.completion.required.testflight = 'never'; }]) {
    const copy = structuredClone(base);
    change(copy);
    assert.doesNotThrow(() => parsePolicy(JSON.stringify(copy)));
  }
});

test('with no completion block the parser defaults to skip, opt-in and no reruns (the v1.2.25 rollback)', () => {
  const legacy = JSON.parse(source);
  delete legacy.completion;
  const policy = parsePolicy(JSON.stringify(legacy));
  for (const app of Object.values(policy.apps)) {
    assert.deepEqual(requiredTargets(policy, app, { store: true }), { android: false, ios: false, testflight: false });
  }
  assert.deepEqual(policy.completion, { required: { devices: 'never', testflight: 'never' }, lane_unavailable: 'skip', reruns: 0 });
});

test('the released policy owes TestFlight to every app with an iOS lane and a store app, and no device', () => {
  const { policy } = loadPolicy();
  for (const [repo, app] of Object.entries(policy.apps)) {
    const ios = app.lanes.includes('ios');
    assert.deepEqual(requiredTargets(policy, app, { store: true }), { android: false, ios: false, testflight: ios }, repo);
    assert.equal(requiredTargets(policy, app, { store: false }).testflight, false, `${repo}: no ios.store, no TestFlight`);
  }
  for (const repo of ['delorenj/tower-of-lost-things', 'delorenj/green-in-between', 'delorenj/gruvato', 'AutomaticAI-io/navi']) assert.ok(policy.apps[repo].lanes.includes('ios'), `${repo} is an iOS app, Navi included`);
});

test('required targets: every lane\'s device, and TestFlight for a store app with an iOS lane, by one rule', () => {
  const { policy: released } = loadPolicy();
  const policy = { ...released, completion: { required: { devices: 'lanes', testflight: 'store' }, lane_unavailable: 'refuse', reruns: 1 } };
  const tower = policy.apps['delorenj/tower-of-lost-things'];
  assert.deepEqual(requiredTargets(policy, tower, { store: true }), { android: true, ios: true, testflight: true });
  assert.deepEqual(requiredTargets(policy, tower, { store: false }), { android: true, ios: true, testflight: false }, 'no ios.store, no TestFlight');
  assert.deepEqual(requiredTargets(policy, policy.apps['delorenj/earshot'], { store: true }), { android: true, ios: false, testflight: false }, 'an Android-only app never owes TestFlight');
  const never = structuredClone(policy);
  never.completion.required.testflight = 'never';
  assert.equal(requiredTargets(never, tower, { store: true }).testflight, false);
});

// ---------------------------------------------------------------------------------------------------- JIMB-466

test('only Navi carries a testflight block; every other app keeps Owner Testing and the deploy\'s own version', () => {
  const { policy } = loadPolicy();
  for (const [repo, app] of Object.entries(policy.apps)) {
    const settings = testflightPolicyOf(app);
    if (repo === 'AutomaticAI-io/navi') assert.deepEqual(settings, { groups: ['Owner Testing', 'Client Review'], train: 'minor' });
    else {
      assert.ok(!('testflight' in app), `${repo} has no block, so nothing about its TestFlight changed`);
      assert.deepEqual(settings, { groups: ['Owner Testing'], train: 'patch' }, repo);
      assert.equal(iosVersionOf(app, '1.2.3'), '1.2.3', `${repo} ships the deploy's version to iOS, as before`);
    }
  }
  assert.deepEqual(testflightPolicyOf(null), { groups: [...defaultGroups], train: 'patch' }, 'an unlisted repo or a local run gets the defaults');
  assert.throws(() => { defaultGroups.push('x'); }, TypeError, 'the default list is frozen');
  assert.deepEqual(testflightPolicyOf(undefined).groups, ['Owner Testing']);
  const copy = testflightPolicyOf(null).groups;
  copy.push('mutated');
  assert.deepEqual(testflightPolicyOf(null).groups, ['Owner Testing'], 'a caller cannot change the defaults through the list it got');
});

test('the iOS train: minor moves the marketing version only when a minor or major bump moves X or Y; build numbers are not the version', () => {
  const minor = { testflight: { train: 'minor' } };
  const patch = { testflight: { train: 'patch' } };
  assert.equal(iosVersionOf(minor, '0.3.0'), '0.3.0');
  for (const version of ['0.3.1', '0.3.7', '0.3.27']) assert.equal(iosVersionOf(minor, version), '0.3.0', `${version} stays on the 0.3.0 train`);
  assert.equal(iosVersionOf(minor, '0.4.0'), '0.4.0', 'a minor bump starts the next train');
  assert.equal(iosVersionOf(minor, '1.0.0'), '1.0.0', 'a major bump does too');
  assert.equal(iosVersionOf(minor, '1.2.9'), '1.2.0');
  assert.equal(iosVersionOf(patch, '0.3.7'), '0.3.7', 'the patch train is the deploy\'s version');
  assert.equal(iosVersionOf({}, '0.3.7'), '0.3.7');
  assert.equal(iosVersionOf(minor, '0.3.7', '0.9.1'), '0.9.1', 'an explicit HUB_IOS_VERSION wins over any train');
  assert.equal(iosVersionOf(patch, '0.3.7', '0.9.1'), '0.9.1');
  assert.throws(() => iosVersionOf(minor, 'x.y'), /cannot derive an iOS version/);
});

test('a testflight block is parsed strictly: groups are plain unique names, the train is patch or minor, nothing else', () => {
  const base = JSON.parse(source);
  const navi = p => p.apps['AutomaticAI-io/navi'];
  const good = [
    p => { navi(p).testflight = { groups: ['Owner Testing', 'Client Review'], train: 'minor' }; },
    p => { navi(p).testflight = { groups: ["IPM Test Group (internal)", 'Beta & Friends-2.0'] }; },
    p => { navi(p).testflight = { train: 'patch' }; },
    p => { navi(p).testflight = {}; },
    p => { p.apps['delorenj/gruvato'].testflight = { groups: ['Owner Testing', 'Public'] }; },
  ];
  for (const change of good) {
    const copy = structuredClone(base);
    change(copy);
    assert.doesNotThrow(() => parsePolicy(JSON.stringify(copy)));
  }
  const bad = {
    'not an object': p => { navi(p).testflight = 'Owner Testing'; },
    'an enable switch': p => { navi(p).testflight = { enabled: true }; },
    'review mode is not in the block yet': p => { navi(p).testflight = { review: 'submit' }; },
    'no groups listed': p => { navi(p).testflight = { groups: [] }; },
    'groups as text': p => { navi(p).testflight = { groups: 'Owner Testing' }; },
    'a comma in a name (the list is comma-separated)': p => { navi(p).testflight = { groups: ['Owner Testing, Client Review'] }; },
    'a newline in a name': p => { navi(p).testflight = { groups: ['Owner\nTesting'] }; },
    'a leading space': p => { navi(p).testflight = { groups: [' Owner Testing'] }; },
    'a trailing space': p => { navi(p).testflight = { groups: ['Owner Testing '] }; },
    'an empty name': p => { navi(p).testflight = { groups: [''] }; },
    'a number': p => { navi(p).testflight = { groups: [7] }; },
    'a name over 64 characters': p => { navi(p).testflight = { groups: ['a'.repeat(65)] }; },
    'the same group twice (case-insensitive)': p => { navi(p).testflight = { groups: ['Client Review', 'client review'] }; },
    'nine groups': p => { navi(p).testflight = { groups: Array.from({ length: 9 }, (_, i) => `Group ${i}`) }; },
    'train none': p => { navi(p).testflight = { train: 'none' }; },
    'train major': p => { navi(p).testflight = { train: 'major' }; },
    'on an Android-only app': p => { p.apps['delorenj/earshot'].testflight = { groups: ['Owner Testing'] }; },
  };
  for (const [name, change] of Object.entries(bad)) {
    const copy = structuredClone(base);
    change(copy);
    assert.throws(() => parsePolicy(JSON.stringify(copy)), /policy\.json: /, name);
  }
});

// ---------------------------------------------------------------------------------------------------- MOBI-33 (AD-11)

test('the queue block is strict: the margin and one allowance per waiting job, nothing else, every value a positive whole number', () => {
  const base = JSON.parse(source);
  assert.deepEqual(base.queue, { wait_margin_min: 2, hold_allowance_min: { plan: 5, android: 15, ios: 60 }, grace_min: 10, reservation_ceiling_min: 180, deploy_target_lease_max_min: 60, catchup_attempt_s: 5, catchup_pending_wait_min: 30, eta_window_days: 30, eta_low_data_min_holds: 20 });
  assert.deepEqual(loadPolicy().policy.queue, base.queue);
  assert.deepEqual([...queueJobs], ['plan', 'android', 'ios']);
  const bad = {
    'no queue block': p => { delete p.queue; },
    'queue is not an object': p => { p.queue = 2; },
    'an unknown queue key (a later story adds its own key and its own test)': p => { p.queue.reservation_grace_min = 10; },
    'no margin': p => { delete p.queue.wait_margin_min; },
    'margin zero': p => { p.queue.wait_margin_min = 0; },
    'margin fractional': p => { p.queue.wait_margin_min = 1.5; },
    'margin as text': p => { p.queue.wait_margin_min = '2'; },
    'no allowances': p => { delete p.queue.hold_allowance_min; },
    'allowances is a list': p => { p.queue.hold_allowance_min = [5, 15, 60]; },
    'an allowance for a job that does not wait': p => { p.queue.hold_allowance_min['deliver-android'] = 5; },
    'plan allowance missing': p => { delete p.queue.hold_allowance_min.plan; },
    'android allowance missing': p => { delete p.queue.hold_allowance_min.android; },
    'ios allowance missing': p => { delete p.queue.hold_allowance_min.ios; },
    'an allowance of zero': p => { p.queue.hold_allowance_min.ios = 0; },
    'a negative allowance': p => { p.queue.hold_allowance_min.android = -5; },
    'a fractional allowance': p => { p.queue.hold_allowance_min.plan = 4.5; },
    'an allowance as text': p => { p.queue.hold_allowance_min.plan = '5'; },
    'no grace (Story 2.5)': p => { delete p.queue.grace_min; },
    'grace zero': p => { p.queue.grace_min = 0; },
    'grace fractional': p => { p.queue.grace_min = 2.5; },
    'grace as text': p => { p.queue.grace_min = '10'; },
    'no reservation ceiling (Story 2.5)': p => { delete p.queue.reservation_ceiling_min; },
    'a reservation ceiling of zero': p => { p.queue.reservation_ceiling_min = 0; },
    'a negative reservation ceiling': p => { p.queue.reservation_ceiling_min = -180; },
    'a reservation ceiling as text': p => { p.queue.reservation_ceiling_min = '180'; },
    'no deploy-target Lease cap (Story 2.7)': p => { delete p.queue.deploy_target_lease_max_min; },
    'a Lease cap of zero': p => { p.queue.deploy_target_lease_max_min = 0; },
    'a negative Lease cap': p => { p.queue.deploy_target_lease_max_min = -60; },
    'a fractional Lease cap': p => { p.queue.deploy_target_lease_max_min = 0.5; },
    'a Lease cap as text': p => { p.queue.deploy_target_lease_max_min = '60'; },
    'no catch-up attempt (Story 3.3)': p => { delete p.queue.catchup_attempt_s; },
    'a catch-up attempt of zero': p => { p.queue.catchup_attempt_s = 0; },
    'a fractional catch-up attempt': p => { p.queue.catchup_attempt_s = 2.5; },
    'a catch-up attempt as text': p => { p.queue.catchup_attempt_s = '5'; },
    'no catch-up pending wait (Story 3.3)': p => { delete p.queue.catchup_pending_wait_min; },
    'a catch-up pending wait of zero': p => { p.queue.catchup_pending_wait_min = 0; },
    'a fractional catch-up pending wait': p => { p.queue.catchup_pending_wait_min = 0.5; },
    'a catch-up pending wait as text': p => { p.queue.catchup_pending_wait_min = '30'; },
    'no ETA window (Story 4.1)': p => { delete p.queue.eta_window_days; },
    'an ETA window of zero': p => { p.queue.eta_window_days = 0; },
    'a negative ETA window': p => { p.queue.eta_window_days = -30; },
    'a fractional ETA window': p => { p.queue.eta_window_days = 0.5; },
    'an ETA window as text': p => { p.queue.eta_window_days = '30'; },
    'no ETA low-data threshold (Story 4.1)': p => { delete p.queue.eta_low_data_min_holds; },
    'an ETA low-data threshold of zero': p => { p.queue.eta_low_data_min_holds = 0; },
    'a negative ETA low-data threshold': p => { p.queue.eta_low_data_min_holds = -20; },
    'a fractional ETA low-data threshold': p => { p.queue.eta_low_data_min_holds = 2.5; },
    'an ETA low-data threshold as text': p => { p.queue.eta_low_data_min_holds = '20'; },
  };
  for (const [name, change] of Object.entries(bad)) {
    const copy = structuredClone(base);
    change(copy);
    assert.throws(() => parsePolicy(JSON.stringify(copy)), /policy\.json: /, name);
  }
  const copy = structuredClone(base);
  copy.queue.wait_margin_min = 3;
  copy.queue.hold_allowance_min.ios = 90;
  copy.queue.grace_min = 5;
  copy.queue.reservation_ceiling_min = 240;
  copy.queue.deploy_target_lease_max_min = 30;
  copy.queue.catchup_attempt_s = 8;
  copy.queue.catchup_pending_wait_min = 20;
  copy.queue.eta_window_days = 14;
  copy.queue.eta_low_data_min_holds = 10;
  assert.doesNotThrow(() => parsePolicy(JSON.stringify(copy)), 'a tuning change is a valid release, not a parse error');
});

// ---------------------------------------------------------------------------------------------------- Story 5.4 (AD-35, AD-46)

test('the registry block is strict: reachability_max_age_s is required, a positive whole number, and the only key', () => {
  const base = JSON.parse(source);
  assert.deepEqual(base.registry, { reachability_max_age_s: 60 });
  assert.deepEqual(loadPolicy().policy.registry, { reachability_max_age_s: 60 });
  const bad = {
    'no registry block': p => { delete p.registry; },
    'registry is not an object': p => { p.registry = 60; },
    'registry is a list': p => { p.registry = [60]; },
    'an unknown registry key (a later story adds its own key and its own test)': p => { p.registry.stale_after_s = 5; },
    'no max age': p => { delete p.registry.reachability_max_age_s; },
    'max age zero': p => { p.registry.reachability_max_age_s = 0; },
    'a negative max age': p => { p.registry.reachability_max_age_s = -60; },
    'a fractional max age': p => { p.registry.reachability_max_age_s = 0.5; },
    'max age as text': p => { p.registry.reachability_max_age_s = '60'; },
  };
  for (const [name, change] of Object.entries(bad)) {
    const copy = structuredClone(base);
    change(copy);
    assert.throws(() => parsePolicy(JSON.stringify(copy)), /policy\.json: .*registry/, name);
  }
  const copy = structuredClone(base);
  copy.registry.reachability_max_age_s = 120;
  assert.doesNotThrow(() => parsePolicy(JSON.stringify(copy)), 'a tuning change is a valid release, not a parse error');
});

// ---------------------------------------------------------------------------------------------------- Story 6.4 (AD-45, AD-46)

test('the api block is strict: two different ports, a keepalive of 1..30 s, a positive connect timeout, and no other key', () => {
  const base = JSON.parse(source);
  const want = { hub_api_port: 8794, host_agent_port: 8795, stream_keepalive_s: 15, peer_connect_timeout_s: 5 };
  assert.deepEqual(base.api, want);
  assert.deepEqual(loadPolicy().policy.api, want);
  const bad = {
    'no api block': p => { delete p.api; },
    'api is not an object': p => { p.api = 8794; },
    'api is a list': p => { p.api = [8794]; },
    'an unknown api key': p => { p.api.tls = true; },
    'no hub api port': p => { delete p.api.hub_api_port; },
    'no host agent port': p => { delete p.api.host_agent_port; },
    'no keepalive': p => { delete p.api.stream_keepalive_s; },
    'no connect timeout': p => { delete p.api.peer_connect_timeout_s; },
    'port zero': p => { p.api.hub_api_port = 0; },
    'port above 65535': p => { p.api.host_agent_port = 65536; },
    'a fractional port': p => { p.api.hub_api_port = 8794.5; },
    'a port as text': p => { p.api.hub_api_port = '8794'; },
    'the same port twice': p => { p.api.host_agent_port = p.api.hub_api_port; },
    'keepalive 31': p => { p.api.stream_keepalive_s = 31; },
    'keepalive zero': p => { p.api.stream_keepalive_s = 0; },
    'a fractional keepalive': p => { p.api.stream_keepalive_s = 1.5; },
    'connect timeout zero': p => { p.api.peer_connect_timeout_s = 0; },
    'a negative connect timeout': p => { p.api.peer_connect_timeout_s = -5; },
    'connect timeout as text': p => { p.api.peer_connect_timeout_s = '5'; },
  };
  for (const [name, change] of Object.entries(bad)) {
    const copy = structuredClone(base);
    change(copy);
    assert.throws(() => parsePolicy(JSON.stringify(copy)), /policy\.json: .*api/, name);
  }
  const copy = structuredClone(base);
  Object.assign(copy.api, { hub_api_port: 9000, host_agent_port: 9001, stream_keepalive_s: 30, peer_connect_timeout_s: 10 });
  assert.doesNotThrow(() => parsePolicy(JSON.stringify(copy)), 'a tuning change is a valid release, not a parse error');
});

// ---------------------------------------------------------------------------------------------------- Story 11.1 (AD-60, AD-46)

test('the signals block is strict: four positive whole numbers, and no other key', () => {
  const base = JSON.parse(source);
  const want = { starvation_wait_min: 15, away_flag_min: 30, retire_suggest_absent_days: 14, pending_lookback_days: 30 };
  assert.deepEqual(base.signals, want);
  assert.deepEqual(loadPolicy().policy.signals, want);
  const bad = {
    'no signals block': p => { delete p.signals; },
    'signals is not an object': p => { p.signals = 15; },
    'signals is a list': p => { p.signals = [15, 30, 14, 30]; },
    'an unknown signals key (a later story adds its own key and its own test)': p => { p.signals.stale_after_min = 5; },
    'no starvation wait': p => { delete p.signals.starvation_wait_min; },
    'no away flag': p => { delete p.signals.away_flag_min; },
    'no retire suggestion': p => { delete p.signals.retire_suggest_absent_days; },
    'no pending look-back': p => { delete p.signals.pending_lookback_days; },
    'starvation wait zero': p => { p.signals.starvation_wait_min = 0; },
    'a negative starvation wait': p => { p.signals.starvation_wait_min = -15; },
    'a fractional starvation wait': p => { p.signals.starvation_wait_min = 7.5; },
    'a starvation wait as text': p => { p.signals.starvation_wait_min = '15'; },
    'a starvation wait as a boolean': p => { p.signals.starvation_wait_min = true; },
    'an away flag of zero': p => { p.signals.away_flag_min = 0; },
    'a fractional away flag': p => { p.signals.away_flag_min = 0.5; },
    'an away flag as text': p => { p.signals.away_flag_min = '30'; },
    'retire suggestion of zero': p => { p.signals.retire_suggest_absent_days = 0; },
    'a negative retire suggestion': p => { p.signals.retire_suggest_absent_days = -14; },
    'a retire suggestion as text': p => { p.signals.retire_suggest_absent_days = '14'; },
    'a pending look-back of zero': p => { p.signals.pending_lookback_days = 0; },
    'a fractional pending look-back': p => { p.signals.pending_lookback_days = 1.5; },
    'a pending look-back as a boolean': p => { p.signals.pending_lookback_days = false; },
  };
  for (const [name, change] of Object.entries(bad)) {
    const copy = structuredClone(base);
    change(copy);
    assert.throws(() => parsePolicy(JSON.stringify(copy)), /policy\.json: .*signals/, name);
  }
  const copy = structuredClone(base);
  copy.signals.starvation_wait_min = 20;
  assert.doesNotThrow(() => parsePolicy(JSON.stringify(copy)), 'a tuning change is a valid release, not a parse error');
});

test('the capacity block is strict: whole-number counts and spans, shares in (0, 1), a fidelity band, the window in order, and no other key', () => {
  const base = JSON.parse(source);
  const want = { admin_hold_min: 240, default_window_days: 14, max_window_days: 30, warmup_h: 24, model_max_pinned_share: 0.2, abandon_flag_share: 0.1, fidelity_band: [0.5, 2], contention_revisit_count: 2, contention_revisit_days: 14 };
  assert.deepEqual(base.capacity, want);
  assert.deepEqual(loadPolicy().policy.capacity, want);
  const bad = {
    'no capacity block': p => { delete p.capacity; },
    'capacity is not an object': p => { p.capacity = 240; },
    'capacity is a list': p => { p.capacity = [240]; },
    'an unknown capacity key': p => { p.capacity.unknown_key = 1; },
    'a second low-data threshold (the one low-data key stays queue.eta_low_data_min_holds)': p => { p.capacity.low_data_min_holds = 20; },
    'no admin hold': p => { delete p.capacity.admin_hold_min; },
    'no default window': p => { delete p.capacity.default_window_days; },
    'no maximum window': p => { delete p.capacity.max_window_days; },
    'no warmup': p => { delete p.capacity.warmup_h; },
    'no pinned share': p => { delete p.capacity.model_max_pinned_share; },
    'no abandon share': p => { delete p.capacity.abandon_flag_share; },
    'no fidelity band': p => { delete p.capacity.fidelity_band; },
    'no revisit count': p => { delete p.capacity.contention_revisit_count; },
    'no revisit days': p => { delete p.capacity.contention_revisit_days; },
    'an admin hold of zero': p => { p.capacity.admin_hold_min = 0; },
    'a negative admin hold': p => { p.capacity.admin_hold_min = -240; },
    'a fractional admin hold': p => { p.capacity.admin_hold_min = 2.5; },
    'an admin hold as text': p => { p.capacity.admin_hold_min = '240'; },
    'an admin hold as a boolean': p => { p.capacity.admin_hold_min = true; },
    'a default window of zero': p => { p.capacity.default_window_days = 0; },
    'a fractional default window': p => { p.capacity.default_window_days = 0.5; },
    'a maximum window as text': p => { p.capacity.max_window_days = '30'; },
    'a fractional maximum window': p => { p.capacity.max_window_days = 30.5; },
    'a warmup of zero': p => { p.capacity.warmup_h = 0; },
    'a negative warmup': p => { p.capacity.warmup_h = -24; },
    'a revisit count of zero': p => { p.capacity.contention_revisit_count = 0; },
    'a fractional revisit count': p => { p.capacity.contention_revisit_count = 1.5; },
    'a revisit days of zero': p => { p.capacity.contention_revisit_days = 0; },
    'a revisit days as text': p => { p.capacity.contention_revisit_days = '14'; },
    'a pinned share of zero': p => { p.capacity.model_max_pinned_share = 0; },
    'a pinned share of one': p => { p.capacity.model_max_pinned_share = 1; },
    'a negative pinned share': p => { p.capacity.model_max_pinned_share = -0.1; },
    'a pinned share over one': p => { p.capacity.model_max_pinned_share = 1.5; },
    'a pinned share as text': p => { p.capacity.model_max_pinned_share = '0.2'; },
    'a pinned share as a boolean': p => { p.capacity.model_max_pinned_share = true; },
    'an abandon share of zero': p => { p.capacity.abandon_flag_share = 0; },
    'an abandon share of one': p => { p.capacity.abandon_flag_share = 1; },
    'an abandon share as text': p => { p.capacity.abandon_flag_share = '0.1'; },
    'a band of one number': p => { p.capacity.fidelity_band = [0.5]; },
    'a band of three numbers': p => { p.capacity.fidelity_band = [0.5, 2, 3]; },
    'a band whose low is one': p => { p.capacity.fidelity_band = [1, 2]; },
    'a band whose high is one': p => { p.capacity.fidelity_band = [0.5, 1]; },
    'a band whose low is zero': p => { p.capacity.fidelity_band = [0, 2]; },
    'a band with a text high': p => { p.capacity.fidelity_band = [0.5, '2']; },
    'a reversed band': p => { p.capacity.fidelity_band = [2, 0.5]; },
    'a band as an object': p => { p.capacity.fidelity_band = { lo: 0.5, hi: 2 }; },
    'a band as a scalar': p => { p.capacity.fidelity_band = '0.5-2'; },
  };
  for (const [name, change] of Object.entries(bad)) {
    const copy = structuredClone(base);
    change(copy);
    assert.throws(() => parsePolicy(JSON.stringify(copy)), /policy\.json: .*capacity/, name);
  }
  const outOfOrder = structuredClone(base);
  outOfOrder.capacity.max_window_days = 10;
  assert.throws(() => parsePolicy(JSON.stringify(outOfOrder)), /policy\.json: .*max_window_days.*default_window_days/, 'the window-order refusal names both keys');
  for (const change of [
    p => { p.capacity.max_window_days = p.capacity.default_window_days; },
    p => { p.capacity.fidelity_band = [0.25, 4]; },
    p => { p.capacity.admin_hold_min = 480; p.capacity.warmup_h = 48; p.capacity.model_max_pinned_share = 0.5; p.capacity.abandon_flag_share = 0.05; p.capacity.contention_revisit_count = 3; p.capacity.contention_revisit_days = 7; },
  ]) {
    const copy = structuredClone(base);
    change(copy);
    assert.doesNotThrow(() => parsePolicy(JSON.stringify(copy)), 'a tuning change is a valid release, not a parse error');
  }
});
