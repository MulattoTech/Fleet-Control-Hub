'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {randomUUID,createHash}=require('node:crypto');
const {RestoreFleet,unresolvedNativeReason}=require('./restore-fleet');
const {ensureScope,readScope}=require('./fleet-codex-scope');
const { BINDING } = require('./project-binding');
const {INIT_DRAIN,readDrainState,persistDrainState,ensureDrainInitialized,establishDrainIntent,clearDrainIntent}=require('./drain-state');

const ROOT=__dirname;
function read(file,fallback){try{return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''))}catch{return structuredClone(fallback)}}
function write(file,value){
 const tmp=file+'.tmp';fs.writeFileSync(tmp,JSON.stringify(value,null,2),'utf8');fs.renameSync(tmp,file);
}
function error(e){return String(e?.message||e).slice(0,450)}
class MasterControls{
 constructor({root=ROOT,sustain,turbo,command,audit,projectId=BINDING.id,getState,getAllSessions=null,autoschedule=true,restoreOptions={},restoreCommand=null,startBlockReason=()=>null}){
  this.root=root;this.sustain=sustain;this.turbo=turbo;this.command=command;
  this.audit=audit;this.projectId=projectId;this.getState=getState;
  this.startBlockReason=startBlockReason;
  // Register this controller's explicit project, not the global AO snapshot.
  try{ensureScope(root,projectId)}catch(e){this.audit('fleet_stop_scope_invalid',{message:error(e)})}
  this.latchPath=path.join(root,'emergency-latch.json');
  this.statusPath=path.join(root,'emergency-status.json');
  this.drainPath=path.join(root,'drain-state.json');
  this.latch=read(this.latchPath,{enabled:false});
  this.drainState=readDrainState(this.drainPath);
  if(this.drainState.enabled&&!this.drainState.stateError){
   try{ensureDrainInitialized(this.drainPath)}
   catch{this.drainState={...this.drainState,enabled:true,phase:'unverified',stateError:'Drain initialization could not be preserved; release remains blocked.'}}
  }
  this.draining=false;this.drainStarting=false;this.drainTimer=null;this.watchdogTimer=null;
  this.lastWatchdogLaunch=0;
  this.restore=new RestoreFleet({root,snapshotFrozen:()=>this.drainState.enabled||['completed','paused','interrupted_by_emergency'].includes(this.drainState.phase),getGlobalSessions:getAllSessions|| (async()=>{
   const response=await fetch('http://127.0.0.1:3001/api/v1/sessions',{signal:AbortSignal.timeout(2000)});
   if(!response.ok)throw Error('AO HTTP '+response.status);
   const data=await response.json();return data.sessions||[];
  }),...restoreOptions,snapshotFrozen:()=>this.drainState.enabled||['completed','paused','interrupted_by_emergency'].includes(this.drainState.phase)||restoreOptions.snapshotFrozen?.()===true,
   locked:()=>this.locked(),startBlockReason:()=>this.drainBlockReason()||startBlockReason()||this.quota?.dispatchBlockReason?.()||(!this.quota?'Quota guard has not initialized':null),dispatchOff:()=>this.disableAutomaticDispatch(),command:restoreCommand||command,audit,autoSchedule:autoschedule,onComplete:async({autoDispatchAfter})=>{
    if(autoDispatchAfter&&!startBlockReason()&&!this.locked()&&!this.drainBlockReason()&&!this.quota?.dispatchBlockReason?.()){this.sustain.enable(true);this.audit('master_restore_dispatch_resumed',{})}
   }});
  if(this.locked()){
   this.disableAutomaticDispatch();
   if(autoschedule)this.ensureWatchdog();
  }
  if(this.drainState.enabled)this.disableAutomaticDispatch();
  if(this.drainState.enabled&&!this.latch.enabled&&autoschedule&&['draining','awaiting_retry'].includes(this.drainState.phase))this.startDrainTimer();
  if(autoschedule){
   this.watchdogTimer=setInterval(()=>{
    if(this.locked())this.ensureWatchdog();
   },12000);
   this.watchdogTimer.unref?.();
  }
 }
 disableAutomaticDispatch(){
  if(this.sustain?.config.enabled)this.sustain.enable(false);
  if(this.turbo?.config.enabled)this.turbo.enable(false);
 }
 drainBlockReason(){
  const disk=readDrainState(this.drainPath);
  return this.draining||this.drainStarting||this.drainState.enabled||disk.enabled
   ? 'Graceful wind-down hold is active; release its current generation before starting work' : null;
 }
 locked(){
  // The offline emergency launcher may update the latch while this server remains alive.
  try{
   const disk=JSON.parse(fs.readFileSync(this.latchPath,'utf8').replace(/^\uFEFF/,''));
   if(typeof disk.enabled!=='boolean')return true;
   this.latch=disk;return disk.enabled;
  }catch(e){return e.code==='ENOENT'?this.latch.enabled===true:true}
 }
 status(){
  const emergency=read(this.statusPath,{phase:this.latch.enabled?'pending':'inactive'});
  return {
   timestamp:new Date().toISOString(),
   dispatch:{sustainedEnabled:!!this.sustain?.config.enabled,turboEnabled:!!this.turbo?.config.enabled},
   emergency:{...emergency,latched:this.locked(),configuredScope:'fleet-owned'},
   restore:this.restore.status(),
   drain:{
    enabled:!!this.drainState.enabled,phase:this.drainState.phase,
    generation:this.drainState.generation||null,stateError:this.drainState.stateError||null,
    releaseBlocked:this.draining||this.drainStarting||Object.keys(this.drainState.inflight||{}).length>0,
    startedAt:this.drainState.startedAt,completedAt:this.drainState.completedAt,
    lastCheck:this.drainState.lastCheck,
    counts:this.drainState.counts,
    exitedCount:Object.values(this.drainState.processed||{}).filter(x=>x.result==='exited').length,
    recentErrors:(this.drainState.errors||[]).slice(-4)
   }
  };
 }
 pause(){
  if(this.locked())throw Error('Emergency lockout is active; dispatch is already disabled');
  this.disableAutomaticDispatch();
  if(this.restore.state.active)this.restore.pause();
  this.audit('master_pause',{});
  return this.status();
 }
 currentDrain(operation,{allowLocked=false}={}){
  if(this.drainState!==operation||!operation.enabled)return false;
  const disk=readDrainState(this.drainPath);
  if(disk.stateError||!disk.enabled||disk.generation!==operation.generation||disk._diskRevision!==operation._diskRevision){
   this.drainState=disk;this.disableAutomaticDispatch();this.stopDrainTimer();return false;
  }
  return allowLocked||!this.locked();
 }
 persistCurrentDrain(operation){
  if(!this.currentDrain(operation,{allowLocked:true}))return false;
  try{persistDrainState(this.drainPath,operation,{expectedRevision:operation._diskRevision});return true;}
  catch(e){
   if(e.code==='DRAIN_STATE_CHANGED'){this.drainState=readDrainState(this.drainPath);this.stopDrainTimer();return false;}
   operation.stateError='Drain persistence is unverified; release remains blocked.';throw e;
  }
 }
 drainCommandAllowed(generation){
  return typeof generation==='string'&&this.drainState.generation===generation&&this.currentDrain(this.drainState);
 }
 async drain(){
  if(this.locked())throw Error('Emergency lockout is active; runtime state requires separate verification.');
  const disk=readDrainState(this.drainPath);
  if(this.drainStarting||this.draining||this.drainState.enabled||disk.enabled){
   if(!this.drainState.enabled)this.drainState=disk;
   this.disableAutomaticDispatch();return this.status();
  }
  this.disableAutomaticDispatch();
  const prior={...disk};delete prior.history;
  const history=[...(disk.history||[])];
  if(disk.generation||Object.keys(disk.processed||{}).length||disk.errors?.length)history.push(prior);
  const operation=this.drainState={
   ...structuredClone(INIT_DRAIN),enabled:true,phase:'draining',generation:randomUUID(),
   startedAt:new Date().toISOString(),history
  };
  // The intent survives a failed replacement of an older released state.
  try{establishDrainIntent(this.drainPath,operation.generation);persistDrainState(this.drainPath,operation,{expectedRevision:disk._diskRevision});}
  catch(e){operation.stateError='Drain persistence is unverified; release remains blocked.';throw e;}
  this.drainStarting=true;
  try{
   const wasRestoring=this.restore.state.active;
   if(wasRestoring)this.restore.pause();
   if(!wasRestoring)await this.restore.captureSnapshot({force:true}).catch(()=>{});
   if(!this.currentDrain(operation))return this.status();
   this.startDrainTimer();
   this.audit('master_drain_started',{projectId:this.projectId,generation:operation.generation});
   try{
    const snapshot=await this.getState(true);
    if(!this.currentDrain(operation))return this.status();
    if(!snapshot||snapshot.offline||!Array.isArray(snapshot.sessions))throw Error('Current drain snapshot is unverified');
    const primary=snapshot.sessions.find(s=>s.projectId===this.projectId&&s.kind==='orchestrator'&&s.busy);
    if(primary){
     const message='GRACEFUL WIND-DOWN ORDER FROM USER: stop assigning new tasks, avoid starting additional test jobs or PRs, finish or checkpoint only your current work, preserve all branches and uncommitted files, then exit your agent turn. Fleet Control is stopping idle runtimes as they finish. Do not restart agents or resume autonomous orchestration until manually requested.';
     const args=['send','--session',primary.id,'--message',message];
     if(primary.mode==='chat')args.push('--steer','--client-message-id',randomUUID());
     const pending={id:primary.id,operation:'wind-down-notice',requestId:randomUUID(),generation:operation.generation,submittedAt:new Date().toISOString()};
     operation.inflight.notice=pending;
     if(!this.persistCurrentDrain(operation)||!this.currentDrain(operation))return this.status();
     try{
      await this.command(args,12000,{windDown:true,drainGeneration:operation.generation});
      this.audit('master_drain_root_notified',{sessionId:primary.id,generation:operation.generation,requestId:pending.requestId});
      if(this.currentDrain(operation)){delete operation.inflight.notice;this.persistCurrentDrain(operation);}
     }catch(e){
      if(this.currentDrain(operation)){
       if(e.nativeSubmitted===false)delete operation.inflight.notice;
       else operation.inflight.notice={...pending,uncertain:true,error:error(e)};
       this.persistCurrentDrain(operation);
      }
      throw e;
     }
    }
   }catch(e){
    if(this.currentDrain(operation)){
     operation.errors.push({id:'primary',message:'Wind-down notice uncertain: '+error(e),at:new Date().toISOString()});
     this.persistCurrentDrain(operation);
    }
   }
  }finally{this.drainStarting=false;}
  if(this.currentDrain(operation))this.drainTick().catch(e=>this.drainFailure(e,operation));
  return this.status();
 }
 startDrainTimer(){
  if(this.drainTimer)return;
  this.drainTimer=setInterval(()=>this.drainTick().catch(e=>this.drainFailure(e)),12000);
  this.drainTimer.unref?.();
 }
 stopDrainTimer(){if(this.drainTimer){clearInterval(this.drainTimer);this.drainTimer=null;}}
 async drainTick(){
  if(this.draining||this.drainStarting||!this.drainState.enabled||this.drainState.stateError||
     !['draining','awaiting_retry'].includes(this.drainState.phase)||this.locked())return;
  const operation=this.drainState;
  if(!this.currentDrain(operation))return;
  this.draining=true;
  try{
   this.disableAutomaticDispatch();
   const snapshot=await this.getState(true);
   if(!this.currentDrain(operation))return;
   if(!snapshot||snapshot.offline||!Array.isArray(snapshot.sessions))throw Error('Current drain snapshot is unverified');
   const candidates=snapshot.sessions.filter(s=>s.projectId===this.projectId&&!s.isTerminated);
   const idCounts=new Map();for(const s of candidates)idCounts.set(s.id,(idCounts.get(s.id)||0)+1);
   const unverified=s=>typeof s.id!=='string'||!s.id||idCounts.get(s.id)!==1||!['chat','tui'].includes(s.mode)||
    s.mode==='chat'&&(s.controllerVerified!==true||!['ready','busy','stopped'].includes(s.controllerState));
   const working=candidates.filter(s=>!unverified(s)&&(s.busy||s.activity==='active'||s.activity==='working'));
   const idle=candidates.filter(s=>!unverified(s)&&!working.includes(s)&&['idle','waiting_input'].includes(s.activity));
   const exited=candidates.filter(s=>!unverified(s)&&s.activity==='exited'&&(s.mode!=='chat'||s.controllerState==='stopped'));
   const transient=candidates.filter(s=>!working.includes(s)&&!idle.includes(s)&&!exited.includes(s));
   const identity=s=>createHash('sha256').update(JSON.stringify([s.projectId,s.id,s.createdAt??null,s.terminalGeneration??null,s.mode??null,s.harness??null])).digest('hex');
   operation.lastCheck=new Date().toISOString();
   operation.counts={total:candidates.length,working:working.length,idle:idle.length,exited:exited.length,other:transient.length};
   const batch=idle.filter(s=>!operation.inflight[s.id]&&(!operation.processed[s.id]||operation.processed[s.id].result==='failed'||operation.processed[s.id].nativeIdentity!==identity(s))).sort((a,b)=>{
    if(a.kind==='orchestrator'&&b.kind!=='orchestrator')return -1;
    if(b.kind==='orchestrator'&&a.kind!=='orchestrator')return 1;
    return a.id.localeCompare(b.id,undefined,{numeric:true});
   }).slice(0,4);
   await Promise.all(batch.map(async s=>{
    if(!this.currentDrain(operation))return;
    const pending={id:s.id,operation:'exit-agent',requestId:randomUUID(),generation:operation.generation,nativeIdentity:identity(s),submittedAt:new Date().toISOString()};
    operation.inflight[s.id]=pending;
    if(!this.persistCurrentDrain(operation)||!this.currentDrain(operation))return;
    try{
     await this.command(['session','exit-agent',s.id,'--project',this.projectId,'--json'],17000,{windDown:true,drainGeneration:operation.generation});
     this.audit('master_drain_exit',{sessionId:s.id,generation:operation.generation,requestId:pending.requestId,nativeIdentity:pending.nativeIdentity});
     if(this.currentDrain(operation)){
      operation.processed[s.id]={...pending,at:new Date().toISOString(),result:'exited'};
      delete operation.inflight[s.id];this.persistCurrentDrain(operation);
     }
    }catch(e){
     this.audit('master_drain_exit_failed',{sessionId:s.id,generation:operation.generation,requestId:pending.requestId,nativeIdentity:pending.nativeIdentity,message:error(e)});
     if(this.currentDrain(operation)){
      const rec={...pending,at:new Date().toISOString(),result:e.nativeSubmitted===false?'failed':'uncertain',error:error(e)};
      operation.processed[s.id]=rec;operation.errors.push({id:s.id,message:error(e),at:rec.at});
      if(e.nativeSubmitted===false)delete operation.inflight[s.id];
      else operation.inflight[s.id]={...pending,uncertain:true,error:error(e)};
      this.persistCurrentDrain(operation);
     }
    }
   }));
   if(!this.currentDrain(operation))return;
   if(working.length===0&&idle.length===0&&transient.length===0&&Object.keys(operation.inflight).length===0){
    operation.phase='completed';operation.completedAt=new Date().toISOString();
    this.stopDrainTimer();this.audit('master_drain_finished',{exitedCount:exited.length,generation:operation.generation});
   }
   this.persistCurrentDrain(operation);
  }finally{this.draining=false;}
 }
 drainFailure(e,operation=this.drainState){
  if(!this.currentDrain(operation,{allowLocked:true})||operation.phase==='completed')return;
  operation.phase='awaiting_retry';operation.errors.push({at:new Date().toISOString(),message:error(e)});
  this.persistCurrentDrain(operation);
 }
 cancelDrain({generation}={}){
  const disk=readDrainState(this.drainPath);
  if(this.draining||this.drainStarting||Object.keys(this.drainState.inflight||{}).length||Object.keys(disk.inflight||{}).length)
   throw Error('A drain observation or native operation is in flight or pending; release remains blocked until its outcome is verified');
  if(this.drainState.stateError||disk.stateError)throw Error('Drain state is unverified; preserve and reconcile its records before release');
  if(typeof generation!=='string'||!generation||generation!==disk.generation||generation!==this.drainState.generation||!disk.enabled)
   throw Error('Drain generation changed or is missing; refresh the current hold before release');
  this.disableAutomaticDispatch();
  const released={...disk,enabled:false,phase:'paused',releasedAt:new Date().toISOString()};
  ensureDrainInitialized(this.drainPath);
  persistDrainState(this.drainPath,released,{expectedRevision:disk._diskRevision});
  clearDrainIntent(this.drainPath,generation);
  this.drainState=readDrainState(this.drainPath);this.stopDrainTimer();
  if(this.drainState.enabled)throw Error('Drain release is unverified; the hold remains active');
  this.audit('master_drain_cancelled',{generation});return this.status();
 }
 spawnWatchdog(){
  const script=path.join(this.root,'Emergency-Stop-Codex.ps1');
  if(!fs.existsSync(script))throw Error('Emergency kill script unavailable');
  const pwsh='C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  if(!fs.existsSync(pwsh))throw Error('PowerShell 7 is required for the emergency watchdog');
  // Log startup/exit diagnostics. PowerShell must not run with detached:true
  // on this Windows host: that exits successfully without executing -File.
  const logFile=path.join(this.root,'watchdog-runtime.log');
  const logFd=fs.openSync(logFile,'a');
  let child;
  try{
   child=spawn(pwsh,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script,'-Root',this.root],{
    // Windows detached:true causes pwsh to exit before -File executes on this host.
    // Keep it attached to the long-running dashboard; unref still avoids waiting.
    cwd:this.root,detached:false,windowsHide:true,stdio:['ignore',logFd,logFd]
   });
  }finally{fs.closeSync(logFd)}
  child.on('error',e=>{
   this.audit('master_watchdog_launch_error',{pid:child.pid||null,message:error(e)});
   const current=read(this.statusPath,{});
   if(this.locked()&&current.phase==='starting'&&current.watchdogPid===child.pid)
    write(this.statusPath,{...current,phase:'watchdog_start_error',checkedAt:new Date().toISOString(),error:error(e)});
  });
  child.on('exit',(code,signal)=>{
   this.audit('master_watchdog_exited',{pid:child.pid,code,signal});
   const current=read(this.statusPath,{});
   if(this.locked()&&current.phase==='starting'&&current.watchdogPid===child.pid)
    write(this.statusPath,{...current,phase:'watchdog_exited_without_sweep',checkedAt:new Date().toISOString(),error:'Watchdog exited before its first verified shutdown sweep: '+code});
  });
  child.unref();
  if(!child.pid)throw Error('Unable to start emergency watchdog process');
  this.lastWatchdogLaunch=Date.now();
  this.audit('master_watchdog_spawned',{pid:child.pid});
  return child.pid;
 }
 ensureWatchdog(){
  if(!this.locked())return false;
  const stat=read(this.statusPath,{});
  const age=Date.now()-Date.parse(stat.checkedAt||stat.startedAt||0);
  const fresh=Number.isFinite(age)&&age>=0&&age<35000;
  if(fresh&&stat.active&&stat.scope==='fleet-owned')return true;
  if(Date.now()-this.lastWatchdogLaunch<14000)return true;
  // Publish starting state before launching; never overwrite the child's newer heartbeat.
  write(this.statusPath,{active:true,phase:'starting',configuredScope:'fleet-owned',startedAt:new Date().toISOString(),watchdogPid:null,remainingTotal:null,dashboardPreserved:true});
  const pid=this.spawnWatchdog();
  const observed=read(this.statusPath,{});
  if(observed.phase==='starting'&&!observed.checkedAt)write(this.statusPath,{...observed,watchdogPid:pid});
  return true;
 }
 async emergency(){
  if(this.locked()){
   this.ensureWatchdog();
   return this.status();
  }
  // Preserve recovery metadata. The scoped watchdog never kills the AO daemon.
  const wasRestoring=this.restore.state.active;
  if(wasRestoring)this.restore.pause();
  if(!wasRestoring)await this.restore.captureSnapshot({force:true}).catch(()=>{});
  // Latch MUST precede process termination; the latch persists on disk.
  this.quota?.disarm();
  this.disableAutomaticDispatch();
  const current=readDrainState(this.drainPath);
  this.drainState=current;
  if(current.enabled&&!current.stateError){current.phase='interrupted_by_emergency';this.persistCurrentDrain(current);}
  this.stopDrainTimer();
  this.latch={enabled:true,triggeredAt:new Date().toISOString(),scope:'fleet-owned',policyVersion:2,explicitlyRequested:true};
  write(this.latchPath,this.latch);
  this.audit('master_emergency_armed',{});
  try{this.ensureWatchdog()}
  catch(e){
   const status={active:true,phase:'watchdog_start_error',checkedAt:new Date().toISOString(),error:error(e),remainingTotal:null};
   write(this.statusPath,status);
   this.audit('master_emergency_error',{message:error(e)});
   throw e;
  }
  return this.status();
 }
 async restorePreview(){
  return await this.restore.preview();
 }
 async restoreStart(options={}){
  if(this.drainBlockReason())throw Error(this.drainBlockReason());
  const scope=readScope(this.root);
  if(!scope.projectIds.includes(this.projectId))throw Error('Controller project is not registered in the Codex stop scope');
  if(this.locked())throw Error('Emergency stop is latched. Explicitly release the lockout after quota resets, then re-arm the saved quota guard before restoring any agent.');
  if(this.restore.state.active)return this.status();
  if(this.restore.running)throw Error('A previous restore tick is still running');
  const previousNative=unresolvedNativeReason(this.restore.state);
  if(previousNative)throw Error(previousNative);
  // A prior emergency trip sets autoKillArmed=false. Treat that as STOP,
  // never as permission to restore without monitoring.
  const quota=this.quota?.status();
  if(!quota?.config?.autoKillArmed || quota.config.tripped)
   throw Error('Codex quota protection must be explicitly re-armed before restoring agents.');
  if(!quota.fresh || quota.selectedRemainingPercent===null)
   throw Error('Codex usage is stale. Wait for fresh quota telemetry before restoring agents.');
  if(quota.selectedRemainingPercent<=quota.config.thresholdPercent)
   throw Error('Usage is at the automatic-stop threshold. Restore is blocked to preserve the cutoff.');
  const saved=this.restore.getSnapshot();
  if(!saved.sessions?.length||!saved.restorableCount)await this.restore.captureSnapshot().catch(()=>{});
  const before=await this.restore.preview();
  const currentScope=readScope(this.root);
  if(!currentScope.projectIds.includes(this.projectId)||this.restore.targets(this.restore.getSnapshot()).some(target=>!currentScope.projectIds.includes(target.projectId)))
   throw Error('Recovery includes a project outside the registered fleet Codex stop scope; no restore was started');
  if(before.totalTargets===0)throw Error('No AO-managed Codex sessions are available in the saved recovery manifest. Restore canceled safely.');
  if(before.alreadyOnline===before.totalTargets&&before.willResume===0)throw Error('All preserved session runtimes are already online. Nothing needs restoring. No dispatch settings changed.');
  const stopReason=this.drainBlockReason()||unresolvedNativeReason(this.restore.state)||this.startBlockReason()||this.quota?.dispatchBlockReason?.();
  if(this.locked()||stopReason)throw Error('Restore blocked by emergency/quota safety: '+(stopReason||'Emergency latch was reactivated'));
  this.disableAutomaticDispatch();
  const out=this.restore.start({autoDispatchAfter:options.autoDispatchAfter===true,fromEmergency:before.emergencyLatched});
  this.audit('master_restore_requested',{count:out.total,autoDispatchAfter:out.autoDispatchAfter,fromEmergency:before.emergencyLatched});
  return this.status();
 }
 restorePause(){
  const out=this.restore.pause();
  this.audit('master_restore_paused',{});
  return this.status();
 }
 rearm({expectedRevision=null}={}){
  // Read the on-disk latch again immediately before a synchronous release.
  // Startup may only release the exact stop that its user request inspected.
  if(expectedRevision!==null){
   const crypto=require('node:crypto');
   let bytes;try{bytes=fs.readFileSync(this.latchPath)}catch{throw Error('Emergency latch changed or is unreadable; no release performed')}
   if(crypto.createHash('sha256').update(bytes).digest('hex')!==expectedRevision)throw Error('A newer emergency stop superseded this release request');
  }
  if(!this.locked())return this.status();
  this.latch={enabled:false,rearmedAt:new Date().toISOString()};
  write(this.latchPath,this.latch);
  this.disableAutomaticDispatch();
  // Re-arming the emergency latch must not silently disable an armed quota guard.
  this.audit('master_emergency_rearmed',{});
  return this.status();
 }
}
module.exports={MasterControls,INIT_DRAIN};
