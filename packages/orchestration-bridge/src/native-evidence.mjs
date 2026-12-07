import { DatabaseSync } from 'node:sqlite';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { digest, pathKey } from './shared.mjs';

const key=value=>pathKey(String(value).replace(/^\\\\\?\\/,''));
function readDb(file,fn){const db=new DatabaseSync(file,{readOnly:true});try{db.exec('PRAGMA query_only=ON');return fn(db);}finally{db.close();}}
async function fileExists(file){try{return (await stat(file)).isFile();}catch{return false;}}

async function contextEvidence(file){
  if(!file||!await fileExists(file))return {observed:false};
  if((await stat(file)).size>64*1024*1024)return {observed:false,error:'NATIVE_HISTORY_TOO_LARGE'};
  let last=null,finished=false,events=0;
  const stream=createReadStream(file),lines=createInterface({input:stream,crlfDelay:Infinity});
  try{
    for await(const line of lines){
      if(++events>20000)break;
      let event;try{event=JSON.parse(line);}catch{continue;}
      if(event.type==='turn_context')last=event.payload;
      if(event.type==='event_msg'&&['task_complete','task_completed','turn_complete','turn_completed'].includes(event.payload?.type))finished=true;
    }
  }finally{lines.close();stream.destroy();}
  if(!last)return {observed:false,finished};
  const ownsTier=Object.hasOwn(last,'service_tier')||Object.hasOwn(last,'serviceTier');
  const tier=last.service_tier??last.serviceTier??null;
  // Null/default explicitly in the native context means Fast was not requested.
  // Absence is unknown, not assumed to be off.
  const fast=ownsTier?(['priority','fast'].includes(tier)?true:(tier===null||tier==='default'||tier==='auto'?false:null)):null;
  return {observed:true,model:last.model??null,effort:last.effort??last.reasoning_effort??last.reasoningEffort??null,tier,fast,finished,contextHash:digest(last)};
}

function dispatchState(receipt){
  const item=receipt.dispatch?.worker??receipt.dispatch?.dispatch??receipt.dispatch??{};
  return item.state??item.status??receipt.start?.worker?.state??receipt.start?.dispatch?.status??null;
}

/** Proves effective settings using native Codex records, never the requested task prompt. */
export async function collectNativeEvidence(worker,receipt,config){
  const homes=config.pilot.nativeHomes??[];const found=[];
  for(const home of homes){
    const file=path.join(home,'state_5.sqlite');if(!await fileExists(file))continue;
    const rows=readDb(file,db=>db.prepare('SELECT id,cwd,model,reasoning_effort,rollout_path,updated_at,archived FROM threads ORDER BY updated_at DESC LIMIT 2000').all());
    for(const row of rows)if(key(row.cwd)===key(worker.worktreePath)&&!row.archived)found.push({home,row});
  }
  const distinct=[...new Map(found.map(x=>[key(x.home)+'::'+x.row.id,x])).values()];
  if(distinct.length!==1)return {source:'native-codex',observed:false,ambiguous:distinct.length>1,nativeSessionCount:distinct.length,completed:false,active:null,quiescent:false,model:null,effort:null,fast:null,goal:null,sessionId:null,worktreePath:worker.worktreePath};
  const {home,row}=distinct[0];let goal=null;
  const goalFile=path.join(home,'goals_1.sqlite');if(await fileExists(goalFile))goal=readDb(goalFile,db=>db.prepare('SELECT thread_id,goal_id,objective,status,updated_at_ms FROM thread_goals WHERE thread_id=?').get(row.id)||null);
  const context=await contextEvidence(row.rollout_path);let authMode=null;
  const authFile=path.join(home,'auth.json');if(await fileExists(authFile)){
    // Return classification only. No credential material enters receipts or logs.
    try{const auth=JSON.parse(await readFile(authFile,'utf8'));authMode=auth.auth_mode??(auth.OPENAI_API_KEY?'apikey':auth.tokens?'chatgpt':null);}catch{}
  }
  const state=dispatchState(receipt);
  const completed=['completed','succeeded','done','finished'].includes(state);
  const quiescent=completed||['stopped','released'].includes(state);
  const evidence={source:'native-codex-databases-and-turn-context',observed:true,sessionId:row.id,home,worktreePath:row.cwd,model:context.model||row.model,effort:context.effort||row.reasoning_effort,fast:context.fast??null,serviceTier:context.tier,goal:goal?.objective??null,goalStatus:goal?.status??null,nativeGoalVerified:!!goal,goalSource:goal?'native':null,authMode,completed,active:quiescent?false:(state==='running'?true:null),quiescent,dispatchState:state,contextHash:context.contextHash??null,observedAt:new Date().toISOString()};
  return {...evidence,evidenceId:digest({...evidence,observedAt:undefined})};
}
