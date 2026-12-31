// MOBI-7: a bounded, read-only projection of the existing Registry and Claims status.
// No lease, registry writer, broker, discovery, ADB client or emulator provisioner is used here.
import { fork } from 'node:child_process';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { loadDevices } from '../ci/lib/devices.mjs';
import { readRegistry, registryState } from '../registry/store.mjs';
import { loadQaDevices, seed } from '../registry/seed.mjs';
import { viewRecord, viewPools } from '../registry/view.mjs';
import { isAndroidDevice } from '../registry/match.mjs';
import { lockActivity, createContext, hostKey, laneReachability, phonesOf, statusView } from './claims.mjs';
import { DEFAULT_POOL, MAX_POOL, PROFILES, hostPool } from './emulator.mjs';

export const FARM_FORMAT = 1;
export const FARM_TIMEOUT_MS = 6_000;
const safe = error => String(error?.code ?? error?.name ?? 'read-failed').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
const observation = (state = 'unknown', at = null, source = null, error = null, age = null, stale = true) =>
  ({ state, observed_at: at, source, error, age_ms: age, stale });
const emptyStatus = () => ({ phones: [], locks: [], waiters: [], reservations: [], inventory: { adb_servers: [], emulators: [], xvfb: [] }, emulators: [] });
const noExports = env => {
  const clean = { ...env };
  for (const key of Object.keys(clean)) if (/^(ANDROID_|ADB_|HUB_LEASE|HUB_DEVICE$|HUB_DEVICES$|HUB_ADB$|HUB_ADB_SERVER_PORT$|HUB_EMULATOR_POOL$)/.test(key)) delete clean[key];
  for (const key of ['NODE_OPTIONS', 'NODE_PATH']) delete clean[key];
  return clean;
};

