#!/usr/bin/env node
// Pairs one Android phone with this host's adb over Wireless debugging (MOBI-82): the adapter program of Bloodbank's ephemeral
// secret ingress for `bloodbank.project.device.pair`. Bloodbank's services/ephemeral-ingress/service.py takes the six-digit code
// from the caller and runs this once per question or effect:
//
//   pair-adapter.mjs authorize   exit 0: that pairing dialog is open there, 1: it is not
//   pair-adapter.mjs perform     exit 0: paired
//
// Standard input is one JSON line {scope, settings: {adb_port}, ...}, then for `perform` the code. Any other exit code is a failure.
// Handle, journal and replies are Bloodbank's; see docs/mobi8-device-enrollment.md. It asks the adb server over its socket and never
// runs the adb client, so the code is in no argv and no adb server starts inside the service. It prints nothing: the wire's own
// errors quote their request, and this request holds the code.
import { setTimeout as sleep } from 'node:timers/promises';
import { isEntry } from '../ci/lib/entry.mjs';
import { createAdbWire } from './adb-wire.mjs';

const CONNECT_MS = 10_000; // adb connects to a phone it has just paired by itself
const LISTED_MS = 3_000; // within the 5 seconds Bloodbank gives `authorize`

// The pairing dialog is open on that phone, at that endpoint, as adb itself lists it. Two listings are neither. Any tool may restart
// the shared adb server: it then refuses connections for a second and hears the phone a moment later, so only a lasting absence counts.
export async function authorize(wire, { resource, parameters }, { listedMs = LISTED_MS } = {}) {
  const deadline = Date.now() + listedMs;
  for (;;) {
    const services = await wire.mdnsServices().catch(error => { if (Date.now() >= deadline) throw error; return []; });
    const listed = services.filter(each => each.name === resource.id && /^_adb-tls-pairing\._tcp\.?$/.test(each.type));
    if (listed.length > 0) return listed.length === 1 && listed[0].endpoint === `${parameters.address}:${parameters.port}`;
    if (Date.now() >= deadline) return false;
    await sleep(250);
  }
}

const connected = async (wire, name) => (await wire.devices()).some(each => each.id === `${name}._adb-tls-connect._tcp` && each.state === 'device');

async function appears(wire, name, connectMs) {
  const deadline = Date.now() + connectMs;
  for (;;) {
    if (await connected(wire, name).catch(() => false)) return true;
    if (Date.now() > deadline) return false;
    await sleep(250);
  }
}

// True once that phone is paired. Anything else is a failure, and the caller hears that the outcome is uncertain.
export async function perform(wire, { resource, parameters }, code, { connectMs = CONNECT_MS } = {}) {
  if (!/^[0-9]{6}$/.test(code)) return false;
  const name = resource.id;
  const before = await connected(wire, name);
  const answer = await wire.pair(code, `${parameters.address}:${parameters.port}`).catch(() => null); // the pairing may have gone on without us
  if (answer !== null && !(answer.startsWith('Successfully paired to ') && answer.endsWith(` [guid=${name}]`))) return false;
  // After a success this only spares the enrollment that follows a phone that is still connecting.
  const arrived = await appears(wire, name, connectMs);
  return answer !== null || (!before && arrived);
}

async function main(step) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = Buffer.concat(chunks);
  const line = input.indexOf('\n');
  const { scope, settings } = JSON.parse(input.subarray(0, line).toString('utf8'));
  const wire = createAdbWire(settings.adb_port);
  if (step === 'authorize') return await authorize(wire, scope) ? 0 : 1;
  if (step === 'perform') return await perform(wire, scope, input.subarray(line + 1).toString('latin1')) ? 0 : 1;
  return 2;
}

if (isEntry(import.meta.url)) process.exitCode = await main(process.argv[2]).catch(() => 2);
