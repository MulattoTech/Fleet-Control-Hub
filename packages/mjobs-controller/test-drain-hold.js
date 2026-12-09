'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const {MasterControls}=require('./master-controls');
const {RunAdapter}=require('./run-adapter');
const {StartupAdapter}=require('./startup-adapter');
const {RestoreFleet}=require('./restore-fleet');
const {controllerStopped}=require('./runtime-health');
const GENERATION='12345678-1234-4234-8234-123456789abc';
const source=fs.readFileSync(path.join(__dirname,'server.js'),'utf8');
function extract(start,end){
 const a=source.indexOf(start),b=source.indexOf(end,a);
 assert.ok(a>=0&&b>a,'Exact server function boundary must remain reviewable');
 return source.slice(a,b);
}
function transform(session){
 const context={getClass:()=>'',operationalDetails:()=>({}),sustain:null,controllerStopped};
 vm.runInNewContext(extract('function transform(','\nfunction emergencyOfflineSnapshot(')+'\nthis.result=transform;',context);
 return context.result(session,{pairs:[]});
}
function fixture(t,{state=null,raw=null,sessions=[]}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'fleet-drain-hold-test-'));
 const file=path.join(root,'drain-state.json');
 fs.writeFileSync(path.join(root,'emergency-latch.json'),JSON.stringify({enabled:false}));
 if(raw!==null)fs.writeFileSync(file,raw);
 else if(state)fs.writeFileSync(file,JSON.stringify(state));
 const calls=[],audits=[],controllers=[];
 const dispatcher=()=>({config:{enabled:false},enable(enabled){this.config.enabled=enabled;calls.push(['dispatch',enabled]);}});
 const sustain=dispatcher(),turbo=dispatcher();
 const getState=async()=>({sessions});
 function create(){
  const master=new MasterControls({root,sustain,turbo,projectId:'mjobs',autoschedule:false,
   audit:(event,data)=>audits.push({event,data}),getState,getAllSessions:async()=>[],
   command:async args=>{calls.push(['command',args]);return '{}';}});
  controllers.push(master);return master;
 }
 const master=create();
 t.after(()=>{for(const m of controllers)m.stopDrainTimer();fs.rmSync(root,{recursive:true,force:true});});
 return {root,file,master,create,calls,audits,sessions,sustain,turbo};
}
function held(overrides={}){
 return {enabled:true,phase:'draining',generation:GENERATION,startedAt:'2026-12-01T00:00:00Z',
  completedAt:null,processed:{},errors:[],counts:null,lastCheck:null,...overrides};
}
function chat(overrides={}){
 return {id:'mjobs-1',projectId:'mjobs',kind:'orchestrator',mode:'chat',
  activity:{state:'active'},controllerVerified:false,controllerState:'unknown',...overrides};
}
for(const controllerState of ['unknown','unavailable','starting','unexpected',null]){
 test('unverified Chat '+controllerState+' never becomes exited or completes drain',async t=>{
  const observed=transform(chat({controllerState}));
  assert.equal(observed.activity,'unknown');
  const f=fixture(t,{state:held(),sessions:[observed]});await f.master.drainTick();
  assert.equal(f.master.drainState.enabled,true);assert.notEqual(f.master.drainState.phase,'completed');
  assert.equal(f.master.drainState.counts.exited,0);assert.equal(f.master.drainState.counts.other,1);
  assert.equal(f.calls.filter(x=>x[0]==='command').length,0);
 });
}
test('verified stopped Chat is a positive local exit; busy controller is never idle',()=>{
 assert.equal(transform(chat({controllerVerified:true,controllerState:'stopped'})).activity,'exited');
 const busy=transform(chat({controllerVerified:true,controllerState:'busy',activity:{state:'idle'}}));
 assert.equal(busy.busy,true);assert.equal(busy.isIdle,false);
});
test('quiet completion remains held through restart without repeated exits',async t=>{
 const f=fixture(t,{state:held(),sessions:[transform(chat({controllerVerified:true,controllerState:'stopped'}))]});
 await f.master.drainTick();
 assert.equal(f.master.drainState.phase,'completed');assert.equal(f.master.drainState.enabled,true);
 const count=f.calls.length,restarted=f.create();await restarted.drainTick();
 assert.equal(restarted.drainState.enabled,true);assert.equal(restarted.drainState.generation,GENERATION);
 assert.equal(restarted.drainTimer,null);assert.equal(f.calls.length,count);
});
test('legacy completed record stays held with a stable observed release token',t=>{
 const f=fixture(t,{state:held({enabled:false,phase:'completed',generation:undefined})});
 const first=f.master.status().drain;
 assert.equal(first.enabled,true);assert.equal(typeof first.generation,'string');assert.ok(first.generation.length>=16);
 assert.equal(f.create().status().drain.generation,first.generation);
 assert.throws(()=>f.master.cancelDrain({}),/generation|unverified/i);
 const released=f.master.cancelDrain({generation:first.generation});
 assert.equal(released.drain.enabled,false);assert.equal(released.dispatch.sustainedEnabled,false);
 assert.equal(released.dispatch.turboEnabled,false);
 assert.equal(f.calls.filter(x=>x[0]==='command').length,0);
});
for(const raw of ['{','null','{"enabled":"false","phase":"completed"}','{"enabled":false,"phase":"unrecognized"}']){
 test('malformed durable drain remains held and prior bytes stay intact '+raw, t=>{
  const f=fixture(t,{raw});assert.equal(f.master.drainState.enabled,true);
  assert.throws(()=>f.master.cancelDrain({generation:GENERATION}),/unverified|unavailable|generation/i);
  assert.equal(fs.readFileSync(f.file,'utf8'),raw);assert.equal(f.master.drainState.enabled,true);
 });
}
test('hold is durably established before awaiting snapshot capture',async t=>{
 const f=fixture(t);let release;
 f.master.restore.captureSnapshot=()=>new Promise(resolve=>{release=resolve;});
 const action=f.master.drain();
 try{
  assert.equal(f.master.drainState.enabled,true);
  assert.equal(JSON.parse(fs.readFileSync(f.file,'utf8')).enabled,true);
 }finally{release?.();await action;await new Promise(resolve=>setImmediate(resolve));}
});
test('missing state after an established hold fails closed on restart',async t=>{
 const f=fixture(t);await f.master.drain();await new Promise(resolve=>setImmediate(resolve));
 fs.renameSync(f.file,f.file+'.preserved');
 const restarted=f.create();assert.equal(restarted.drainState.enabled,true);
 assert.throws(()=>restarted.cancelDrain({generation:GENERATION}),/unverified|unavailable|generation/i);
});
test('stale release cannot clear a newer durable hold and changes no dispatch flags',t=>{
 const f=fixture(t,{state:held()});const newer=held({generation:'abcdef12-1234-4234-8234-123456789abc'});
 fs.writeFileSync(f.file,JSON.stringify(newer));
 const before=fs.readFileSync(f.file);
 assert.throws(()=>f.master.cancelDrain({generation:GENERATION}),/generation|changed/i);
 assert.deepEqual(fs.readFileSync(f.file),before);assert.equal(f.master.drainState.enabled,true);
 assert.equal(f.sustain.config.enabled,false);assert.equal(f.turbo.config.enabled,false);
});
test('explicit release under emergency preserves the independent latch and never starts work',t=>{
 const f=fixture(t,{state:held({phase:'completed'})});
 const latch=path.join(f.root,'emergency-latch.json');fs.writeFileSync(latch,'{"enabled":true,"marker":"preserve"}');
 const before=fs.readFileSync(latch);
 const result=f.master.cancelDrain({generation:GENERATION});
 assert.equal(result.drain.enabled,false);assert.equal(result.emergency.latched,true);
 assert.deepEqual(fs.readFileSync(latch),before);
 assert.equal(f.calls.some(x=>x[0]==='command'||x[0]==='dispatch'&&x[1]===true),false);
});
test('emergency retains the existing hold without executing a watchdog',async t=>{
 const f=fixture(t,{state:held()});f.master.ensureWatchdog=()=>true;
 f.master.restore.captureSnapshot=async()=>null;
 const result=await f.master.emergency();
 assert.equal(result.drain.enabled,true);assert.equal(result.drain.generation,GENERATION);
 assert.equal(result.emergency.latched,true);
});
test('offline or malformed observations cannot claim quiet completion',async t=>{
 for(const snapshot of [{offline:true,sessions:[]},{},null]){
  const f=fixture(t,{state:held()});f.master.getState=async()=>snapshot;
  await assert.rejects(f.master.drainTick(),/unavailable|unverified|snapshot/i);
  assert.equal(f.master.drainState.enabled,true);assert.notEqual(f.master.drainState.phase,'completed');
 }
});
function runFixture(){
 const effects=[],master={drainState:held(),locked:()=>false,restore:{state:{},running:false},
  sustain:{config:{enabled:false}},turbo:{config:{enabled:false},enable:x=>effects.push(['enable',x])},
  disableAutomaticDispatch:()=>effects.push(['pause']),cancelDrain:()=>{effects.push(['release']);master.drainState.enabled=false;}};
 const adapter=new RunAdapter({master,startup:{status:()=>({revision:'legacy',phase:'idle'})},
  quota:{status:()=>({fresh:true}),prepareForStart:()=>effects.push(['quota']),dispatchBlockReason:()=>null},
  busy:()=>false,launcher:{launch:async()=>effects.push(['launch']),reconcile:()=>({})},
  command:async()=>effects.push(['command'])});
 return {master,adapter,effects};
}
test('Run preparation refuses a held generation before implicit release or other effects',async()=>{
 const f=runFixture();
 await assert.rejects(f.adapter.prepare(()=>{}),/wind-down|drain/i);
 assert.deepEqual(f.effects,[]);assert.equal(f.master.drainState.enabled,true);
 assert.match(f.adapter.deps().blockReason({prepared:false}),/wind-down|drain/i);
 assert.match(f.adapter.deps().blockReason({prepared:true}),/wind-down|drain/i);
});
test('Run direct enable rechecks a hold acquired during async inspection',async()=>{
 const f=runFixture();f.master.drainState.enabled=false;
 f.adapter.inspect=async()=>{f.master.drainState.enabled=true;return {ready:true};};
 await assert.rejects(f.adapter.deps().enable(()=>{}),/wind-down|drain/i);
 assert.deepEqual(f.effects,[]);
});
test('Startup mutation and manual Restore refuse the hold before other side effects',async t=>{
 const f=fixture(t,{state:held()});
 const adapter=Object.create(StartupAdapter.prototype);adapter.master=f.master;
 adapter.check=()=>{};adapter.safety=()=>{assert.fail('Held Startup must stop before quota or emergency changes');};
 assert.throws(()=>adapter.safeForMutation({}),/wind-down|drain/i);
 f.master.restore.start=()=>assert.fail('Held restore may not start');
 await assert.rejects(f.master.restoreStart(),/wind-down|drain/i);
 assert.equal(f.master.drainState.enabled,true);
});
test('Restore engine does not record a new operation when its admission callback blocks',()=>{
 const restore=Object.create(RestoreFleet.prototype);
 Object.assign(restore,{reviewCompleting:false,state:{active:false},running:false,
  locked:()=>false,startBlockReason:()=> 'Graceful wind-down is active',
  getSnapshot:()=>assert.fail('Held restore must stop before snapshot mutation')});
 assert.throws(()=>restore.start(),/wind-down/);
});
test('Restore default launcher checks its admission callback before inspecting or executing native files',async()=>{
 const restore=Object.create(RestoreFleet.prototype);
 restore.startBlockReason=()=> 'Graceful wind-down is active';restore.locked=()=>false;
 await assert.rejects(restore.defaultLaunchAO(),/wind-down/);
});
const heldDenied=[
 '/api/run/start','/api/startup','/api/orchestrator/open','/api/master/restore',
 '/api/master/restore/complete-reviewed','/api/master/rearm','/api/nudge','/api/replace',
 '/api/retire','/api/agent-plan','/api/agent-plan/apply','/api/find-work','/api/find-work/all',
 '/api/turbo/toggle','/api/turbo/config','/api/turbo/run','/api/turbo/all-hands',
 '/api/sustain/toggle','/api/sustain/config','/api/sustain/tick','/api/sustain/approve-issue',
 '/api/sustain/complete-issue','/api/sustain/approve-documentation','/api/sustain/approve-review',
 '/api/sustain/assess-review','/api/roster','/api/quota/config','/api/quota/arm','/api/quota/disarm',
 '/api/master/unknown','/api/startup/unknown',
];
test('held router rejects every nonallowlisted POST before body reads or mutation',async()=>{
 for(const route of heldDenied){
  const effects=[],context={port:8787,master:{locked:()=>false,drainState:held()},currentRun:null,
   json:(_res,status,body)=>({status,body}),body:async()=>{effects.push('body');throw Error('Unexpected body read');}};
  vm.runInNewContext(extract('async function main(req,res){','\nif(!fs.existsSync(AO))')+'\nthis.main=main;',context);
  const result=await context.main({method:'POST',url:route,headers:{host:'127.0.0.1:8787'}},{});
  assert.equal(result.status,423,route);assert.deepEqual(effects,[]);
 }
});

