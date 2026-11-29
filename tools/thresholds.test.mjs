// Story 11.1 (AD-60, AD-46, AD-11): every v1c threshold lives in the `signals` and `capacity` blocks of tools/ci/policy.json and
// nowhere else — never a literal in code, an env override, a page constant, or a second low-data key (the one low-data threshold
// stays queue.eta_low_data_min_holds). Two checks:
//   1. lowDataKeys walks the parsed policy (objects and arrays alike) and lists every dotted key path whose last segment
//      contains `low_data`; on the repo policy it must be exactly ['queue.eta_low_data_min_holds'].
//   2. thresholdLeaks scans the RAW text (not source-scan.mjs's strip(), which blanks string literals and would hide a
//      policy['signals'] read) of the hub source: the non-test .mjs/.js/.json/.yml/.yaml/.toml/.sh files under tools/,
//      actions/, templates/, .github/, .candybars/ and .mise/, plus mise.toml — except the policy file and its parser. An
//      occurrence of a threshold key is allowed only as exactly `signals.<key>` for a signalsKeys key or `capacity.<key>`
//      for a capacityKeys key (each key is tied to its own block), never followed — past any whitespace, closing parens or
//      block comments — by `??` or `||` (a hidden default). Anything else — bracket access, an env spelling in a workflow
//      or a script, a copied constant, a JSON config — is a leak, reported as file:line key. A bare number cannot be
//      policed (30 and 14 are legitimate everywhere), so the keys are.
// The gate polices spelling, not provenance: a raw JSON.parse(readFileSync(policy.json)) re-parse that skips parsePolicy
// passes this scan, so every read of the policy must go through loadPolicy/parsePolicy.
// The detectors are exported and proven on synthetic samples below, so a regex that stops matching fails here and not silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capacityKeys, loadPolicy, signalsKeys } from './ci/lib/policy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const thresholdKeys = [...signalsKeys, ...capacityKeys];
// The policy file holds the values and its parser names the keys: both are allowed to mention them.
const EXEMPT = Object.freeze(['tools/ci/policy.json', 'tools/ci/lib/policy.mjs']);
// The hub source the scan covers: these roots (each skipped when absent) plus the single named files.
const SCAN_ROOTS = Object.freeze(['tools', 'actions', 'templates', '.github', '.candybars', '.mise']);
const SCAN_FILES = Object.freeze(['mise.toml']);
const SCANNED_NAME = /\.(?:mjs|js|json|yml|yaml|toml|sh)$/;
const isTest = name => name.endsWith('.test.mjs') || name.endsWith('.test.js');

// Every dotted key path of the parsed policy whose last segment contains `low_data`, walking into every object (apps
// included) and through array elements (an array of objects contributes index segments, e.g. block.0.low_data_x).
export function lowDataKeys(policy) {
  const found = [];
  const walk = (value, path) => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, path === '' ? `${index}` : `${path}.${index}`));
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      const here = path === '' ? key : `${path}.${key}`;
      if (key.includes('low_data')) found.push(here);
      walk(child, here);
    }
  };
  walk(policy, '');
  return found;
}

// True when, from `from` in raw text, skipping any run of whitespace, closing parens and block comments lands on a
// `??` or `||` — a hidden default on the read that ended at `from`.
function hiddenDefault(text, from) {
  let index = from;
  for (;;) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (text[index] === ')') { index += 1; continue; }
    if (text[index] === '/' && text[index + 1] === '*') {
      const stop = text.indexOf('*/', index + 2);
      index = stop === -1 ? text.length : stop + 2;
      continue;
    }
    break;
  }
  return text.startsWith('??', index) || text.startsWith('||', index);
}

