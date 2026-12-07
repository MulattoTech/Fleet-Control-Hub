import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { OrchestratorAdapter } from '../src/adapters/orchestrator.mjs';
import { hashFile } from '../src/shared.mjs';

const execute = promisify(execFile);
async function git(root, ...args) {
  return execute('git', ['-C', root, ...args], { shell: false, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'bridge-source-test-'));
  const root = path.join(dir, 'repo'), dataDir = path.join(dir, 'ao-data'), codexHome = path.join(dir, 'codex'), stateDir = path.join(dir, 'bridge-state');
  for (const location of [root, dataDir, codexHome]) await fs.mkdir(location);
  await git(root, 'init', '--initial-branch=main');
  await git(root, 'config', 'user.name', 'Bridge Test');
  await git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  await git(root, 'config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(root, 'README.md'), 'source fixture\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Fixture base');
  const executable = path.join(dir, 'ao.exe'), runFile = path.join(dir, 'running.json');
  await fs.writeFile(executable, 'fixture pinned source executable');
  await fs.writeFile(runFile, '{}');
  const transcript = path.join(codexHome, 'sessions', 'rollout-thread-1.jsonl');
  await fs.mkdir(path.dirname(transcript));
  await fs.writeFile(transcript, JSON.stringify({ type: 'session_meta', payload: { id: 'thread-1', cwd: root } }) + '\n');
  await fs.writeFile(path.join(codexHome, 'auth.json'), 'NATIVE_AUTH_SECRET_DO_NOT_EXPORT');
  await fs.writeFile(path.join(dataDir, 'cloud-auth.bin'), 'SOURCE_AUTH_SECRET_DO_NOT_EXPORT');
  const ao = new DatabaseSync(path.join(dataDir, 'ao.db'));
  ao.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY,path TEXT,repo_origin_url TEXT,display_name TEXT,config TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,project_id TEXT,kind TEXT,harness TEXT,activity_state TEXT,is_terminated INTEGER,branch TEXT,workspace_path TEXT,workspace_repo_path TEXT,agent_session_id TEXT,provider_conversation_id TEXT,conversation_checkpoint_native_id TEXT,native_transcript_path TEXT,prompt TEXT,latest_user_prompt TEXT,model TEXT,effort TEXT,revision INTEGER,runtime_launch_id TEXT,controller_generation INTEGER,session_mode TEXT,launch_options TEXT,display_name TEXT,issue_id TEXT,updated_at TEXT,conversation_checkpoint_state TEXT,conversation_checkpoint_unsettled INTEGER);
    CREATE TABLE session_worktrees(session_id TEXT,worktree_path TEXT);
    CREATE TABLE agent_native_sessions(ao_session_id TEXT,harness TEXT,config_dir TEXT,native_session_id TEXT,transcript_path TEXT);
    CREATE TABLE session_agent_accounts(session_id TEXT,provider TEXT,account_id TEXT);`);
  ao.prepare('INSERT INTO projects VALUES(?,?,?,?,?)').run('mjobs', root, 'https://github.com/example/mjobs.git', 'MJobs fixture', JSON.stringify({ apiKey: 'PROJECT_CONFIG_SECRET', worker: { model: 'gpt-6-luna' } }));
  ao.prepare('INSERT INTO sessions(id,project_id,kind,harness,activity_state,is_terminated,branch,workspace_path,agent_session_id,provider_conversation_id,prompt,latest_user_prompt,model,effort,revision,launch_options) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('mjobs-1','mjobs','worker','codex','idle',0,'main',root,'thread-1','thread-1','Assignment text, not the native goal','Recent steering','gpt-6-luna','medium',7,JSON.stringify({ env: { OPENAI_API_KEY: 'LAUNCH_OPTION_SECRET' }, effort: 'medium' }));
  ao.prepare('INSERT INTO session_worktrees VALUES(?,?)').run('mjobs-1',root);
  ao.prepare('INSERT INTO agent_native_sessions VALUES(?,?,?,?,?)').run('mjobs-1','codex',codexHome,'thread-1',transcript);
  ao.prepare('INSERT INTO session_agent_accounts VALUES(?,?,?)').run('mjobs-1','codex','account-reference-only');
  ao.close();
  const native = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  native.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,model TEXT,reasoning_effort TEXT,cli_version TEXT,updated_at INTEGER,history_mode TEXT);');
  native.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)').run('thread-1',transcript,root,'gpt-6-luna','medium','0.172.0',1,'persistent');
  const goals = new DatabaseSync(path.join(codexHome, 'goals_1.sqlite'));
  goals.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE thread_goals(thread_id TEXT PRIMARY KEY,goal_id TEXT,objective TEXT,status TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,created_at_ms INTEGER,updated_at_ms INTEGER);');
  goals.prepare('INSERT INTO thread_goals VALUES(?,?,?,?,?,?,?,?,?)').run('thread-1','goal-1','Exact native /goal objective','active',20000,300,20,1,2);
  const calls = [];
  const status = { state: 'ready', health: 'ok', ready: 'ready', port: 43862, dataDir, runFile, executablePath: executable, pid: 1234 };
  const run = async (program,args,options) => {
    calls.push({program,args:[...args],options});
    if (args.join(' ') === 'status --json') return { stdout: JSON.stringify(status) };
    if (args.join(' ') === 'project ls --json') return { stdout: JSON.stringify({ projects: [{id:'mjobs'},{id:'unrelated'}] }) };
    if (args.join(' ') === 'session ls --project mjobs --all --json') return { stdout: JSON.stringify({data:[{id:'mjobs-1',model:'gpt-6-luna'}]}) };
    throw new Error('Unexpected source command');
  };
  const adapter = new OrchestratorAdapter({id:'fixture-api',executable,dataDir,runFile,port:43862,codexHome,stateDir,expectedBinarySha256:await hashFile(executable),run});
  t.after(async () => { native.close(); goals.close(); await fs.rm(dir,{recursive:true,force:true}); });
  return {dir,root,dataDir,codexHome,stateDir,executable,runFile,transcript,adapter,calls,status,native,goals};
}

test('source inspection binds exact instance and executes only read-only CLI calls', async t => {
  const f = await fixture(t);
  const prior = process.env.AO_SESSION_ID;
  process.env.AO_SESSION_ID = 'unrelated-agent';
  try {
    assert.equal((await f.adapter.status()).available, true);
    assert.equal((await f.adapter.listProjects()).length, 1);
    assert.equal((await f.adapter.listAgents('mjobs')).length, 1);
    assert.throws(() => f.adapter.fence(), { code: 'SOURCE_FENCE_UNSUPPORTED' });
    assert.deepEqual(f.adapter.verifyFence(), {fenced:false,quiescent:false,reason:'source-fence-unqualified'});
    assert.throws(() => f.adapter.releaseFence(), { code: 'SOURCE_FENCE_UNSUPPORTED' });
  } finally {
    if (prior === undefined) delete process.env.AO_SESSION_ID; else process.env.AO_SESSION_ID = prior;
  }
  const allowed = new Set(['status --json','project ls --json','session ls --project mjobs --all --json']);
  for (const call of f.calls) {
    assert.ok(allowed.has(call.args.join(' ')));
    assert.equal(call.options.shell,false);
    assert.equal(call.options.env.AO_SESSION_ID,undefined);
    assert.equal(call.options.env.AO_DATA_DIR,f.dataDir);
    assert.equal(call.options.env.AO_RUN_FILE,f.runFile);
  }
});

test('source identity mismatch stops inspection before metadata or mutation', async t => {
  const f = await fixture(t);
  f.status.dataDir = path.join(f.dir,'other-instance');
  await assert.rejects(f.adapter.snapshot('mjobs'),{code:'SOURCE_IDENTITY_MISMATCH'});
  assert.deepEqual(f.calls.map(call=>call.args),[['status','--json']]);
});

test('running daemon replacement and upstream availability spoof cannot defeat pinned identity', async t => {
  const f = await fixture(t);
  f.status.executablePath = path.join(f.dir,'replacement-ao.exe');
  f.status.available = true;
  f.status.identityMatches = true;
  await assert.rejects(f.adapter.requireIdentity(),{code:'SOURCE_IDENTITY_MISMATCH'});
});

test('native session and /goal remain separate from assignment text and auth secrets', async t => {
  const f = await fixture(t);
  const snapshot = await f.adapter.snapshot('mjobs',['mjobs-1']);
  assert.equal(snapshot.workers.length,1);
  const worker = snapshot.workers[0];
  assert.equal(worker.session.id,'thread-1');
  assert.equal(worker.session.home,f.codexHome);
  assert.equal(worker.session.cwd,f.root);
  assert.equal(worker.session.nativeRecordFound,true);
  assert.equal(worker.goal,'Exact native /goal objective');
  assert.equal(worker.nativeGoal.goal_id,'goal-1');
  assert.equal(worker.assignment,'Assignment text, not the native goal');
  assert.equal(worker.model,'gpt-6-luna');
  assert.equal(worker.effort,'medium');
  assert.equal(worker.fast,null);
  assert.equal(worker.worktree.complete,true);
  assert.ok(!JSON.stringify(snapshot).includes('PROJECT_CONFIG_SECRET'));
  assert.ok(!JSON.stringify(snapshot).includes('LAUNCH_OPTION_SECRET'));
});

test('project export excludes auth files and online SQLite backup includes committed WAL contents', async t => {
  const f = await fixture(t);
  f.native.prepare('UPDATE threads SET cli_version=? WHERE id=?').run('wal-only-version','thread-1');
  f.goals.prepare('UPDATE thread_goals SET objective=? WHERE thread_id=?').run('Goal committed to WAL','thread-1');
  assert.ok((await fs.stat(path.join(f.codexHome,'state_5.sqlite-wal'))).size>0);
  const indexBefore = await hashFile(path.join(f.root,'.git','index'));
  const exported = await f.adapter.exportProject('mjobs');
  assert.equal(exported.complete,true);
  assert.equal(exported.sourceMutation,false);
  assert.equal(exported.captureType,'live-non-atomic');
  const manifest=JSON.parse(await fs.readFile(exported.manifestPath,'utf8'));
  assert.equal(manifest.workers[0].goal,'Goal committed to WAL');
  const store=manifest.artifacts.find(item=>item.kind==='native-database'&&item.name==='state_5.sqlite');
  assert.ok(store);
  const copy=new DatabaseSync(store.path,{readOnly:true});
  try { assert.equal(copy.prepare('SELECT cli_version FROM threads WHERE id=?').get('thread-1').cli_version,'wal-only-version'); }
  finally { copy.close(); }
  assert.equal(await hashFile(path.join(f.root,'.git','index')),indexBefore);
  assert.equal(await fs.readFile(path.join(f.codexHome,'auth.json'),'utf8'),'NATIVE_AUTH_SECRET_DO_NOT_EXPORT');
  const names=await fs.readdir(exported.directory,{recursive:true});
  assert.ok(!names.some(name=>String(name).includes('auth.json')||String(name).includes('cloud-auth.bin')));
  assert.ok(!JSON.stringify(manifest).includes('NATIVE_AUTH_SECRET_DO_NOT_EXPORT'));
  assert.ok(!JSON.stringify(manifest).includes('SOURCE_AUTH_SECRET_DO_NOT_EXPORT'));
  assert.ok(!JSON.stringify(manifest).includes('LAUNCH_OPTION_SECRET'));
});

test('missing native preservation evidence cannot yield a complete export', async t => {
  const f = await fixture(t);
  f.native.prepare('DELETE FROM threads WHERE id=?').run('thread-1');
  f.goals.prepare('DELETE FROM thread_goals WHERE thread_id=?').run('thread-1');
  const exported=await f.adapter.exportProject('mjobs');
  assert.equal(exported.complete,false);
  assert.ok(exported.errors.length>0);
});

test('native transcript outside the provider sessions directory is held and never copied', async t => {
  const f = await fixture(t);
  const authFile=path.join(f.codexHome,'auth.json');
  f.native.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(authFile,'thread-1');
  const exported=await f.adapter.exportProject('mjobs');
  assert.equal(exported.complete,false);
  assert.ok(exported.errors.some(error=>error.code==='TRANSCRIPT_OUTSIDE_PROFILE'));
  const manifest=JSON.parse(await fs.readFile(exported.manifestPath,'utf8'));
  assert.equal(manifest.artifacts.filter(item=>item.kind==='native-transcript').length,0);
});