function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
function idle(overrides={}){return {id:'mjobs-2',projectId:'mjobs',kind:'worker',mode:'tui',createdAt:'2026-12-01T00:00:00Z',terminalGeneration:'runtime-generation-001',activity:'idle',isIdle:true,busy:false,...overrides};}
for(const replacement of [
 held({generation:'abcdef12-1234-4234-8234-123456789abc'}),
 held({enabled:false,phase:'paused'}),
 '{'
]){
 test('pending observation cannot overwrite or act after durable hold revision '+JSON.stringify(replacement),async t=>{
  const f=fixture(t,{state:held()}),wait=deferred();
  f.master.getState=()=>wait.promise;const action=f.master.drainTick();
  const bytes=typeof replacement==='string'?replacement:JSON.stringify(replacement);
  fs.writeFileSync(f.file,bytes);wait.resolve({sessions:[idle()]});await action;
  assert.equal(f.calls.some(x=>x[0]==='command'),false);
  assert.equal(fs.readFileSync(f.file,'utf8'),bytes);
 });
}
test('late native acknowledgement preserves newer durable generation and records the old result',async t=>{
 const f=fixture(t,{state:held(),sessions:[idle()]}),wait=deferred(),entered=deferred();
 f.master.command=async()=>{entered.resolve();return wait.promise;};
 const action=f.master.drainTick();await entered.promise;
 const pending=JSON.parse(fs.readFileSync(f.file,'utf8'));
 const newer=JSON.stringify(held({generation:'abcdef12-1234-4234-8234-123456789abc'}));
 fs.writeFileSync(f.file,newer);wait.resolve('{}');await action;
 assert.equal(pending.inflight?.['mjobs-2']?.generation,GENERATION,'Durable pending identity must precede native exit');
 assert.equal(fs.readFileSync(f.file,'utf8'),newer);
 assert.ok(f.audits.some(x=>x.event==='master_drain_exit'&&x.data.generation===GENERATION));
});
test('explicit release is refused while an observation or native exit is in flight',async t=>{
 const f=fixture(t,{state:held(),sessions:[idle()]}),wait=deferred(),entered=deferred();
 f.master.command=async()=>{entered.resolve();return wait.promise;};
 const action=f.master.drainTick();await entered.promise;
 try{
  assert.equal(f.master.status().drain.releaseBlocked,true);
  assert.throws(()=>f.master.cancelDrain({generation:GENERATION}),/in.flight|pending|finishing/i);
  assert.equal(JSON.parse(fs.readFileSync(f.file,'utf8')).enabled,true);
 }finally{wait.resolve('{}');await action;}
 const out=f.master.cancelDrain({generation:GENERATION});
 assert.equal(out.drain.enabled,false);
 assert.equal(f.calls.some(x=>x[0]==='dispatch'&&x[1]===true),false);
});
test('a restarted unresolved native exit is retained without replay or release',async t=>{
 const pending={id:'mjobs-2',generation:GENERATION,operation:'exit-agent',requestId:'exit-request-001'};
 const f=fixture(t,{state:held({inflight:{'mjobs-2':pending}}),sessions:[idle()]});
 await f.master.drainTick();
 assert.equal(f.calls.some(x=>x[0]==='command'),false);
 assert.throws(()=>f.master.cancelDrain({generation:GENERATION}),/in.flight|pending|unverified/i);
 assert.deepEqual(JSON.parse(fs.readFileSync(f.file,'utf8')).inflight['mjobs-2'],pending);
});
test('unknown native submission remains durable and cannot be treated as safe to retry',async t=>{
 const f=fixture(t,{state:held(),sessions:[idle()]});let submitted=0;
 f.master.command=async()=>{submitted++;throw Object.assign(Error('transport response lost'),{nativeSubmitted:true});};
 await f.master.drainTick();await f.master.drainTick();
 assert.equal(submitted,1);
 assert.equal(JSON.parse(fs.readFileSync(f.file,'utf8')).inflight['mjobs-2'].uncertain,true);
 assert.throws(()=>f.master.cancelDrain({generation:GENERATION}),/in.flight|pending|unverified/i);
});
test('a later drain handles the same resumed session and preserves the prior generation history',async t=>{
 const prior={at:'2026-12-01T01:00:00Z',result:'exited',generation:GENERATION};
 const f=fixture(t,{state:held({phase:'completed',processed:{'mjobs-2':prior}}),sessions:[idle()]});
 f.master.cancelDrain({generation:GENERATION});
 await f.master.drain();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.calls.filter(x=>x[0]==='command'&&x[1][1]==='exit-agent').length,1);
 const state=JSON.parse(fs.readFileSync(f.file,'utf8'));
 assert.notEqual(state.generation,GENERATION);
 assert.ok(state.history.some(x=>x.generation===GENERATION&&x.processed['mjobs-2'].result==='exited'));
});
test('foreign project sessions are never native drain targets or quiet evidence',async t=>{
 const f=fixture(t,{state:held(),sessions:[idle({projectId:'baby',id:'baby-1'}),idle({projectId:'other',id:'other-1'})]});
 await f.master.drainTick();
 assert.equal(f.calls.some(x=>x[0]==='command'),false);
 assert.equal(f.master.drainState.counts.total,0);
});
test('a slow POST body cannot admit a newly held action',async()=>{
 const master={drainState:{enabled:false},drainBlockReason(){return this.drainState.enabled?'Graceful wind-down hold is active':null;}};
 const context={Buffer,master,startup:{status:()=>({active:false})}};
 vm.runInNewContext(extract('async function body(req){','\nfunction checkWrite(')+'\nthis.readBody=body;',context);
 const req={url:'/api/sustain/approve-issue',async *[Symbol.asyncIterator](){yield Buffer.from('{}');master.drainState.enabled=true;}};
 await assert.rejects(context.readBody(req),/wind.down|drain/i);
});
for(const route of ['/api/master/pause','/api/master/drain','/api/master/restore/pause','/api/master/emergency','/api/master/cancel-drain','/api/startup/cancel','/api/startup/reconcile']){
 test('held router retains the exact safe control '+route,async()=>{
  const effects=[],drain=held(),status=()=>({drain:{...drain},dispatch:{sustainedEnabled:false,turboEnabled:false},emergency:{latched:false}});
  const context={port:8787,master:{drainState:drain,locked:()=>false,status,disableAutomaticDispatch:()=>effects.push('dispatchOff'),restore:{pause:()=>effects.push('restorePause')},
    pause:()=>{effects.push('pause');return status();},drain:async()=>{effects.push('drain');return status();},
    restorePause:()=>{effects.push('restorePause');return status();},emergency:async()=>{effects.push('emergency');return status();},
    cancelDrain:options=>{assert.equal(options.generation,GENERATION);effects.push('release');return status();}},
   currentRun:{pause:()=>effects.push('pauseRun')},startup:{status:()=>({active:false}),cancel:()=>{effects.push('cancelStartup');return {statusCode:200};},
    reconcile:async()=>{effects.push('reconcileStartup');return {};}},
   startupAdapter:{reconcile:async()=>{effects.push('reconcileAdapter');return {};}},
   json:(_res,status,body)=>({status,body}),checkWrite:()=>{},audit:()=>{},dispatcherModeEpoch:0,mutationLock:false,
   body:async()=>({generation:GENERATION,confirm:route==='/api/master/drain'?'GRACEFUL STOP':route==='/api/master/emergency'?'KILL ALL CODEX':route==='/api/startup/reconcile'?'RECHECK STARTUP':'CANCEL STARTUP'}),
   sustain:{running:false},turbo:{running:false},findWork:{running:false}};
  vm.runInNewContext(extract('async function main(req,res){','\nif(!fs.existsSync(AO))')+'\nthis.main=main;',context);
  const result=await context.main({method:'POST',url:route,headers:{host:'127.0.0.1:8787'}},{});
  assert.ok([200,202].includes(result.status),JSON.stringify(result));
  assert.ok(effects.length>0);assert.equal(drain.generation,GENERATION);assert.equal(drain.enabled,true);
 });
}
test('default route still permits a bounded configuration update when there is no hold',async()=>{
 const context={port:8787,master:{locked:()=>false,drainState:{enabled:false}},currentRun:null,
  startup:{status:()=>({active:false})},checkWrite:()=>{},body:async()=>({marker:'synthetic'}),
  mutationLock:false,sustain:{running:false},turbo:{running:false,update:data=>data},
  json:(_res,status,body)=>({status,body}),audit:()=>{}};
 vm.runInNewContext(extract('async function main(req,res){','\nif(!fs.existsSync(AO))')+'\nthis.main=main;',context);
 const result=await context.main({method:'POST',url:'/api/turbo/config',headers:{host:'127.0.0.1:8787'}},{});
 assert.equal(result.status,200);assert.equal(result.body.marker,'synthetic');
});