// True when the key at [index, end) is an answer field that echoes the policy value under its own name and nothing else:
// `<key>: <identifier chain>.<block>.<key>` in object-literal key position (the previous non-space character is `{` or `,`),
// with the chain followed only by optional blanks and then `,`, `}` or the end of the line (for example
// `warmup_h: policy.capacity.warmup_h`, AD-55's `method.warmup_h`). The read on the right is a separate occurrence that the
// plain-read rule still checks, hidden default included.
function echoField(text, index, end, key, prefix) {
  if (!/[{,]\s*$/.test(text.slice(0, index))) return false;
  const rest = /^\s*:\s*([\w$]+(?:\.[\w$]+)*)([ \t]*(?:[,}]|$))/m.exec(text.slice(end));
  return rest !== null && rest.index === 0 && rest[1].endsWith(`${prefix}${key}`) && /(?:^|\.)$/.test(rest[1].slice(0, -(prefix.length + key.length)));
}

// The occurrences of a v1c threshold key in raw text that are not exactly a read of the key's own block
// (`signals.<key>` for a signalsKeys key, `capacity.<key>` for a capacityKeys key). Returns [{line, key}], one per leak.
export function thresholdLeaks(text, keys) {
  const leaks = [];
  for (const key of keys) {
    const block = signalsKeys.includes(key) ? 'signals' : capacityKeys.includes(key) ? 'capacity' : null;
    const prefix = `${block}.`;
    for (const match of text.matchAll(new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'))) {
      const index = match.index;
      const end = index + match[0].length;
      const line = text.slice(0, index).split('\n').length;
      const allowed = block !== null
        && match[0] === key // the exact lowercase key (an env spelling like HUB_STARVATION_WAIT_MIN is a leak)
        && !/[\w]/.test(text[end] ?? '') // the key does not continue as a longer identifier
        && text.slice(index - prefix.length, index) === prefix // reached through the key's own block
        && !/[\w$]/.test(text[index - prefix.length - 1] ?? '') // and the block name is not part of a longer identifier
        && !hiddenDefault(text, end); // and no hidden default follows the read
      if (!allowed && !echoField(text, index, end, key, prefix)) leaks.push({ line, key });
    }
  }
  return leaks;
}

function files(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(path));
    else if (SCANNED_NAME.test(entry.name) && !isTest(entry.name)) out.push(path);
  }
  return out;
}
const scannedPaths = [
  ...SCAN_ROOTS.filter(dir => existsSync(join(root, dir))).flatMap(dir => files(join(root, dir))),
  ...SCAN_FILES.map(name => join(root, name)).filter(path => existsSync(path)),
];

// The one allowance for a threshold key's name in a data file (Story 12.5): the contract freeze lists the served field `targets[].method.warmup_h`
// (AD-55: the warm-up is echoed under its own name), so its own file holds that exact path as a list entry. Only that line of only that file is
// blanked before the scan; the same text anywhere else, and any other threshold key in the freeze, is still a leak.
export const FREEZE_FILE = 'tools/hub-api/contract-freeze.json';
const FROZEN_FIELD = /^[ \t]*"targets\[\]\.method\.warmup_h",?[ \t]*$/gm;
export const withoutFrozenField = (rel, text) => (rel === FREEZE_FILE ? text.replace(FROZEN_FIELD, '') : text);

