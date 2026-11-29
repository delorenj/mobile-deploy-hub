// The hub's health probe (Epic 13, AD-68, AD-26, AD-23): a one-shot CLI that reads the Hub API's own answers (`GET /health`, then `GET /status`,
// both through hub-client's `call()`) and writes them as Prometheus gauges into a node-exporter textfile. Nothing else is read: no ssh to the
// Mac, no Event Log, no registry file. The hub service writes no metrics file and opens no port (AD-68); this probe is the only writer, and
// whoever schedules it (a Candybar job, Story 13.2) owns the clock: the probe has no timer of its own.
//
// Belsky level: the probe serves every spoke host (each HOST_KEYS entry other than the serving host), so a second spoke host gets its series
// with no change here. Labels stay bounded: `service` is `hub-api`, `host` a HOST_KEYS member and `kind` one of four words; an id, a holder, a
// run or a request never becomes a label.
//
// The Hub API being down is an answer, not a failure: the probe writes `up 0` and the timestamp (no fabricated peer or signal samples) and exits 0.
// The alerting decision belongs to Prometheus. A failed write is the probe's own failure: `HUB_PROBE_FAILED` on stderr, exit 1.
import * as nodeFs from 'node:fs';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { HOST_KEYS, call } from '../hub-client.mjs';

export const TEXTFILE_NAME = 'mobile-deploy-hub.prom';
// Not ending in `.prom`: node-exporter's textfile collector must never read a half-written file.
export const TMP_NAME = '.mobile-deploy-hub.prom.tmp';
export const DEFAULT_DIR = join(homedir(), '.local/state/node-exporter-textfile');
export const USAGE = 'usage: health-probe.mjs [textfile-dir]\n';
export const KINDS = Object.freeze(['starving', 'pending', 'away', 'retire']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (object, key) => isObject(object) && Object.hasOwn(object, key);
// An ISO time string as ms since the epoch, or NaN for anything else (a number or null never parses).
const parsed = value => (typeof value === 'string' ? Date.parse(value) : Number.NaN);

// The serving host: the first key of `hosts` (the Hub API lists its own view first), else `linux`. A key that is no host key never becomes a label.
const servingHost = status => {
  const first = isObject(status?.hosts) ? Object.keys(status.hosts)[0] : undefined;
  return HOST_KEYS.includes(first) ? first : 'linux';
};

// `kind` -> the key of the entry's absolute time; `pending` has none (every open delivery counts).
const TIME_KEY = Object.freeze({ starving: 'starving_at', away: 'flag_at', retire: 'suggest_at' });

function signalCounts(status, now) {
  const serving = servingHost(status);
  const counts = Object.fromEntries(HOST_KEYS.map(host => [host, Object.fromEntries(KINDS.map(kind => [kind, 0]))]));
  for (const kind of KINDS) {
    const list = status?.signals?.[kind];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (kind !== 'pending' && !(parsed(entry?.[TIME_KEY[kind]]) <= now)) continue;
      const host = HOST_KEYS.includes(entry?.host) ? entry.host : serving;
      counts[host][kind] += 1;
    }
  }
  return counts;
}

const family = (name, help, samples) => (samples.length === 0 ? [] : [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...samples]);

// The exposition text (pure): `status` is the `/status` body (read only when `up`), `up` whether the API answered, `now` the probe's clock in ms.
export function metricsText({ status, up, now }) {
  const lines = [
    ...family('mobile_deploy_hub_service_up', '1 when the Hub API answered /health and /status.', [`mobile_deploy_hub_service_up{service="hub-api"} ${up ? 1 : 0}`]),
    ...family('mobile_deploy_hub_probe_timestamp_seconds', "The probe's own clock when it wrote this file, in seconds since the epoch.", [`mobile_deploy_hub_probe_timestamp_seconds ${now / 1000}`]),
  ];
  if (up) {
    const serving = servingHost(status);
    const spokes = HOST_KEYS.filter(host => host !== serving);
    const stale = isObject(status?.stale) ? status.stale : {};
    const ages = [];
    const unreachable = [];
    for (const host of spokes) {
      if (!has(stale, host)) {
        ages.push(`mobile_deploy_hub_peer_view_age_seconds{host="${host}"} 0`);
        unreachable.push(`mobile_deploy_hub_peer_unreachable{host="${host}"} 0`);
        continue;
      }
      const since = parsed(stale[host]?.since);
      if (!Number.isNaN(since)) ages.push(`mobile_deploy_hub_peer_view_age_seconds{host="${host}"} ${(now - since) / 1000}`);
      const mark = stale[host]?.unreachable;
      unreachable.push(`mobile_deploy_hub_peer_unreachable{host="${host}"} ${mark !== null && mark !== undefined ? 1 : 0}`);
    }
    const counts = signalCounts(status, now);
    const signals = HOST_KEYS.flatMap(host => KINDS.map(kind => `mobile_deploy_hub_signals{host="${host}",kind="${kind}"} ${counts[host][kind]}`));
    lines.push(
      ...family('mobile_deploy_hub_peer_view_age_seconds', "Seconds since the Hub API received a spoke host's pushed view (0 when the view is current).", ages),
      ...family('mobile_deploy_hub_peer_unreachable', '1 while the Hub API holds the spoke host marked unreachable.', unreachable),
      ...family('mobile_deploy_hub_signals', "Entries of /status.signals due at the probe's clock, by host and kind (pending counts every open delivery).", signals),
    );
  }
  return `${lines.join('\n')}\n`;
}

// `main(argv, {policy, fetchImpl, now, fs, log, stderr, dir})` -> the exit code. `log(line)` takes a stdout line, `stderr.write(text)` the rest.
export async function main(argv = [], seams = {}) {
  const err = seams.stderr ?? process.stderr;
  const log = seams.log ?? (line => process.stdout.write(`${line}\n`));
  if (argv.length > 1 || argv.some(arg => String(arg).startsWith('-'))) {
    err.write(USAGE);
    return 2;
  }
  const fs = seams.fs ?? nodeFs;
  const dir = argv[0] ?? seams.dir ?? DEFAULT_DIR;
  let policy;
  try { policy = seams.policy ?? loadPolicy().policy; } catch (error) {
    err.write(`HUB_PROBE_FAILED ${error?.code ?? error?.message ?? error}\n`);
    return 1;
  }
  let status;
  let up = false;
  try {
    const answer = await call({ path: '/status' }, { policy, fetchImpl: seams.fetchImpl });
    if (answer.status >= 200 && answer.status < 300 && isObject(answer.body) && answer.body.format === 1) { status = answer.body; up = true; }
  } catch { /* the Hub API not answering is `up 0`, not a probe failure */ }
  const now = (seams.now ?? Date.now)();
  const tmp = join(dir, TMP_NAME);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, metricsText({ status, up, now }));
    // node-exporter reads as `nobody`: the umask must not narrow the mode.
    fs.chmodSync(tmp, 0o644);
    fs.renameSync(tmp, join(dir, TEXTFILE_NAME));
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to remove */ }
    err.write(`HUB_PROBE_FAILED ${error?.code ?? error?.message ?? error}\n`);
    return 1;
  }
  log(`HUB_PROBE service=hub-api up=${up ? 1 : 0}`);
  return 0;
}

let entry = null;
try { entry = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : null; } catch { /* not run as a file */ }
if (entry === import.meta.url) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
