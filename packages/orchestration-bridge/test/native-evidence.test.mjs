import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { collectNativeEvidence } from '../src/native-evidence.mjs';

async function nativeHome(home, worktreePath, {id='native-thread',tier='default',withTier=true,withGoal=true}={}) {
  await fs.mkdir(home,{recursive:true});
  const history=path.join(home,'rollout.jsonl');
  const turn={model:'gpt-6-luna',effort:'medium',...(withTier?{service_tier:tier}:{})};
  await fs.writeFile(history,JSON.stringify({type:'turn_context',payload:turn})+'\n'+JSON.stringify({type:'event_msg',payload:{type:'task_complete'}})+'\n');
  const state=new DatabaseSync(path.join(home,'state_5.sqlite'));
  state.exec('CREATE TABLE threads(id TEXT,cwd TEXT,model TEXT,reasoning_effort TEXT,rollout_path TEXT,updated_at INTEGER,archived INTEGER);');
  state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?)').run(id,worktreePath,'fallback-model','low',history,1,0);state.close();
  const goals=new DatabaseSync(path.join(home,'goals_1.sqlite'));
  goals.exec('CREATE TABLE thread_goals(thread_id TEXT,goal_id TEXT,objective TEXT,status TEXT,updated_at_ms INTEGER);');
  if(withGoal)goals.prepare('INSERT INTO thread_goals VALUES(?,?,?,?,?)').run(id,'native-goal','Exact pilot objective','active',1);
  goals.close();
  await fs.writeFile(path.join(home,'auth.json'),JSON.stringify({OPENAI_API_KEY:'TEST_SECRET_NEVER_RETURN'}));
}

async function fixture(t,options={}) {
  const dir=await fs.mkdtemp(path.join(tmpdir(),'bridge-native-test-'));
  const home=path.join(dir,'profile'),worktreePath=path.join(dir,'pilot-worktree');
  await fs.mkdir(worktreePath);await nativeHome(home,worktreePath,options);
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return {dir,home,worker:{worktreePath},config:{pilot:{nativeHomes:[home]}},receipt:{dispatch:{worker:{state:'completed'}}}};
}

test('native evidence uses actual turn model/effort, native goal, and auth classification without secrets',async t=>{
  const f=await fixture(t);
  const evidence=await collectNativeEvidence(f.worker,f.receipt,f.config);
  assert.equal(evidence.observed,true);
  assert.equal(evidence.sessionId,'native-thread');
  assert.equal(evidence.model,'gpt-6-luna');
  assert.equal(evidence.effort,'medium');
  assert.equal(evidence.fast,false);
  assert.equal(evidence.goal,'Exact pilot objective');
  assert.equal(evidence.goalSource,'native');
  assert.equal(evidence.authMode,'apikey');
  assert.equal(evidence.completed,true);
  assert.equal(evidence.quiescent,true);
  assert.ok(!JSON.stringify(evidence).includes('TEST_SECRET_NEVER_RETURN'));
});

test('absent service tier and native goal remain unknown instead of becoming qualified defaults',async t=>{
  const f=await fixture(t,{withTier:false,withGoal:false});
  const evidence=await collectNativeEvidence(f.worker,f.receipt,f.config);
  assert.equal(evidence.fast,null);
  assert.equal(evidence.goal,null);
  assert.equal(evidence.nativeGoalVerified,false);
});

test('a prior native completion event cannot override a currently running dispatch',async t=>{
  const f=await fixture(t,{tier:'priority'});
  f.receipt.dispatch.worker.state='running';
  const evidence=await collectNativeEvidence(f.worker,f.receipt,f.config);
  assert.equal(evidence.fast,true);
  assert.equal(evidence.completed,false);
  assert.equal(evidence.active,true);
  assert.equal(evidence.quiescent,false);
});

test('matching native IDs in different profiles remain ambiguous account identities',async t=>{
  const f=await fixture(t);
  const otherHome=path.join(f.dir,'other-profile');
  await nativeHome(otherHome,f.worker.worktreePath);
  f.config.pilot.nativeHomes.push(otherHome);
  const evidence=await collectNativeEvidence(f.worker,f.receipt,f.config);
  assert.equal(evidence.observed,false);
  assert.equal(evidence.ambiguous,true);
  assert.equal(evidence.nativeSessionCount,2);
  assert.equal(evidence.completed,false);
});
