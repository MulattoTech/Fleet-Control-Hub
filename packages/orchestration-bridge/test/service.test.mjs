import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { BridgeService } from '../src/service.mjs';
import { inspectWorktree } from '../src/git-preservation.mjs';

const execute=promisify(execFile);
async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(tmpdir(),'bridge-service-test-'));
  const root=path.join(dir,'repo');await fs.mkdir(root);
  const git=(...args)=>execute('git',['-C',root,...args],{shell:false,windowsHide:true,env:{...process.env,GIT_OPTIONAL_LOCKS:'0'}});
  await git('init','--initial-branch=main');await git('config','user.name','Bridge Test');await git('config','user.email','bridge-test@example.invalid');
  await fs.writeFile(path.join(root,'README.md'),'service fixture\n');await git('add','.');await git('commit','-m','Fixture base');
  const inspected=await inspectWorktree(root);
  const calls=[];
  let snapshot={instanceId:'source-fixture',project:{id:'mjobs',root},workers:[{id:'worker-one',worktree:inspected}],fingerprint:'fixture-before'};
  const source={
    config:{id:'source-fixture'},instanceId:'source-fixture',
    requireProject(projectId){if(projectId!=='mjobs')throw Object.assign(new Error(),{code:'PROJECT_NOT_ALLOWED'});},
    async snapshot(){calls.push({method:'source.snapshot'});return structuredClone(snapshot);},
    async status(){return {available:true,port:43862};},
    capabilities(){return {durableFence:false};},
    async listProjects(){return [{id:'mjobs',provider:'orchestrator'}];},
    async listAgents(){return [{id:'worker-one',status:'idle'}];},
    async campaignStatus(){return {mode:'RUNNING',revision:9};},
  };
  const target={
    async adoptWorktrees(input){calls.push({method:'target.adoptWorktrees',input});return {id:'adoption-fixture',complete:true,status:'adopted'};},
    async status(){return {available:true,version:{actualVersion:'1.4.294'},runtime:{runtimeId:'orca-fixture'}};},
    async capabilities(){return {provider:'orca',available:true,nativeSessionResume:false};},
    async listProjects(){return [];},
    async startWorker(){calls.push({method:'UNEXPECTED_START'});throw new Error('No launch is allowed during adoption.');},
  };
  const engine={status(){return {plans:[],operations:[],reservations:[],pilotLimit:2};}};
  const config={activeSource:'source-fixture',stateDir:path.join(dir,'bridge-state'),projectId:'mjobs'};
  const service=new BridgeService(config,{sources:[source],target,engine});
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return {dir,root,config,service,source,target,engine,calls,inspected,get snapshot(){return snapshot;},set snapshot(value){snapshot=value;}};
}

test('constructing the service and reading status never dispatches work', async t=>{
  const f=await fixture(t);
  assert.deepEqual(f.calls,[]);
  const status=await f.service.getFleetStatus();
  assert.equal(status.policy.pilotLimit,2);
  assert.equal(status.policy.fullCutoverEnabled,false);
  assert.equal(status.policy.noDispatchOnStart,true);
  assert.equal(status.migrationContinuity.status,'HOLD');
  assert.equal(status.pilot.executionQualified,false);
  assert.equal(status.pilot.migrationContinuityQualified,false);
  assert.deepEqual(f.calls,[]);
});

test('adoption deduplicates canonical paths and skips incomplete worktrees without launching sessions',async t=>{
  const f=await fixture(t);
  const missing=path.join(f.dir,'missing-worktree');
  f.snapshot.workers.push({id:'same-worktree-alias',worktree:{...f.inspected,path:path.join(f.root,'.')}});
  f.snapshot.workers.push({id:'missing-worker',worktree:{path:missing,canonicalPath:missing,complete:false,errorCode:'WORKTREE_UNAVAILABLE'}});
  const result=await f.service.adoptWorktrees({projectId:'mjobs'});
  const adoption=f.calls.find(call=>call.method==='target.adoptWorktrees');
  assert.deepEqual(adoption.input.worktrees,[{path:f.inspected.canonicalPath}]);
  assert.equal(result.skipped.length,1);
  assert.equal(result.skipped[0].workerId,'missing-worker');
  assert.equal(result.complete,false);
  assert.equal(result.registrationComplete,true);
  assert.equal(result.preservationVerified,true);
  assert.equal(result.sourceSessionsStarted,0);
  assert.equal(result.targetSessionsStarted,0);
  assert.equal(result.ownershipTransferred,false);
  assert.ok(!f.calls.some(call=>call.method==='UNEXPECTED_START'));
});

test('missing primary Git root blocks target registration',async t=>{
  const f=await fixture(t);
  f.snapshot.project.root=path.join(f.dir,'missing-primary');
  await assert.rejects(f.service.adoptWorktrees({projectId:'mjobs'}));
  assert.ok(!f.calls.some(call=>call.method.startsWith('target.')));
});

test('stale complete evidence cannot pass a nonexistent worker path to target registration',async t=>{
  const f=await fixture(t);
  const missing=path.join(f.dir,'vanished-worktree');
  f.snapshot.workers.push({id:'vanished-worker',worktree:{...f.inspected,path:missing,canonicalPath:missing}});
  await f.service.adoptWorktrees({projectId:'mjobs'}).catch(()=>{});
  const adoption=f.calls.find(call=>call.method==='target.adoptWorktrees');
  assert.ok(!adoption||!adoption.input.worktrees.some(worktree=>worktree.path===missing));
});

test('source edits during adoption remain untouched and produce an explicit preservation hold',async t=>{
  const f=await fixture(t);
  f.target.adoptWorktrees=async input=>{
    f.calls.push({method:'target.adoptWorktrees',input});
    await fs.writeFile(path.join(f.root,'README.md'),'concurrent source work\n');
    f.snapshot.workers[0].worktree=await inspectWorktree(f.root);
    f.snapshot.fingerprint='fixture-after';
    return {id:'adoption-fixture',complete:true,status:'adopted'};
  };
  const result=await f.service.adoptWorktrees({projectId:'mjobs'});
  assert.equal(result.status,'HOLD');
  assert.equal(result.complete,false);
  assert.equal(result.registrationComplete,true);
  assert.equal(result.preservationVerified,false);
  assert.equal(await fs.readFile(path.join(f.root,'README.md'),'utf8'),'concurrent source work\n');
  assert.equal(result.targetSessionsStarted,0);
});

test('unavailable agent inventory is not reported as a verified empty fleet',async t=>{
  const f=await fixture(t);
  f.source.listAgents=async()=>{throw Object.assign(new Error(),{code:'SOURCE_UNAVAILABLE'});};
  const result=await f.service.getFleetStatus();
  assert.notEqual(result.source.sessionCount,0);
  assert.equal(result.source.agentsObserved,false);
});

test('out-of-scope project and absent pilot fail before any target launch',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.service.adoptWorktrees({projectId:'unrelated'}),{code:'PROJECT_NOT_ALLOWED'});
  assert.throws(()=>f.service.startPilot({operationId:'pilot-1'}),{code:'PILOT_NOT_CONFIGURED'});
  assert.throws(()=>f.service.rollbackPilot({operationId:'pilot-1'}),{code:'PILOT_NOT_CONFIGURED'});
  assert.deepEqual(f.calls,[]);
});
