// Story 11.1 (AD-60, AD-46, AD-11): every v1c threshold lives in the `signals` and `capacity` blocks of tools/ci/policy.json and
// nowhere else — never a literal in code, an env override, a page constant, or a second low-data key (the one low-data threshold
// stays queue.eta_low_data_min_holds). Two checks:
//   1. lowDataKeys walks the parsed policy and lists every dotted key path whose last segment contains `low_data`; on the repo
//      policy it must be exactly ['queue.eta_low_data_min_holds'].
//   2. thresholdLeaks scans the RAW text (not source-scan.mjs's strip(), which blanks string literals and would hide a
//      policy['signals'] read) of every non-test .mjs and .json under tools/, except the policy file and its parser. An
//      occurrence of a threshold key is allowed only as exactly `signals.<key>` or `capacity.<key>`, never followed by `??`
//      or `||` (a hidden default). Anything else — bracket access, an env spelling, a copied constant, a JSON config — is a
//      leak, reported as file:line key. A bare number cannot be policed (30 and 14 are legitimate everywhere), so the keys are.
// The detectors are exported and proven on synthetic samples below, so a regex that stops matching fails here and not silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capacityKeys, loadPolicy, signalsKeys } from './ci/lib/policy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const thresholdKeys = [...signalsKeys, ...capacityKeys];
// The policy file holds the values and its parser names the keys: both are allowed to mention them.
const EXEMPT = Object.freeze(['tools/ci/policy.json', 'tools/ci/lib/policy.mjs']);

// Every dotted key path of the parsed policy whose last segment contains `low_data`, walking into every object (apps included).
export function lowDataKeys(policy) {
  const found = [];
  const walk = (value, path) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const here = path === '' ? key : `${path}.${key}`;
      if (key.includes('low_data')) found.push(here);
      walk(child, here);
    }
  };
  walk(policy, '');
  return found;
}

// The occurrences of a v1c threshold key in raw text that are not exactly a `signals.<key>` or `capacity.<key>` read.
// Returns [{line, key}], one per leak.
export function thresholdLeaks(text, keys) {
  const leaks = [];
  for (const key of keys) {
    for (const match of text.matchAll(new RegExp(key, 'gi'))) {
      const index = match.index;
      const end = index + match[0].length;
      const line = text.slice(0, index).split('\n').length;
      const prefix = text.slice(index - 9, index) === 'capacity.'
        ? { start: index - 9 }
        : text.slice(index - 8, index) === 'signals.'
          ? { start: index - 8 }
          : null;
      const allowed = match[0] === key // the exact lowercase key (an env spelling like HUB_STARVATION_WAIT_MIN is a leak)
        && !/[\w]/.test(text[end] ?? '') // the key does not continue as a longer identifier
        && prefix !== null // reached as exactly signals.<key> or capacity.<key>
        && !/[\w$]/.test(text[prefix.start - 1] ?? '') // and the block name is not part of a longer identifier
        && !/^\s*(?:\?\?|\|\|)/.test(text.slice(end)); // and no hidden default follows the read
      if (!allowed) leaks.push({ line, key });
    }
  }
  return leaks;
}

