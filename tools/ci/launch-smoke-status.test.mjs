import test from 'node:test';
import assert from 'node:assert/strict';
import { hermetic, sampleLatest } from './test-fixtures.mjs';
import { parseLatest, serializeLatest } from './lib/latest.mjs';
import { deviceOf, mergeLatest } from './commands/deliver.mjs';
import { transition } from '../catchup/catchup.mjs';
import { catchupEvent } from '../catchup/report.mjs';
import { completionOf } from './lib/completion.mjs';
import { loadPolicy } from './lib/policy.mjs';

hermetic();

const exception = 'java.lang.VerifyError: rejected class';
const stamp = '2026-12-10T00:00:00Z';
const crash = () => ({ ...sampleLatest().android.device, status: 'crashed', by: null, reason: exception });

test('crashed Android pointer round trips and is rejected on iOS', () => {
  const latest = sampleLatest();
  latest.android.device = crash();
  assert.equal(parseLatest(serializeLatest(latest)).android.device.reason, exception);
  latest.ios.device = { ...latest.ios.device, status: 'crashed', by: null, reason: exception };
  assert.throws(() => serializeLatest(latest), /Android only/);
});

test('failed Android lane preserves its crashed delivery for publication', () => {
  const device = { name: 'phone', model: 'model' };
  const receipt = { outcome: 'failure', stage: 'verify', reason: exception, delivery: { status: 'crashed', reason: exception } };
  assert.equal(deviceOf(device, receipt, { stamp }).status, 'crashed');
});

test('same release and bytes never loses crash evidence to a rerun pending or readback', () => {
  const current = sampleLatest();
  current.android.device = crash();
  for (const status of ['pending', 'installed']) {
    const next = structuredClone(current.android);
    next.device = { ...next.device, status, by: status === 'installed' ? 'deploy' : null, reason: null };
    const { slug, name, version, commit, hub_ref, run, correlation } = current;
    const merged = mergeLatest({ current, candidates: { android: next }, top: { slug, name, version, commit, hub_ref, run, correlation }, stamp, log: () => {} });
    assert.equal(merged.latest.android.device.status, 'crashed');
    assert.equal(merged.latest.android.device.reason, exception);
  }
});

test('catch-up crash is immediately recorded once, never silently confirmed', () => {
  const pending = sampleLatest().android.device;
  const facts = { status: 'crashed', reason: exception, stage: 'verify' };
  const first = transition(pending, facts, { maxFailures: 3, now: new Date(stamp) });
  assert.equal(first.change.status, 'crashed');
  assert.equal(first.change.reason, exception);
  assert.equal(first.change.event_pending, true);
  const crashed = { ...pending, ...first.change };
  assert.equal(transition(crashed, facts, { maxFailures: 3, now: new Date(stamp) }), null);
  assert.equal(transition(crashed, { status: 'installed', by: 'manual' }, { maxFailures: 3, now: new Date(stamp) }), null);
});

test('a crash maps to an existing failed event and is never verified', () => {
  const latest = sampleLatest();
  const event = catchupEvent({ name: latest.name, slug: latest.slug, platform: 'android', block: latest.android, device: crash(), run: latest.android.run, commit: latest.android.commit, hubRef: latest.hub_ref, correlation: latest.android.correlation, devices: { android: { name: 'S26', model: 'phone', serial: 'serial' } }, publicBase: 'https://example.test', now: new Date(stamp) });
  assert.equal(event.type, 'bloodbank.project.deployment.failed');
  assert.equal(event.data.deliveries[0].verified, false);
  assert.equal(event.data.deliveries[0].status, 'failed');
  assert.match(event.data.reason, /VerifyError/);
});

test('completion does not treat a crashed latest pointer as durable pending', () => {
  const latest = sampleLatest();
  latest.android.device = crash();
  const policy = loadPolicy().policy;
  const result = completionOf({ policy, repo: latest.run.repo, slug: latest.slug, required: { android: true }, version: latest.android.version, androidCode: latest.android.code, latest, catchup: { android: 'live' }, deliveries: [{ platform: 'android', device: 'S26', status: 'pending', reason: 'away' }] });
  assert.equal(result.verdict, 'RED');
  assert.notEqual(result.targets[0].durable, true);
});
