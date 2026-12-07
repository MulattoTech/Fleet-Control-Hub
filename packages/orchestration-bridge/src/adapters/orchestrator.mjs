import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync, backup } from 'node:sqlite';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspectWorktree, captureWorktree } from '../git-preservation.mjs';
import { atomicJson, bridgeError, digest, hashFile, pathKey, readJson, redact, safeId } from '../shared.mjs';

const exec = promisify(execFile);
const SOURCE_COLUMNS = ['id','project_id','kind','harness','activity_state','is_terminated','branch','workspace_path','workspace_repo_path','agent_session_id','provider_conversation_id','conversation_checkpoint_native_id','native_transcript_path','prompt','latest_user_prompt','model','effort','revision','runtime_launch_id','controller_generation','session_mode','launch_options','display_name','issue_id','updated_at','conversation_checkpoint_state','conversation_checkpoint_unsettled'];

function readRows(file, callback) {
  const db=new DatabaseSync(file,{readOnly:true});
  try { db.exec('PRAGMA query_only=ON; BEGIN'); return callback(db); }
  finally { db.close(); }
}
function tableExists(db,name) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); }
async function exists(file) { try {await stat(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;} }
function safeLaunchOptions(value) { if(!value)return null;try{return redact(JSON.parse(value));}catch{return '[unparsed launch options omitted]';} }

/** Read-only source adapter. Every source CLI call is a fixed inspection command. */
export class OrchestratorAdapter {
  constructor({id,executable,dataDir,runFile,port,codexHome,projectIds=['mjobs'],stateDir,expectedBinarySha256,expectedRuntimeBinarySha256,run=exec}) {
    for(const value of [executable,dataDir,runFile,codexHome,stateDir]) if(!path.isAbsolute(value)) throw bridgeError('INVALID_CONFIG','Source paths must be absolute.');
    if(!Number.isInteger(port)||port<1||port>65535)throw bridgeError('INVALID_CONFIG','Invalid source port.');
    this.config={id:safeId(id),executable,dataDir,runFile,port,codexHome,projectIds,stateDir,expectedBinarySha256,expectedRuntimeBinarySha256};this.run=run;
    this.instanceId=digest({id,dataDir:pathKey(dataDir),runFile:pathKey(runFile),port}).slice(0,32);
  }
  async cli(args) {
    const c=this.config, env={...process.env,AO_DATA_DIR:c.dataDir,AO_RUN_FILE:c.runFile,AO_PORT:String(c.port),DO_NOT_TRACK:'1'};
    // Source inspection must not impersonate an existing worker or inherit its token.
    for(const key of ['AO_SESSION_ID','AO_PROJECT_ID','AO_TOKEN'])delete env[key];
    try {const r=await this.run(c.executable,args,{env,shell:false,windowsHide:true,encoding:'utf8',timeout:15000,maxBuffer:8*1024*1024});return JSON.parse(r.stdout);}
    catch {throw bridgeError('SOURCE_UNAVAILABLE','The configured source CLI inspection failed.');}
  }
  async status() {
    const c=this.config;const s=await this.cli(['status','--json']);
    const binarySha256=await hashFile(c.executable);
    const identityMatches=s.port===c.port&&pathKey(s.dataDir||'')===pathKey(c.dataDir)&&pathKey(s.runFile||'')===pathKey(c.runFile);
    let runtimeBinarySha256=null;try{if(s.executablePath)runtimeBinarySha256=await hashFile(s.executablePath);}catch{}
    const binaryMatches=(!c.expectedBinarySha256||binarySha256===c.expectedBinarySha256)&&runtimeBinarySha256===(c.expectedRuntimeBinarySha256||c.expectedBinarySha256||binarySha256);
    return {...redact(s),provider:'orchestrator',id:c.id,instanceId:this.instanceId,available:s.state==='ready'&&s.health==='ok'&&identityMatches&&binaryMatches,identityMatches,binaryMatches,binarySha256,runtimeBinarySha256};
  }
  async requireIdentity() {const s=await this.status();if(!s.available)throw bridgeError('SOURCE_IDENTITY_MISMATCH','The configured source instance is not ready or its identity changed.');return s;}
  capabilities() {return {provider:'orchestrator',readOnly:true,enumerate:true,export:true,durableFence:false,proveQuiescent:false,nativeSessionResume:false,evidence:'Installed CLI and source inspected; no qualified persistent per-worker dispatch/recovery exclusion. Source mutation is disabled.'};}
  requireProject(projectId) {safeId(projectId);if(!this.config.projectIds.includes(projectId))throw bridgeError('PROJECT_NOT_ALLOWED','Project is outside this bridge configuration.');}
  async listProjects() {await this.requireIdentity();const r=await this.cli(['project','ls','--json']);return (r.projects??[]).filter(p=>this.config.projectIds.includes(p.id)).map(p=>({...p,provider:'orchestrator',instanceId:this.instanceId}));}
  readMetadata(projectId) {
    this.requireProject(projectId);
    return readRows(path.join(this.config.dataDir,'ao.db'),db=>{
      const cols=new Set(db.prepare('PRAGMA table_info(sessions)').all().map(c=>c.name));
      for(const col of ['id','project_id','workspace_path','provider_conversation_id','revision'])if(!cols.has(col))throw bridgeError('SOURCE_SCHEMA_UNSUPPORTED','Source session schema has not been qualified.');
      const project=db.prepare('SELECT id,path,repo_origin_url,display_name,config FROM projects WHERE id=?').get(projectId);
      if(!project)throw bridgeError('PROJECT_NOT_FOUND','Configured source project was not found.');
      const sessions=db.prepare(`SELECT ${SOURCE_COLUMNS.filter(c=>cols.has(c)).join(',')} FROM sessions WHERE project_id=? AND is_terminated=0 ORDER BY id`).all(projectId);
      const worktrees=db.prepare('SELECT sw.* FROM session_worktrees sw JOIN sessions s ON s.id=sw.session_id WHERE s.project_id=? AND s.is_terminated=0').all(projectId);
      const native=tableExists(db,'agent_native_sessions')?db.prepare('SELECT ao_session_id,harness,config_dir,native_session_id,transcript_path FROM agent_native_sessions WHERE ao_session_id IN (SELECT id FROM sessions WHERE project_id=?)').all(projectId):[];
      const accounts=tableExists(db,'session_agent_accounts')?db.prepare('SELECT session_id,provider,account_id FROM session_agent_accounts WHERE session_id IN (SELECT id FROM sessions WHERE project_id=?)').all(projectId):[];
      return {project:{id:project.id,root:project.path,repository:project.repo_origin_url,name:project.display_name,config:redact(JSON.parse(project.config||'{}'))},sessions,worktrees,native,accounts};
    });
  }
  async readNative(home, ids) {
    const threads=new Map(),goals=new Map();
    const state=path.join(home,'state_5.sqlite'),goalFile=path.join(home,'goals_1.sqlite');
    if(await exists(state))readRows(state,db=>{
      if(!tableExists(db,'threads'))return;
      const cols=new Set(db.prepare('PRAGMA table_info(threads)').all().map(c=>c.name));
      const fields=['id','rollout_path','cwd','model','reasoning_effort','cli_version','updated_at','history_mode'].filter(c=>cols.has(c));
      const q=db.prepare(`SELECT ${fields.join(',')} FROM threads WHERE id=?`);
      for(const id of ids){const r=q.get(id);if(r)threads.set(id,r);}
    });
    if(await exists(goalFile))readRows(goalFile,db=>{
      if(!tableExists(db,'thread_goals'))return;
      const q=db.prepare('SELECT thread_id,goal_id,objective,status,token_budget,tokens_used,time_used_seconds,created_at_ms,updated_at_ms FROM thread_goals WHERE thread_id=?');
      for(const id of ids){const r=q.get(id);if(r)goals.set(id,r);}
    });
    return {threads,goals};
  }
  async snapshot(projectId,workerIds) {
    await this.requireIdentity();const metadata=this.readMetadata(projectId);
    const selection=workerIds?.length?new Set(workerIds):null;
    if(selection)for(const id of selection)if(!metadata.sessions.some(s=>s.id===id))throw bridgeError('WORKER_NOT_FOUND','A selected source worker is missing.');
    const rows=metadata.sessions.filter(s=>!selection||selection.has(s.id));
    const identities=rows.map(s=>s.provider_conversation_id||s.agent_session_id||s.conversation_checkpoint_native_id).filter(Boolean);
    const native=await this.readNative(this.config.codexHome,identities);
    const workers=[];
    for(const row of rows){
      const nativeId=row.provider_conversation_id||row.agent_session_id||row.conversation_checkpoint_native_id||null;
      const registered=metadata.native.find(n=>n.ao_session_id===row.id&&n.native_session_id===nativeId);
      const home=registered?.config_dir||this.config.codexHome;
      const nativeInfo=pathKey(home)===pathKey(this.config.codexHome)?native:await this.readNative(home,[nativeId].filter(Boolean));
      const thread=nativeInfo.threads.get(nativeId),goal=nativeInfo.goals.get(nativeId);
      const workspace=row.workspace_path||metadata.worktrees.find(w=>w.session_id===row.id)?.worktree_path;
      let worktree;
      try{worktree=await inspectWorktree(workspace);}catch(e){worktree={path:workspace,canonicalPath:workspace,complete:false,errorCode:e.code||'WORKTREE_UNAVAILABLE'};}
      workers.push({id:row.id,displayName:row.display_name,role:row.kind,status:row.activity_state,model:row.model||thread?.model||null,effort:row.effort||thread?.reasoning_effort||null,fast:null,
        goal:goal?.objective||null,nativeGoal:goal||null,assignment:row.prompt||null,latestUserPrompt:row.latest_user_prompt||null,sourceRevision:row.revision,
        session:{provider:row.harness,id:nativeId,home,cwd:thread?.cwd||workspace,nativeRecordFound:!!thread,cliVersion:thread?.cli_version||null,historyMode:thread?.history_mode||null,transcriptPath:thread?.rollout_path||registered?.transcript_path||row.native_transcript_path||null},
        worktree,account:metadata.accounts.find(a=>a.session_id===row.id)||null,checkpoint:{state:row.conversation_checkpoint_state,unsettled:row.conversation_checkpoint_unsettled},
        sourceRecord:{...redact(row),launch_options:safeLaunchOptions(row.launch_options)}});
    }
    const fingerprint=digest({instanceId:this.instanceId,projectId,workers:workers.map(w=>({id:w.id,goal:w.goal,model:w.model,effort:w.effort,fast:w.fast,session:w.session,worktree:w.worktree,sourceRevision:w.sourceRevision,status:w.status}))});
    return {schemaVersion:1,instanceId:this.instanceId,project:metadata.project,workers,fingerprint,observedAt:new Date().toISOString(),sourceProfile:{dataDir:this.config.dataDir,codexHome:this.config.codexHome,credentials:'remain-in-place'}};
  }
  async listAgents(projectId){this.requireProject(projectId);await this.requireIdentity();const data=await this.cli(['session','ls','--project',projectId,'--all','--json']);return (data.data??[]).map(s=>({...s,provider:'orchestrator',instanceId:this.instanceId}));}
  async campaignStatus(){const f=path.join(this.config.dataDir,'campaign','status.json');return await exists(f)?redact(await readJson(f)):null;}
  async exportProject(projectId) {
    const snapshot=await this.snapshot(projectId),exportId='export-'+randomUUID(),directory=path.join(this.config.stateDir,'exports',exportId);
    await mkdir(directory,{recursive:true,mode:0o700});
    const artifacts=[],errors=[];const roots=new Map();
    for(const w of snapshot.workers){
      if(w.session.provider==='codex'&&(!w.session.id||!w.session.nativeRecordFound))errors.push({code:'MISSING_NATIVE_SESSION',workerId:w.id});
      if(w.session.provider==='codex'&&!w.goal)errors.push({code:'MISSING_NATIVE_GOAL',workerId:w.id});
      if(w.session.provider==='codex'&&!w.session.transcriptPath&&!w.session.historyMode)errors.push({code:'MISSING_NATIVE_HISTORY',workerId:w.id});
    }
    for(const w of snapshot.workers){if(w.worktree?.path)roots.set(pathKey(w.worktree.path),w.worktree.path);}
    roots.set(pathKey(snapshot.project.root),snapshot.project.root);
    for(const root of roots.values()){
      try{const result=await captureWorktree(root,path.join(directory,'worktrees',digest(pathKey(root)).slice(0,20)));artifacts.push({kind:'worktree',path:root,...result.backup});if(!result.backup.complete||!result.backup.stable)errors.push({code:'WORKTREE_CAPTURE_INCOMPLETE',path:root});}
      catch(e){errors.push({code:e.code||'WORKTREE_CAPTURE_FAILED',path:root});}
    }
    // Copy only the exact provider-native transcripts referenced by the selected records.
    // Auth files and whole profile directories are never copied to the destination.
    const transcripts=new Set();
    for(const w of snapshot.workers){const file=w.session.transcriptPath;if(!file||transcripts.has(file))continue;transcripts.add(file);
      try{
        const resolved=await realpath(file),allowed=await realpath(path.join(w.session.home,'sessions'));
        const rel=path.relative(allowed,resolved);if(rel.startsWith('..')||path.isAbsolute(rel))throw bridgeError('TRANSCRIPT_OUTSIDE_PROFILE','Native transcript is outside the configured session directory.');
        const before=await stat(resolved);if(!before.isFile()||before.size>256*1024*1024)throw bridgeError('TRANSCRIPT_SIZE_LIMIT','Transcript exceeds snapshot bound.');
        const target=path.join(directory,'native',digest(resolved)+'.jsonl');await mkdir(path.dirname(target),{recursive:true,mode:0o700});await copyFile(resolved,target);
        const after=await stat(resolved),stable=before.size===after.size&&before.mtimeMs===after.mtimeMs;
        artifacts.push({kind:'native-transcript',sessionId:w.session.id,path:target,bytes:before.size,sha256:await hashFile(target),stable});
        if(!stable)errors.push({code:'TRANSCRIPT_CHANGED_DURING_CAPTURE',sessionId:w.session.id});
      }catch(e){errors.push({code:e.code||'TRANSCRIPT_CAPTURE_FAILED',sessionId:w.session.id});}
    }
    // SQLite's online backup API includes committed WAL contents without checkpointing
    // or modifying the live source. These stores contain conversations/goals, not auth.
    for(const home of new Set(snapshot.workers.map(w=>w.session.home))){
      for(const name of ['state_5.sqlite','goals_1.sqlite','thread_history_1.sqlite','queue_1.sqlite']){
        const source=path.join(home,name);if(!await exists(source))continue;
        let db;
        try{
          const info=await stat(source);if(info.size>1024*1024*1024)throw bridgeError('NATIVE_DATABASE_SIZE_LIMIT','Native database exceeds backup limit.');
          const destination=path.join(directory,'native-stores',digest(pathKey(home)).slice(0,20),name);await mkdir(path.dirname(destination),{recursive:true,mode:0o700});
          db=new DatabaseSync(source,{readOnly:true});await backup(db,destination);db.close();db=null;
          const check=new DatabaseSync(destination,{readOnly:true});const integrity=check.prepare('PRAGMA quick_check').get();check.close();
          if(Object.values(integrity)[0]!=='ok')throw bridgeError('NATIVE_DATABASE_INTEGRITY','Native database backup failed integrity check.');
          artifacts.push({kind:'native-database',name,profileReference:home,path:destination,sha256:await hashFile(destination),consistentDatabaseSnapshot:true});
        }catch(e){errors.push({code:e.code||'NATIVE_DATABASE_BACKUP_FAILED',name});}finally{db?.close();}
      }
    }
    const campaign=await this.campaignStatus();
    const manifest={...snapshot,exportId,artifacts,errors,campaign,complete:errors.length===0,captureType:'live-non-atomic',credentials:'remain-in-place; not exported',ignoredFiles:'remain in original worktrees; not exported',sourceMutation:false,createdAt:new Date().toISOString()};
    const sha256=digest(manifest),manifestPath=path.join(directory,'manifest-'+sha256+'.json');
    await writeFile(manifestPath,JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
    return {exportId,directory,manifestPath,sha256,complete:manifest.complete,sessionCount:snapshot.workers.length,worktreeCount:roots.size,artifactCount:artifacts.length,errors,captureType:manifest.captureType,sourceMutation:false};
  }
  fence(){throw bridgeError('SOURCE_FENCE_UNSUPPORTED','No source dispatch/recovery exclusion has been qualified.');}
  verifyFence(){return {fenced:false,quiescent:false,reason:'source-fence-unqualified'};}
  releaseFence(){throw bridgeError('SOURCE_FENCE_UNSUPPORTED','This adapter does not mutate source ownership.');}
}
