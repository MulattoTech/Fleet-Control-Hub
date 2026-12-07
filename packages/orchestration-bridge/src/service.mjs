import { OrchestratorAdapter } from './adapters/orchestrator.mjs';
import { OrcaAdapter } from './adapters/orca.mjs';
import { BridgeEngine } from './engine.mjs';
import { atomicJson, bridgeError, pathKey, safeId } from './shared.mjs';
import path from 'node:path';
import { inspectWorktree } from './git-preservation.mjs';

export class BridgeService {
  constructor(config,{sources,target,engine,pilot}={}) {
    this.config=config;
    this.sources=sources??config.sources.map(s=>new OrchestratorAdapter({...s,stateDir:config.stateDir}));
    this.source=this.sources.find(s=>s.config.id===config.activeSource);
    if(!this.source)throw bridgeError('SOURCE_NOT_CONFIGURED','Select exactly one configured source instance.');
    this.target=target??new OrcaAdapter({...config.target,stateDir:path.join(config.stateDir,'orca')});
    this.engine=engine??new BridgeEngine({stateDir:path.join(config.stateDir,'journal'),source:this.source,target:this.target,pilotLimit:2});
    this.pilot=pilot;
  }
  async discoverOrchestrators() {
    const instances=await Promise.all(this.sources.map(async s=>{try{return {...await s.status(),capabilities:s.capabilities(),selected:s===this.source};}catch(e){return {id:s.config.id,provider:'orchestrator',available:false,selected:s===this.source,errorCode:e.code||'UNAVAILABLE'};}}));
    instances.push(await this.target.capabilities());return {instances,fullCutoverEnabled:false,pilotLimit:2};
  }
  async listProjects() {
    const projects=[];const errors=[];
    for(const source of this.sources){try{projects.push(...await source.listProjects());}catch(e){errors.push({instanceId:source.instanceId,errorCode:e.code||'UNAVAILABLE'});}}
    try{projects.push(...await this.target.listProjects());}catch(e){errors.push({provider:'orca',errorCode:e.code||'UNAVAILABLE'});}
    return {projects,errors};
  }
  async listAgents({projectId}) {this.source.requireProject(projectId);return {projectId,source:await this.source.listAgents(projectId),pilot:await this.pilotStatus()};}
  async getFleetStatus() {
    const [sourceStatus,agents,campaign,target]=await Promise.all([
      this.source.status().catch(e=>({available:false,errorCode:e.code})),
      this.source.listAgents(this.config.projectId).then(agents=>({observed:true,agents})).catch(e=>({observed:false,agents:[],errorCode:e.code||'AGENTS_UNAVAILABLE'})),
      this.source.campaignStatus().catch(()=>null),
      this.target.status().catch(e=>({available:false,errorCode:e.code})),
    ]);
    const counts={};for(const a of agents.agents){const key=a.status||a.activity||'unknown';counts[key]=(counts[key]||0)+1;}
    const state=this.engine.status();
    return {observedAt:new Date().toISOString(),projectId:this.config.projectId,source:{id:this.config.activeSource,available:sourceStatus.available,port:sourceStatus.port,agentsObserved:agents.observed,agentsErrorCode:agents.errorCode||null,sessionCount:agents.observed?agents.agents.length:null,counts:agents.observed?counts:null,campaignMode:campaign?.mode||null,campaignRevision:campaign?.revision||null},target:{provider:'orca',available:target.available,version:target.version?.actualVersion||null,runtimeId:target.runtime?.runtimeId||null},pilot:await this.pilotStatus(),ownership:state,policy:{pilotLimit:2,fullCutoverEnabled:false,noDispatchOnStart:true,model:'gpt-6-luna',effort:'medium',fast:false},migrationContinuity:{status:'HOLD',reasons:['Source per-worker dispatcher and recovery fencing is unqualified.','Orca supervised launch has no qualified existing-native-session resume path.']}};
  }
  exportProject({projectId}) {this.source.requireProject(projectId);return this.engine.exportProject({projectId});}
  planMigration(input) {this.source.requireProject(input.projectId);return this.engine.planMigration(input);}
  migrateAgent(input) {return this.engine.migrateAgent(input);}
  verifyMigration(input) {return this.engine.verifyMigration(input);}
  rollbackMigration(input) {return this.engine.rollbackMigration(input);}
  async adoptWorktrees({projectId}) {
    this.source.requireProject(projectId);
    const before=await this.source.snapshot(projectId);
    const rootInspection=await inspectWorktree(before.project.root);
    if(!rootInspection.complete)throw bridgeError('PROJECT_ROOT_UNQUALIFIED','The source Git root could not be completely inspected.');
    const worktrees=[...new Map(before.workers.filter(w=>w.worktree?.complete).map(w=>[pathKey(w.worktree.canonicalPath),{path:w.worktree.canonicalPath}])).values()];
    for(const worktree of worktrees){
      const current=await inspectWorktree(worktree.path);
      if(!current.complete||pathKey(current.gitCommonDir)!==pathKey(rootInspection.gitCommonDir))throw bridgeError('WORKTREE_UNQUALIFIED','A worktree is unavailable or belongs to a different Git repository.');
    }
    const skipped=before.workers.filter(w=>!w.worktree?.complete).map(w=>({workerId:w.id,path:w.worktree?.path,errorCode:w.worktree?.errorCode||'INCOMPLETE_INSPECTION'}));
    const receipt=await this.target.adoptWorktrees({projectId,root:before.project.root,worktrees});
    const after=await this.source.snapshot(projectId);
    const comparisons=worktrees.map(w=>{
      const a=before.workers.find(x=>pathKey(x.worktree.canonicalPath||'')===pathKey(w.path));const b=after.workers.find(x=>x.id===a.id);
      return {path:w.path,headUnchanged:a.worktree.head===b?.worktree.head,dirtyFingerprintUnchanged:a.worktree.dirtyFingerprint===b?.worktree.dirtyFingerprint};
    });
    const rootAfter=await inspectWorktree(before.project.root);
    const preservationVerified=!!rootAfter.complete&&rootAfter.head===rootInspection.head&&rootAfter.dirtyFingerprint===rootInspection.dirtyFingerprint&&comparisons.every(c=>c.headUnchanged&&c.dirtyFingerprintUnchanged);
    const result={...receipt,complete:receipt.complete&&preservationVerified&&skipped.length===0,status:preservationVerified?'ADOPTED':'HOLD',registrationComplete:receipt.complete,preservationVerified,skipped,preservation:comparisons,sourceFingerprintBefore:before.fingerprint,sourceFingerprintAfter:after.fingerprint,sourceSessionsStarted:0,targetSessionsStarted:0,filesMoved:0,ownershipTransferred:false};
    await atomicJson(path.join(this.config.stateDir,'evidence','worktree-adoption.json'),result);return result;
  }
  startPilot(input) {if(!this.pilot)throw bridgeError('PILOT_NOT_CONFIGURED','The isolated two-worker pilot is not configured.');return this.pilot.start(input);}
  pilotStatus() {return this.pilot?this.pilot.peekStatus():Promise.resolve({status:'NOT_STARTED',executionQualified:false,migrationContinuityQualified:false});}
  verifyPilot() {if(!this.pilot)throw bridgeError('PILOT_NOT_CONFIGURED','The isolated pilot is not configured.');return this.pilot.status();}
  rollbackPilot(input) {if(!this.pilot)throw bridgeError('PILOT_NOT_CONFIGURED','The isolated pilot is not configured.');return this.pilot.rollback(input);}
}