// `sources` is an optional hermetic seam; callers never supply an alternative authority in production.
// A timeout returns a degraded result; a source which ignores cancellation is not killed and must be a read-only source.
export async function collectFarmSnapshot({ env = process.env, now = Date.now, sources = {}, timeoutMs = FARM_TIMEOUT_MS, onPartial } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > FARM_TIMEOUT_MS) throw new TypeError(`timeoutMs must be 1..${FARM_TIMEOUT_MS}`);
  const clean = noExports(env);
  const at = new Date(now()).toISOString();
  const errors = [];
  const readErrors = new Map();
  const onReadError = ({ source, lock = null, error }) => {
    const diagnostic = { source, error: safe({ code: error }), ...(lock === null ? {} : { lock }) };
    readErrors.set(JSON.stringify(diagnostic), diagnostic);
  };
  const withError = (source, error) => { errors.push({ source, error: safe(error) }); return null; };
  const regState = sources.registryState ?? registryState;
  const read = sources.readRegistry ?? readRegistry;
  const status = sources.statusView ?? statusView;
  const keyOf = sources.hostKey ?? hostKey;
  const ctxOf = sources.createContext ?? createContext;
  const getFleet = sources.loadFleet ?? (resources => phonesOf(resources));
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const wait = new Promise(resolve => deadline.signal.addEventListener('abort', () => resolve(null), { once: true }));
  try {
    let registry = null;
    try {
      const state = regState(clean);
      registry = read({ env: clean, ...(sources.devices ? { devices: sources.devices } : {}), qaDevices: () => (sources.qaDevices ?? loadQaDevices)({ env: clean }), warn: () => {} });
      if (state !== 'ok') errors.push({ source: 'registry', error: state });
      else if (registry.source === 'seed') errors.push({ source: 'registry', error: registry.unreadable ? 'unreadable' : 'missing' });
      if (registry.unreadable) errors.push({ source: 'registry', error: 'unreadable' });
    } catch (error) { withError('registry', error); }
    let key = null;
    try { key = keyOf({ env: clean }); } catch (error) { withError('host', error); }
    const policy = sources.policy ?? (() => loadPolicy().policy);
    let settings = null;
    try { settings = typeof policy === 'function' ? policy() : policy; } catch (error) { withError('policy', error); }
    let capacity = null;
    let capacityFailed = false;
    try {
      capacity = (sources.hostPool ?? hostPool)(clean, { useEnv: false, registrySize: registry?.pools?.emulator?.size,
        onReadError: ({ error }) => { capacityFailed = true; withError('emulator-pool', { code: error }); } });
      if (capacityFailed) capacity = null;
    } catch (error) { withError('emulator-pool', error); }
    const registryReading = () => {
      const failure = [...errors, ...readErrors.values()].find(error => error.source === 'registry');
      return failure || !registry ? observation('unknown', null, registry?.source ?? 'registry', failure?.error ?? 'unavailable')
        : observation('observed', at, registry.source, null, 0, false);
    };
    const declared = unavailable('pending');
    declared.observed_at = at;
    declared.emulator.capacity.configured = capacity;
    if (registry) {
      declared.registry = { revision: registry.rev ?? null, source: registry.source, resources: registry.resources.map(record => {
        const served = viewRecord(record, { audience: 'service', held: Boolean(record.retired_at || record.seed_missing) });
        return served ? { ...served, availability: { available: false, held: 'unknown', observation: observation('unknown', null, isAndroidDevice(record) ? 'adb' : record.kind === 'ios-lane' ? 'devicectl' : null, 'not-observed') } } : null;
      }).filter(Boolean), pools: settings ? viewPools(registry, settings) : [] };
      declared.sources.registry = registryReading();
    }
    declared.errors = [...errors];
    onPartial?.(declared);
    let farmStatus = null;
    let context = null;
    if (registry && settings && key) {
      try {
        context = ctxOf({ env: clean, now, policy: settings, fleet: getFleet(registry.resources), qaDevices: () => [], ...sources.context });
        const pending = Promise.resolve().then(() => status(key, { audience: 'service', qa_ids: registry.resources.filter(r => r.capabilities?.dedicated_qa === true).map(r => r.id), onReadError }, context))
          .then(value => ({ value }), error => ({ error }));
        const result = await Promise.race([pending, wait]);
        if (result === null) errors.push({ source: 'status', error: 'timeout' });
        else if (result.error) withError('status', result.error);
        else farmStatus = result.value;
      } catch (error) { withError('status', error); }
    } else errors.push({ source: 'status', error: 'prerequisite-unavailable' });
    const qa = [...new Set(registry?.resources?.filter(r => r.capabilities?.dedicated_qa === true).map(r => r.id) ?? [])];
    const redactStatus = value => {
      const copy = structuredClone(value);
      const hide = row => {
        if (!row || !qa.includes(row.resource)) return;
        for (const field of ['serial', 'udid', 'adb_id']) if (field in row) row[field] = null;
        for (const field of ['phone', 'device']) if (row[field] && typeof row[field] === 'object')
          for (const identity of ['serial', 'udid', 'adb_id']) if (identity in row[field]) row[field][identity] = null;
      };
      for (const key of ['phones', 'locks', 'waiters', 'reservations', 'emulators']) for (const row of copy[key] ?? []) hide(row);
      return copy;
    };
    const view = farmStatus ? redactStatus(farmStatus) : emptyStatus();
    if ([...readErrors.values()].some(error => error.source === 'events')) {
      for (const row of view.waiters) row.eta = null;
      for (const row of view.locks) row.expected_end = null;
    }
    if ([...readErrors.values()].some(error => error.source === 'managed-processes')) {
      for (const row of view.emulators) for (const pid of row.pids) if (!pid.alive) pid.alive = null;
    }
    if (farmStatus) {
      const failedPhones = view.phones.filter(row => row.presence === 'no adb server' || row.presence === 'adb did not answer');
      if (failedPhones.length) errors.push({ source: 'adb', error: failedPhones[0].presence === 'no adb server' ? 'no-server' : 'no-answer' });
      else if (key === 'linux' && view.phones.some(row => row.reachability?.state === 'unknown' && row.reachability?.checked_at === null))
        errors.push({ source: 'adb', error: 'not-observed' });
    }
    const records = registry?.resources ?? [];
    let mappedLane = null;
    if (key === 'mac') {
      try { mappedLane = seed(loadDevices(clean), { qaDevices: () => [] }).resources.find(record => record.id === 'ios-lane'); }
      catch (error) { withError('ipad', error); }
    }
    const supportsLane = record => mappedLane && record.kind === mappedLane.kind && record.host === mappedLane.host
      && record.id === mappedLane.id && record.lock === mappedLane.lock
      && record.identity?.udid === mappedLane.identity.udid && record.identity?.model === mappedLane.identity.model;
    let laneReading = null;
    if (farmStatus && key === 'mac' && records.some(supportsLane)) {
      try {
        const pendingLane = Promise.resolve().then(() => (sources.laneReachability ?? laneReachability)(ctxOf({ env: clean, now, policy: settings, ...sources.context })))
          .then(value => ({ value }), error => ({ error }));
        const result = await Promise.race([pendingLane, wait]);
        if (result === null) errors.push({ source: 'ipad', error: 'timeout' });
        else if (result.error) withError('ipad', result.error);
        else laneReading = result.value;
        if (laneReading === 'unknown') errors.push({ source: 'ipad', error: 'not-observed' });
      } catch (error) { withError('ipad', error); }
    }
    const resources = records.map(record => {
      let activity = {};
      if (record.retired_at || record.seed_missing) {
        try { activity = lockActivity(record.lock, { env: clean, now, onReadError }); } catch (error) { withError('locks', error); }
        // Unreadable activity cannot prove a retiring Resource idle/hidden.
        if ([...readErrors.values()].some(error => error.lock === record.lock || (error.source === 'locks' && !error.lock))) activity.held = true;
      }
      const served = viewRecord(record, { audience: 'service', ...activity });
      if (!served) return null;
      const phone = view.phones.find(row => row.lock === record.lock);
      const lane = view.locks.find(row => row.lock === record.lock);
      const reach = phone?.reachability ?? lane?.reachability ?? null;
      const source = isAndroidDevice(record) ? 'adb' : record.kind === 'ios-lane' ? 'devicectl' : null;
      const unsupportedLane = record.kind === 'ios-lane' && key === 'mac' && !supportsLane(record);
      const laneSeen = supportsLane(record) && key === 'mac' && laneReading !== null;
      const failedRead = [...readErrors.values()].find(error => error.lock === record.lock
        || (error.source === 'locks' && !error.lock)
        || (['managed-emulators', 'managed-processes'].includes(error.source) && record.kind === 'emulator-pool')
        || (error.source.startsWith('inventory') && record.kind === 'emulator-pool'));
      const seen = failedRead ? observation('unknown', null, failedRead.source, failedRead.error)
        : unsupportedLane ? observation('unknown', null, source, 'unsupported-identity')
        : laneSeen ? observation(laneReading, laneReading === 'unknown' ? null : new Date(now()).toISOString(), source, laneReading === 'unknown' ? 'not-observed' : null, laneReading === 'unknown' ? null : 0, laneReading === 'unknown')
        : record.kind !== 'ios-lane' && reach && key === record.host && farmStatus ? observation(reach.state, reach.checked_at, source, reach.state === 'unknown' ? 'not-observed' : null, reach.age_ms, reach.stale)
        : observation('unknown', null, source, key !== record.host ? 'other-host-not-observed' : 'not-observed');
      const held = failedRead || unsupportedLane || key !== record.host || !farmStatus || (isAndroidDevice(record) && !phone)
        ? 'unknown' : phone?.held ?? (lane ? lane.kind : view.reservations.some(r => r.lock === record.lock && r.blocking && !r.stale) ? 'reserved' : 'free');
      // A declaration alone is never availability, and stale observations are not current.
      const queued = view.waiters.some(w => !w.stale && (w.lock === record.lock || Object.hasOwn(w.positions ?? {}, record.lock)));
      return { ...served, availability: { available: seen.state === 'reachable' && !seen.stale && held === 'free' && !queued && !view.reservations.some(r => r.lock === record.lock && r.blocking && !r.stale), held, observation: seen } };
    }).filter(Boolean);
    errors.push(...readErrors.values());
    const statusHealthy = farmStatus !== null && readErrors.size === 0;
    const inventoryError = [...readErrors.values()].find(error => error.source.startsWith('inventory') || ['managed-emulators', 'managed-processes'].includes(error.source));
    return {
      format: FARM_FORMAT, observed_at: at, degraded: errors.length > 0, errors,
      registry: { revision: registry?.rev ?? null, source: registry?.source ?? 'unavailable', resources, pools: registry && settings ? viewPools(registry, settings) : [] },
      claims: { leases: view.locks.filter(r => r.kind === 'lease'), holds: view.locks.filter(r => r.kind !== 'lease'), waiters: view.waiters, reservations: view.reservations },
      emulator: { profiles: PROFILES, capacity: { configured: capacity, maximum: MAX_POOL, default: DEFAULT_POOL }, managed: view.emulators,
        running: view.inventory.emulators.map(r => ({ ...r, managed: r.managed === true ? true
          : [...readErrors.values()].some(error => ['inventory-ownership', 'managed-emulators', 'managed-processes'].includes(error.source)) ? null : false })) },
      sources: { status: observation(statusHealthy ? 'observed' : 'unknown', farmStatus ? at : null, 'claims.statusView', statusHealthy ? null : farmStatus ? 'partial-read-failure' : 'unavailable', farmStatus ? 0 : null, !statusHealthy),
        inventory: farmStatus && !inventoryError ? observation('observed', at, 'inventory', null, 0, false)
          : observation('unknown', null, inventoryError?.source ?? 'inventory', inventoryError?.error ?? 'unavailable'),
        registry: registryReading() },
    };
  } finally { clearTimeout(timer); }
}