test('failed new hold replacement preserves a durable intent across restart',async t=>{
 const f=fixture(t,{state:held({enabled:false,phase:'paused'})});
 const {ensureDrainInitialized}=require('./drain-state');ensureDrainInitialized(f.file);
 const before=fs.readFileSync(f.file),rename=fs.renameSync;
 fs.renameSync=(from,to,...rest)=>{if(to===f.file)throw Object.assign(Error('synthetic state rename failure'),{code:'EACCES'});return rename(from,to,...rest);};
 try{await assert.rejects(f.master.drain(),/synthetic state rename failure/);}finally{fs.renameSync=rename;}
 assert.deepEqual(fs.readFileSync(f.file),before);
 assert.equal(typeof JSON.parse(fs.readFileSync(f.file+'.initialized','utf8')).holdGeneration,'string');
 const restarted=f.create();assert.equal(restarted.drainState.enabled,true);assert.ok(restarted.drainState.stateError);
 assert.equal(f.calls.some(x=>x[0]==='command'),false);
});
test('partial explicit release remains held and is recoverable using the observed generation',t=>{
 const f=fixture(t,{state:held({phase:'completed'})});
 const {establishDrainIntent}=require('./drain-state');establishDrainIntent(f.file,GENERATION);
 const rename=fs.renameSync;
 fs.renameSync=(from,to,...rest)=>{if(to===f.file+'.initialized')throw Object.assign(Error('synthetic intent rename failure'),{code:'EACCES'});return rename(from,to,...rest);};
 try{assert.throws(()=>f.master.cancelDrain({generation:GENERATION}),/synthetic intent rename failure/);}finally{fs.renameSync=rename;}
 assert.equal(JSON.parse(fs.readFileSync(f.file,'utf8')).enabled,false);
 const restarted=f.create();assert.equal(restarted.drainState.enabled,true);
 assert.equal(restarted.status().drain.generation,GENERATION);
 assert.equal(restarted.cancelDrain({generation:GENERATION}).drain.enabled,false);
 assert.equal(f.calls.some(x=>x[0]==='command'||x[0]==='dispatch'&&x[1]===true),false);
});
for(const sessions of [[idle({activity:'exited',mode:null})],[idle({activity:'exited',mode:'unsupported'})],[idle({activity:'exited'}),idle({activity:'exited'})]]){
 test('incomplete or ambiguous native identities do not prove a quiet drain '+JSON.stringify(sessions.map(x=>x.mode)),async t=>{
  const f=fixture(t,{state:held(),sessions});await f.master.drainTick();
  assert.notEqual(f.master.drainState.phase,'completed');assert.ok(f.master.drainState.counts.other>0);
  assert.equal(f.calls.some(x=>x[0]==='command'),false);
 });
}
function nativeContext(initialHeld=true){
 const effects=[],master={drainState:{enabled:initialHeld,generation:GENERATION},locked:()=>false,restore:{state:{active:false}}};
 master.drainCommandAllowed=generation=>generation===GENERATION&&master.drainState.enabled&&!master.locked();
 const guard=()=>{if(master.drainState.enabled)throw Error('Graceful wind-down hold is active');};
 const context={master,currentRun:null,dispatchLedger:null,root:'synthetic',projectId:'mjobs',Date,Buffer,
  assertCanStartWork:guard,assertDrainReleased:guard,
  exec:async(_file,args)=>{effects.push(Array.from(args));return {stdout:'synthetic accepted'};},AO:'synthetic-ao',
  audit:()=>{},cached:{at:0},assertSession:(sessions,id)=>sessions.find(s=>s.id===id)};
 vm.runInNewContext(extract('async function command(','\nasync function daemon(')+'\nthis.command=command;',context);
 return {context,master,effects};
}
for(const operation of ['exit-agent','kill']){
 test('manual '+operation+' is rejected at the native boundary of a newly held generation',async()=>{
  const f=nativeContext();
  await assert.rejects(f.context.command(['session',operation,'mjobs-2','--project','mjobs']),/wind.down/i);
  assert.deepEqual(f.effects,[]);
 });
}
test('only a matching held generation permits the drain exit exemption',async()=>{
 const f=nativeContext(),args=['session','exit-agent','mjobs-2','--project','mjobs'];
 for(const drainGeneration of [null,'abcdef12-1234-4234-8234-123456789abc'])
  await assert.rejects(f.context.command(args,100,{windDown:true,drainGeneration}),/generation|wind.down/i);
 assert.equal(f.effects.length,0);
 await f.context.command(args,100,{windDown:true,drainGeneration:GENERATION});assert.equal(f.effects.length,1);
});
test('ordinary lifecycle behavior is preserved when the hold is absent',async()=>{
 const f=nativeContext(false);await f.context.command(['session','kill','mjobs-2','--project','mjobs']);
 assert.equal(f.effects.length,1);
});
test('applyAgentPlan rechecks a hold acquired during provider validation before changing the saved plan',async()=>{
 const f=nativeContext(false),s=idle(),records=[];
 Object.assign(f.context,{state:async()=>({sessions:[s]}),
  agentPlans:{all:()=>({plans:[{id:s.id,status:'pending'}]}),validate:async()=>{f.master.drainState.enabled=true;return {harness:'agy'};},
   begin:()=>{records.push('begin');return {planId:'fixture-plan'};},finish:()=>records.push('finish')}});
 vm.runInNewContext(extract('async function applyAgentPlan(','\nasync function retire(')+'\nthis.apply=applyAgentPlan;',f.context);
 await assert.rejects(f.context.apply({id:s.id,confirm:'APPLY AGENT PLAN'}),/wind.down/i);
 assert.deepEqual(records,[]);assert.deepEqual(f.effects,[]);
});
test('retire rechecks a hold acquired during the final live inspection before kill or record commit',async()=>{
 const f=nativeContext(false),replacement=idle({id:'mjobs-3',model:'synthetic',createdAt:'new'}),
  original=idle({replacedBy:'mjobs-3'}),records={pairs:[{oldId:'mjobs-2',newId:'mjobs-3',model:'synthetic',retired:false}]},writes=[];
 Object.assign(f.context,{path,fs:{mkdirSync:()=>{},writeFileSync:(_file,data)=>writes.push(data)},
  state:async()=>({sessions:[original,replacement]}),readReplacements:()=>structuredClone(records),
  saveReplacements:()=>assert.fail('Held retirement must not commit its record'),assertWorktreeClean:async()=>{},
  isRetirementCandidate:()=>true,sameMutationCandidate:()=>true,
  freshMutationState:async()=>{f.master.drainState.enabled=true;return {sessions:[original,replacement]};}});
 vm.runInNewContext(extract('async function retire(','\nasync function main(')+'\nthis.retire=retire;',f.context);
 await assert.rejects(f.context.retire({id:'mjobs-2',confirm:'mjobs-2'}),/wind.down/i);
 assert.equal(f.effects.some(args=>args[1]==='kill'),false);assert.equal(records.pairs[0].retired,false);
 assert.equal(writes.length,1,'An already requested read-only history backup is preserved');
});
test('saving an agent plan rechecks the hold after validation without changing existing records',async t=>{
 const f=fixture(t),{AgentPlans}=require('./agent-plans'),file=path.join(f.root,'agent-plans.json');
 const before='{"plans":[{"id":"mjobs-2","planId":"prior","status":"pending"}]}\n';fs.writeFileSync(file,before);
 let heldNow=false;const plans=new AgentPlans({root:f.root,beforeSave:()=>{if(heldNow)throw Error('Graceful wind-down hold');},
  validate:async()=>{heldNow=true;return {model:'synthetic'};}});
 await assert.rejects(plans.save({id:'mjobs-2',kind:'worker'},{}),/wind.down/i);
 assert.equal(fs.readFileSync(file,'utf8'),before);
});
