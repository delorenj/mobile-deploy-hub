// Run only inside an isolated network namespace; the installed subscriber is a separate process.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync, readlinkSync, readdirSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.PROOF_ROOT;
assert(root && process.env.PROOF_ISOLATED === 'yes');
assert.match(process.env.HOSTNET ?? '', /^net:\[\d+\]$/);
assert.notEqual(readlinkSync('/proc/self/ns/net'), process.env.HOSTNET, 'must use a private network namespace');
assert(realpathSync(root).startsWith('/home/delorenj/.hermes/profiles/mobile-deploy-hub-pm/cache/scratch/'));
assert.deepEqual(readdirSync(root).sort(), ['nats-server', 'run.log'], 'use a fresh owned proof directory');
const install = '/home/delorenj/.local/share/mobile-deploy-hub/releases/v1.2.92';
const node = '/home/delorenj/.local/share/mise/installs/node/24.15.0/bin/node';
const bb = '/home/delorenj/code/33GOD/bloodbank/bin/bb-emit';
const verifier = '/home/delorenj/.local/bin/bb';
const { Nats } = await import(pathToFileURL(`${install}/tools/device/lib/nats.mjs`));
const { requestListener } = await import(pathToFileURL(`${install}/tools/hub-api/server.mjs`));
const { ROUTES } = await import(pathToFileURL(`${install}/tools/hub-api/routes.mjs`));
const { loadPolicy } = await import(pathToFileURL(`${install}/tools/ci/lib/policy.mjs`));
const { loadDevices } = await import(pathToFileURL(`${install}/tools/ci/lib/devices.mjs`));
for (const d of ['home/.config/mobile-deploy-hub','locks','state','events','nats']) mkdirSync(join(root,d), {recursive:true});
writeFileSync(join(root,'home/.config/mobile-deploy-hub/host-key'), 'linux\n');
const adb = join(root,'fake-adb');
writeFileSync(adb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$PROOF_ROOT/adb.log"\nif [ "$1" = devices ]; then printf 'List of devices attached\\nFAKE123\\tdevice\\n'; exit 0; fi\nif [ "$1" = -s ] && [ "$2" = FAKE123 ] && [ "$3" = shell ] && [ "$4" = getprop ]; then printf '[ro.product.model]: [Pixel 8]\\n[ro.product.manufacturer]: [Google]\\n[ro.serialno]: [FAKE123]\\n'; exit 0; fi\nexit 3\n`, {mode:0o755});
const emitter = join(root,'bb-emit-wrapper');
writeFileSync(emitter, `#!/bin/sh\n/usr/bin/python3 /home/delorenj/code/33GOD/bloodbank/bin/bb-emit "$@" 2>> "$PROOF_ROOT/emitter-errors.log"\n`, {mode:0o755});
const env = {PATH:'/usr/bin:/bin', HOME:join(root,'home'), TMPDIR:root, USER:'tester', PROOF_ROOT:root, HUB_LOCK_DIR:join(root,'locks'), HUB_EVENT_DIR:join(root,'events'), HUB_ENROLL_STATE_DIR:join(root,'state'), HUB_ADB:adb, HUB_BB_EMIT:emitter, HUB_BB:verifier, BLOODBANK_NATS_URL:'nats://127.0.0.1:4222', HUB_ENROLL_REF:'v1.2.92-proof'};
const children=[];
function child(cmd,args,name) { const p=spawn(cmd,args,{env,stdio:['ignore','pipe','pipe']}); children.push(p); for(const s of [p.stdout,p.stderr]) s.on('data',d=>appendFileSync(join(root,`${name}.log`),d)); return p; }
const pause = ms => new Promise(r=>setTimeout(r,ms));
async function until(fn,label,ms=25000) { const end=Date.now()+ms; let last; while(Date.now()<end) { try { last=await fn(); if(last) return last; } catch(e) { last=e; } await pause(100); } throw new Error(`${label}: timeout: ${last}`); }
let nc,server;
try {
 const broker=child(join(root,'nats-server'),['-js','-a','127.0.0.1','-p','4222','-sd',join(root,'nats')],'broker');
 nc=await until(async()=>Nats.connect('nats://127.0.0.1:4222'),'broker');
 for(const [name,subjects] of [['BLOODBANK_COMMANDS',['bloodbank.cmd.>','bloodbank.rpy.>']],['BLOODBANK_EVENTS',['bloodbank.evt.>']]]) await nc.jsApi(`STREAM.CREATE.${name}`,{name,subjects,storage:'file'});
 const policy=loadPolicy().policy;
 const ctx={env,policy,routes:ROUTES,now:Date.now,hostId:'proof-host',devices:structuredClone(loadDevices({})),qaDevices:()=>[],log:{out:()=>{},err:()=>{}}};
 const listener=requestListener(ctx);
 server=createServer(listener); await new Promise((resolve,reject)=>{server.once('error',reject); server.listen(policy.api.hub_api_port,'127.0.0.1',resolve)});
 const consumer=child(node,[`${install}/tools/device/enroll-consumer.mjs`],'consumer');
 const status=await until(()=>existsSync(join(root,'state/status.json')) && JSON.parse(readFileSync(join(root,'state/status.json'))),'subscriber');
 assert.equal(status.pid,consumer.pid); assert.equal(status.ref,'v1.2.92-proof');
 const log = [];
 async function messages(stream) { const info=await nc.jsApi(`STREAM.INFO.${stream}`); const out=[]; for(let seq=1;seq<=info.state.last_seq;seq++){const r=await nc.jsApi(`STREAM.MSG.GET.${stream}`,{seq}); out.push(JSON.parse(Buffer.from(r.message.data,'base64')));} return out; }
 async function result(id,state){ return until(async()=> (await messages('BLOODBANK_COMMANDS')).find(x=>x.kind==='reply' && x.causationid===id && x.data.state===state),`${id} ${state}`); }
 function emit(data,correlation,commandId){const args=[bb,'--type','bloodbank.project.device.enroll','--kind','command','--data',JSON.stringify(data),'--correlation',correlation,'--command-id',commandId,'--strict','--ack','--print-ids']; const check=spawnSync('/usr/bin/python3',[...args.filter(x=>x!=='--ack'&&x!=='--strict'),'--check'],{env,encoding:'utf8',timeout:30000}); assert.equal(check.status,0,check.stderr); const r=spawnSync('/usr/bin/python3',args,{env,encoding:'utf8',timeout:30000}); assert.equal(r.status,0,r.stderr); log.push({commandId,correlation,check:check.stdout,publication:r.stdout}); }
 const data={platform:'android',device_name:'proof-phone',model:'Pixel 8',serial:'FAKE123',requested_by:'proof'};
 const correlation=randomUUID(), first=randomUUID(); emit(data,correlation,first);
 const ok=await result(first,'confirmed'); assert.equal(ok.data.device_id,'res-proof-phone');
 const pending=await result(first,'pending'); assert.equal(pending.correlationid,correlation);
 const replay=randomUUID(); emit(data,correlation,replay); const again=await result(replay,'confirmed'); assert.equal(again.data.device_id,ok.data.device_id);
 const original=(await messages('BLOODBANK_COMMANDS')).find(x=>x.kind==='command' && x.command_id===first);
 const badId=randomUUID(), corrected=randomUUID(), correctedCorr=randomUUID();
 const invalid={...original,id:badId,command_id:badId,correlationid:correctedCorr,data:{...data,unexpected:'refused'}};
 const refusal=spawnSync('/usr/bin/python3',[verifier,'verify-envelope','--schema'],{env,input:JSON.stringify(invalid),encoding:'utf8',timeout:30000}); assert.equal(refusal.status,1,refusal.stdout+refusal.stderr);
 const puback=await nc.request('bloodbank.cmd.project.device.enroll',invalid); assert.equal(JSON.parse(puback.data).stream,'BLOODBANK_COMMANDS');
 const badReply=await result(badId,'failed'); assert.equal(badReply.data.error.code,'invalid_request');
 emit(data,correctedCorr,corrected); const correctedReply=await result(corrected,'confirmed'); assert.equal(correctedReply.data.device_id,ok.data.device_id);
 log.push({commandId:badId,correlation:correctedCorr,publication:'raw malformed envelope: private JetStream PubAck',check:refusal.stdout});
 const mismatch=randomUUID(), mismatchCorr=randomUUID(); emit({...data,device_name:'proof-mismatch',model:'Pixel 7'},mismatchCorr,mismatch); const failed=await result(mismatch,'failed'); assert.equal(failed.data.error.code,'identity_mismatch');
 const ios=randomUUID(),iosCorr=randomUUID(); const before=readFileSync(join(root,'adb.log'),'utf8'); emit({platform:'ios',device_name:'proof-ipad',model:'iPad',udid:'FAKE-UDID',requested_by:'proof'},iosCorr,ios); const unavailable=await result(ios,'unavailable'); assert.equal(unavailable.data.error.code,'platform_unavailable'); assert.equal(readFileSync(join(root,'adb.log'),'utf8'),before);
 const facts=await messages('BLOODBANK_EVENTS'); for(const type of ['enrolled','verified']) assert(facts.some(x=>x.type===`bloodbank.project.device.${type}` && x.correlationid===correlation && x.causationid===first)); assert(facts.some(x=>x.type==='bloodbank.project.device.mismatch' && x.correlationid===mismatchCorr && x.causationid===mismatch));
 const registry=JSON.parse(readFileSync(join(root,'locks/registry.json'))); assert.equal(registry.resources.filter(x=>x.name==='proof-phone').length,1); assert.equal(registry.resources.filter(x=>x.name==='proof-mismatch').length,0);
 const replies=(await messages('BLOODBANK_COMMANDS')).filter(x=>x.kind==='reply');
 for(const x of [...facts,...replies]) {
  const check=spawnSync('/usr/bin/python3',[verifier,'verify-envelope','--schema'],{env,input:JSON.stringify(x),encoding:'utf8',timeout:30000}); assert.equal(check.status,0,check.stdout+check.stderr);
  const args=[bb,'--type',x.type,'--kind',x.kind,'--data',JSON.stringify(x.data),'--source',x.source,'--producer',x.producer,'--service',x.service,'--correlation',x.correlationid,'--causation',x.causationid,'--check','--print-ids'];
  if(x.kind==='event') args.push('--id',x.id);
  const emitCheck=spawnSync('/usr/bin/python3',args,{env,encoding:'utf8',timeout:30000}); assert.equal(emitCheck.status,0,emitCheck.stdout+emitCheck.stderr);
 }
 writeFileSync(join(root,'evidence.json'),JSON.stringify({status,broker_pid:broker.pid,commands:log,replies,facts,registry,verifier:'bb verify-envelope --schema passed for every captured fact and reply',fake_adb:true},null,2));
 console.log(JSON.stringify({result:'PASS',root,consumer_pid:consumer.pid,broker_pid:broker.pid,commands:log.map(x=>({id:x.commandId,correlation:x.correlation})),replies:replies.map(x=>({causation:x.causationid,state:x.data.state})),facts:facts.map(x=>({type:x.type,causation:x.causationid})),rows:registry.resources.filter(x=>x.name==='proof-phone').length},null,2));
} finally { if(nc) nc.close(); if(server) await new Promise(r=>server.close(r)); for(const p of children) p.kill('SIGTERM'); await Promise.all(children.map(p=>new Promise(r=>{if(p.exitCode!==null || p.signalCode!==null) r(); else {p.once('exit',r); setTimeout(()=>{p.kill('SIGKILL');r()},3000).unref();}}))); }