const sources = scannedPaths
  .map(path => ({ rel: relative(root, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }))
  .filter(({ rel }) => !EXEMPT.includes(rel))
  .map(({ rel, text }) => ({ rel, text: withoutFrozenField(rel, text) }));

test('the threshold key lists come from the parser, frozen, and name the AD-60 keys', () => {
  assert.throws(() => { signalsKeys.push('x'); }, TypeError);
  assert.throws(() => { capacityKeys.push('x'); }, TypeError);
  assert.deepEqual([...signalsKeys], ['starvation_wait_min', 'away_flag_min', 'retire_suggest_absent_days', 'pending_lookback_days']);
  assert.deepEqual([...capacityKeys], ['admin_hold_min', 'default_window_days', 'max_window_days', 'warmup_h', 'model_max_pinned_share', 'abandon_flag_share', 'fidelity_band', 'contention_revisit_count', 'contention_revisit_days']);
  assert.equal(thresholdKeys.length, 13);
});

test('lowDataKeys finds every low_data key path, including inside apps and arrays of objects, and ignores scalars', () => {
  assert.deepEqual(lowDataKeys({ queue: { eta_window_days: 30 } }), []);
  assert.deepEqual(lowDataKeys({ queue: { eta_low_data_min_holds: 20 } }), ['queue.eta_low_data_min_holds']);
  assert.deepEqual(lowDataKeys({ capacity: { fidelity_band: [0.5, 2] } }), [], 'a band of numbers holds no keys');
  assert.deepEqual(lowDataKeys({ block: [{ low_data_x: 1 }, { plain: 2 }] }), ['block.0.low_data_x'], 'an object inside an array is walked, under its index');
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

test('thresholdLeaks passes plain reads through the key\'s own block and flags every other mention', () => {
  const negative = {
    'a signals read': 'const t = policy.signals.starvation_wait_min;',
    'a capacity read': 'const t = policy.capacity.warmup_h;',
    'a read mid-expression': 'if (age > policy.signals.away_flag_min * 60) flag();',
    'a band read': 'const [lo, hi] = policy.capacity.fidelity_band;',
    'a comment that writes the full access': '// signals.starvation_wait_min is pinned in policy.json (AD-60)\nconst a = 1;',
    'no key at all': 'const eta = policy.queue.eta_low_data_min_holds;',
    'an answer field that echoes its own read': "const method = { name: 'btr', warmup_h: policy.capacity.warmup_h, traces: 1 };",
  };
  for (const [name, text] of Object.entries(negative)) assert.deepEqual(thresholdLeaks(text, thresholdKeys), [], name);
  const positive = {
    'a hidden ?? default': 'const t = policy.signals.starvation_wait_min ?? 15;',
    'a hidden || default': 'const t = policy.capacity.warmup_h||24;',
    'a spaced-out hidden default': 'const t = policy.capacity.admin_hold_min  \n  ?? 240;',
    'a default behind closing parens': 'const t = (policy.signals.starvation_wait_min) ?? 15;',
    'a default behind a block comment': 'const t = policy.signals.starvation_wait_min /* min */ || 15;',
    'a signals key read through capacity': 'const t = policy.capacity.starvation_wait_min;',
    'a capacity key read through signals': 'const t = policy.signals.warmup_h;',
    'an env spelling': 'process.env.HUB_STARVATION_WAIT_MIN',
    'an env spelling in a workflow': 'env:\n  HUB_WARMUP_H: 24',
    'bracket access': "p['signals']['away_flag_min']",
    'a copied constant': 'const RETIRE_SUGGEST_ABSENT_DAYS = 14;',
    'a JSON config': '{ "capacity": { "max_window_days": 30 } }',
    'a longer identifier': 'const t = policy.signals.starvation_wait_minutes;',
    'a longer block identifier': 'const t = policy.mysignals.starvation_wait_min;',
    'a different case read': 'const t = policy.Signals.starvation_wait_min;',
    'a partial-case key': 'const t = policy.signals.Starvation_Wait_Min;',
    'an echo field with a literal': 'const method = { warmup_h: 24 };',
    'an echo field of another key': 'const method = { warmup_h: policy.capacity.max_window_days };',
    'a key as a ternary branch': 'const t = ok ? warmup_h : policy.capacity.warmup_h;',
    'an echo field with more expression after the read': 'const method = { warmup_h: policy.capacity.warmup_h * 2 };',
    'an echo field with a property after the read': 'const method = { warmup_h: policy.capacity.warmup_h.foo };',
  };
  for (const [name, text] of Object.entries(positive)) assert.equal(thresholdLeaks(text, thresholdKeys).length, 1, name);
  // An echo field whose read is itself a leak is flagged twice: the field and the read.
  const twice = {
    'an echo field with a hidden default': 'const method = { warmup_h: policy.capacity.warmup_h ?? 24 };',
    'an echo field through the wrong block': 'const method = { warmup_h: policy.signals.warmup_h };',
    'an echo field of a longer block name': 'const method = { warmup_h: policy.mycapacity.warmup_h };',
  };
  for (const [name, text] of Object.entries(twice)) assert.equal(thresholdLeaks(text, thresholdKeys).length, 2, name);
});

test('thresholdLeaks reports file:line key, one entry per occurrence', () => {
  const text = 'const a = 1;\nconst t = policy.signals.starvation_wait_min ?? 15;\nconst u = process.env.HUB_WARMUP_H;\n';
  assert.deepEqual(thresholdLeaks(text, thresholdKeys), [{ line: 2, key: 'starvation_wait_min' }, { line: 3, key: 'warmup_h' }]);
});

test('the scan covers the hub source roots, with only the policy file and its parser exempt', () => {
  assert.ok(sources.length > 20);
  assert.ok(sources.some(({ rel }) => rel === 'tools/hub-api/server.mjs'));
  assert.ok(sources.some(({ rel }) => rel === 'tools/ci/devices.json'), 'json config is scanned too');
  assert.ok(sources.some(({ rel }) => rel === 'mise.toml'), 'the repo mise config is scanned');
  assert.ok(sources.some(({ rel }) => rel.startsWith('.github/workflows/') && rel.endsWith('.yml')), 'workflow YAML is scanned');
  const kick = '.candybars/mobile-deploy-hub-ios-catchup/kick.mjs';
  if (existsSync(join(root, kick))) assert.ok(sources.some(({ rel }) => rel === kick), 'the candybar script is scanned');
  assert.ok(sources.every(({ rel }) => !isTest(rel)), 'test files are out of scope');
  const all = scannedPaths.map(path => relative(root, path).split('\\').join('/'));
  for (const exempt of EXEMPT) assert.ok(all.includes(exempt) && !sources.some(({ rel }) => rel === exempt), `${exempt} exists and is exempt`);
});

test('no hub source mentions a v1c threshold key except through the parsed policy', () => {
  const leaks = sources.flatMap(({ rel, text }) => thresholdLeaks(text, thresholdKeys).map(({ line, key }) => `${rel}:${line} ${key}`));
  assert.deepEqual(leaks, []);
});

test('the freeze allowance is the one served warm-up field path in the contract freeze, and nothing broader', () => {
  const entry = '      "targets[].method.warmup_h",';
  const frozen = `{\n  "shapes": {\n    "Capacity": [\n      "targets[].method.traces",\n${entry}\n      "targets[].method.scenarios"\n    ]\n  }\n}\n`;
  assert.deepEqual(thresholdLeaks(frozen, thresholdKeys), [{ line: 5, key: 'warmup_h' }], 'raw, the entry is a leak');
  assert.deepEqual(thresholdLeaks(withoutFrozenField(FREEZE_FILE, frozen), thresholdKeys), [], 'in the freeze file the entry is allowed');
  assert.equal(withoutFrozenField(FREEZE_FILE, frozen).split('\n').length, frozen.split('\n').length, 'line numbers stay');
  assert.deepEqual(thresholdLeaks(withoutFrozenField('tools/other.json', frozen), thresholdKeys).length, 1, 'the same text in another file is a leak');
  assert.deepEqual(withoutFrozenField('tools/other.json', frozen), frozen);
  const last = '      "targets[].method.warmup_h"';
  assert.deepEqual(thresholdLeaks(withoutFrozenField(FREEZE_FILE, frozen.replace(entry, last)), thresholdKeys), [], 'a last entry has no comma');
  for (const other of ['"targets[].method.max_window_days",', '"targets[].method.warmup_h.x",', '"method.warmup_h",', '"targets[].method.warmup_h", "x",', '"targets[].warmup_h",']) {
    assert.equal(thresholdLeaks(withoutFrozenField(FREEZE_FILE, `[\n      ${other}\n]`), thresholdKeys).length, 1, other);
  }
  assert.equal(thresholdLeaks(withoutFrozenField(FREEZE_FILE, `{ "a": "targets[].method.warmup_h" }`), thresholdKeys).length, 1, 'inline in a value is a leak');
  const real = readFileSync(join(root, FREEZE_FILE), 'utf8');
  assert.equal(real.match(FROZEN_FIELD).length, 1, 'the real freeze holds the entry once');
  assert.deepEqual(thresholdLeaks(withoutFrozenField(FREEZE_FILE, real), thresholdKeys), []);
});