// The public entrypoint delegates blocking reads to a query-owned supervised process group.
// Function-valued source seams run inline for hermetic tests only; production always uses the child.
export async function readFarmSnapshot(options = {}) {
  const { env = process.env, timeoutMs = FARM_TIMEOUT_MS, sources } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > FARM_TIMEOUT_MS) throw new TypeError(`timeoutMs must be 1..${FARM_TIMEOUT_MS}`);
  if (sources !== undefined) return collectFarmSnapshot(options);
  const deadline = Date.now() + timeoutMs;
  let child;
  let timer;
  let partial = null;
  const failed = error => partial ? { ...partial, degraded: true, errors: [...partial.errors, { source: 'farm-worker', error }], sources: { ...partial.sources, status: observation('unknown', null, 'claims.statusView', error) } } : unavailable(error);
  try {
    const clean = noExports(env);
    child = fork(new URL('./farm-snapshot-supervisor.mjs', import.meta.url), [String(deadline)], {
      env: clean, execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const result = await Promise.race([
      new Promise((resolve, reject) => {
        child.on('message', message => {
          if (message.partial) partial = message.partial;
          else if (message.snapshot) resolve(message.snapshot);
          else if (message.error) reject(Object.assign(new Error('reader failed'), { code: message.error }));
        });
        child.once('error', reject);
        child.once('exit', () => reject(Object.assign(new Error('reader exited without a snapshot'), { code: 'WORKER_EXIT' })));
      }),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); }),
    ]);
    return result === null ? failed('timeout') : result;
  } catch (error) { return failed(safe(error)); }
  finally {
    clearTimeout(timer);
    if (child) {
      // Closing IPC also runs when the caller exits. The unblocked supervisor owns
      // reader-group cleanup; killing the supervisor here could abandon that reader.
      if (child.connected) child.disconnect();
      child.unref();
    }
  }
}

function unavailable(error) {
  return {
    format: FARM_FORMAT, observed_at: new Date().toISOString(), degraded: true,
    errors: [{ source: 'farm-worker', error }],
    registry: { revision: null, source: 'unavailable', resources: [], pools: [] },
    claims: { leases: [], holds: [], waiters: [], reservations: [] },
    emulator: { profiles: PROFILES, capacity: { configured: null, maximum: MAX_POOL, default: DEFAULT_POOL }, managed: [], running: [] },
    sources: { status: observation('unknown', null, 'claims.statusView', error), inventory: observation('unknown', null, 'inventory', error), registry: observation('unknown', null, 'registry', error) },
  };
}