function files(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(path));
    else if ((entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) || entry.name.endsWith('.json')) out.push(path);
  }
  return out;
}
const sources = files(join(root, 'tools'))
  .map(path => ({ rel: relative(root, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }))
  .filter(({ rel }) => !EXEMPT.includes(rel));

test('the threshold key lists come from the parser, frozen, and name the AD-60 keys', () => {
  assert.throws(() => { signalsKeys.push('x'); }, TypeError);
  assert.throws(() => { capacityKeys.push('x'); }, TypeError);
  assert.deepEqual([...signalsKeys], ['starvation_wait_min', 'away_flag_min', 'retire_suggest_absent_days', 'pending_lookback_days']);
  assert.deepEqual([...capacityKeys], ['admin_hold_min', 'default_window_days', 'max_window_days', 'warmup_h', 'model_max_pinned_share', 'abandon_flag_share', 'fidelity_band', 'contention_revisit_count', 'contention_revisit_days']);
  assert.equal(thresholdKeys.length, 13);
});

test('lowDataKeys finds every low_data key path, including inside apps, and ignores arrays and scalars', () => {
  assert.deepEqual(lowDataKeys({ queue: { eta_window_days: 30 } }), []);
  assert.deepEqual(lowDataKeys({ queue: { eta_low_data_min_holds: 20 } }), ['queue.eta_low_data_min_holds']);
  assert.deepEqual(lowDataKeys({ capacity: { fidelity_band: [0.5, 2] } }), [], 'an array holds no keys');
  assert.deepEqual(lowDataKeys('low_data'), []);
  const synthetic = {
    queue: { eta_low_data_min_holds: 20 },
    capacity: { low_data_min_holds: 20 },
    apps: { 'owner/repo': { android: { editions: { beta: { low_data_note: 1 } } } } },
  };
  assert.deepEqual(lowDataKeys(synthetic), [
    'queue.eta_low_data_min_holds',
    'capacity.low_data_min_holds',
    'apps.owner/repo.android.editions.beta.low_data_note',
  ]);
  assert.notDeepEqual(lowDataKeys(synthetic), ['queue.eta_low_data_min_holds'], 'a second low_data key fails the conformance check');
});

test('the repo policy carries exactly one low_data key: queue.eta_low_data_min_holds', () => {
  assert.deepEqual(lowDataKeys(loadPolicy().policy), ['queue.eta_low_data_min_holds']);
});

test('thresholdLeaks passes plain signals./capacity. reads and flags every other mention', () => {
  const negative = {
    'a signals read': 'const t = policy.signals.starvation_wait_min;',
    'a capacity read': 'const t = policy.capacity.warmup_h;',
    'a read mid-expression': 'if (age > policy.signals.away_flag_min * 60) flag();',
    'a band read': 'const [lo, hi] = policy.capacity.fidelity_band;',
    'a comment that writes the full access': '// signals.starvation_wait_min is pinned in policy.json (AD-60)\nconst a = 1;',
    'no key at all': 'const eta = policy.queue.eta_low_data_min_holds;',
  };
  for (const [name, text] of Object.entries(negative)) assert.deepEqual(thresholdLeaks(text, thresholdKeys), [], name);
  const positive = {
    'a hidden ?? default': 'const t = policy.signals.starvation_wait_min ?? 15;',
    'a hidden || default': 'const t = policy.capacity.warmup_h||24;',
    'a spaced-out hidden default': 'const t = policy.capacity.admin_hold_min  \n  ?? 240;',
    'an env spelling': 'process.env.HUB_STARVATION_WAIT_MIN',
    'bracket access': "p['signals']['away_flag_min']",
    'a copied constant': 'const RETIRE_SUGGEST_ABSENT_DAYS = 14;',
    'a JSON config': '{ "capacity": { "max_window_days": 30 } }',
    'a longer identifier': 'const t = policy.signals.starvation_wait_minutes;',
    'a longer block identifier': 'const t = policy.mysignals.starvation_wait_min;',
    'a different case read': 'const t = policy.Signals.starvation_wait_min;',
    'a partial-case key': 'const t = policy.signals.Starvation_Wait_Min;',
  };
  for (const [name, text] of Object.entries(positive)) assert.equal(thresholdLeaks(text, thresholdKeys).length, 1, name);
});

test('thresholdLeaks reports file:line key, one entry per occurrence', () => {
  const text = 'const a = 1;\nconst t = policy.signals.starvation_wait_min ?? 15;\nconst u = process.env.HUB_WARMUP_H;\n';
  assert.deepEqual(thresholdLeaks(text, thresholdKeys), [{ line: 2, key: 'starvation_wait_min' }, { line: 3, key: 'warmup_h' }]);
});

test('the scan covers the non-test tools sources, with only the policy file and its parser exempt', () => {
  assert.ok(sources.length > 20);
  assert.ok(sources.some(({ rel }) => rel === 'tools/hub-api/server.mjs'));
  assert.ok(sources.some(({ rel }) => rel === 'tools/ci/devices.json'), 'json config is scanned too');
  assert.ok(sources.every(({ rel }) => !rel.endsWith('.test.mjs')), 'test files are out of scope');
  const all = files(join(root, 'tools')).map(path => relative(root, path).split('\\').join('/'));
  for (const exempt of EXEMPT) assert.ok(all.includes(exempt) && !sources.some(({ rel }) => rel === exempt), `${exempt} exists and is exempt`);
});

test('no hub source mentions a v1c threshold key except through the parsed policy', () => {
  const leaks = sources.flatMap(({ rel, text }) => thresholdLeaks(text, thresholdKeys).map(({ line, key }) => `${rel}:${line} ${key}`));
  assert.deepEqual(leaks, []);
});
