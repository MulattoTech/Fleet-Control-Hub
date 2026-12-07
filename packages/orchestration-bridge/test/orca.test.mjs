import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OrcaAdapter } from '../src/adapters/orca.mjs';

function reply(result) { return { stdout: JSON.stringify({ ok: true, result }), stderr: '' }; }

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'mtech-orca-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = path.join(directory, 'project');
  const worktree = path.join(directory, 'worktree');
  await mkdir(project);
  await mkdir(worktree);
  const calls = [];
  const state = { registered: true, visibility: 'hide', version: '1.4.294', ...overrides };
  const profileDir = path.join(directory, 'profile');
  const profileData = path.join(profileDir, 'profiles', 'local-default');
  await mkdir(profileData, { recursive: true });
  await writeFile(path.join(profileDir, 'orca-profile-index.json'), JSON.stringify({ schemaVersion: 1, activeProfileId: 'local-default', profiles: [{ id: 'local-default', kind: 'local' }] }));
  const metadataPath = path.join(profileData, 'profile-state.db');
  await writeFile(`${metadataPath}.authority`, 'sqlite\n');
  let revision = 0;
  const syncMetadata = () => {
    const database = new DatabaseSync(metadataPath);
    try {
      database.exec(`PRAGMA user_version=3;
        CREATE TABLE IF NOT EXISTS profile_state_meta (key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS profile_state_documents (domain TEXT PRIMARY KEY NOT NULL,payload TEXT NOT NULL,domain_version INTEGER NOT NULL,revision INTEGER NOT NULL,updated_at INTEGER NOT NULL,content_hash TEXT NOT NULL);`);
      const payload = JSON.stringify(state.registered ? [{ id: 'repo_1', path: project, ...(state.visibility === 'inherit' ? {} : { externalWorktreeVisibility: state.visibility }) }] : []);
      revision += 1;
      database.prepare('INSERT OR REPLACE INTO profile_state_meta (key,value) VALUES (?,?)').run('profile_id', 'local-default');
      database.prepare('INSERT OR REPLACE INTO profile_state_meta (key,value) VALUES (?,?)').run('revision', String(revision));
      database.prepare('INSERT OR REPLACE INTO profile_state_documents VALUES (?,?,?,?,?,?)').run('repos', payload, 1, revision, Date.now(), createHash('sha256').update(payload).digest('hex'));
    } finally { database.close(); }
  };
  for (const name of ['registered', 'visibility']) {
    let value = state[name];
    Object.defineProperty(state, name, { enumerable: true, get: () => value, set: (next) => { value = next; syncMetadata(); } });
  }
  syncMetadata();
  const cliVisibility = () => state.visibility === 'inherit' ? 'hide' : state.visibility;
  const run = async (executable, args, options) => {
    calls.push({ executable, args, options });
    if (state.run) return state.run(executable, args, options, calls);
    if (args[0] === '--version') return { stdout: `orca ${state.version}\n` };
    const name = args.slice(0, 2).join(' ');
    if (args[0] === 'status') return reply({ app: { running: true }, runtime: { reachable: true, runtimeId: 'runtime-test', appVersion: state.runtimeVersion ?? state.version, capabilities: ['orchestration.worker-auto-release.v1'] } });
    if (name === 'repo list') return reply({ repos: state.registered ? [{ id: 'repo_1', name: 'MJobs', path: project, externalWorktreeVisibility: cliVisibility() }] : [] });
    if (name === 'repo show') return reply({ repo: { id: 'repo_1', path: project, externalWorktreeVisibility: cliVisibility() } });
    if (name === 'repo add') { state.registered = true; return reply({ repo: { id: 'repo_1', path: project } }); }
    if (name === 'repo set') {
      state.visibility = args[args.indexOf('--external-worktree-visibility') + 1];
      return reply({ repo: { id: 'repo_1', path: project, externalWorktreeVisibility: cliVisibility() } });
    }
    if (name === 'worktree show') {
      const target = args[args.indexOf('--worktree') + 1].slice('path:'.length);
      return reply({ worktree: { id: 'wt_1', path: state.wrongWorktree ?? target, branch: 'agent/task' } });
    }
    if (name === 'worktree list') return reply({ worktrees: [{ id: 'wt_1', path: worktree }] });
    if (name === 'agent list') return reply({ agents: [{ id: 'orca_session_id:session_1', agent: 'codex', state: 'idle' }] });
    if (name === 'agent models') return reply({ models: [{ id: 'verified-luna-model', label: 'Luna' }], origin: 'provider', timestamp: '2026-12-07T05:00:00Z' });
    if (name === 'terminal create') return reply({ terminal: { handle: 'term_bridge_1' } });
    if (name === 'orchestration run-create') return reply({ run: { id: 'run_bridge_1' } });
    if (name === 'orchestration task-create') return reply({ task: { id: 'task_bridge_1' } });
    if (name === 'orchestration worker-start') return reply({ dispatchId: 'dispatch_bridge_1', state: 'starting', launch: { effective: { agent: 'codex', model: 'verified-luna-model', effort: 'medium' } } });
    if (name === 'orchestration worker-stop') return reply({ dispatchId: 'dispatch_bridge_1', state: 'stop_unknown' });
    if (name === 'orchestration worker-show') return reply({ dispatchId: 'dispatch_bridge_1', state: 'ready' });
    throw new Error(`Unexpected test command: ${name}`);
  };
  const adapter = new OrcaAdapter({ executable: path.join(directory, 'orca.exe'), profileDir, stateDir: path.join(directory, 'state'), run });
  return { directory, project, worktree, adapter, calls, state, run, profileDir, metadataPath, syncMetadata };
}

test('discovery is explicit and never starts Orca; capability claims stay conservative', async (t) => {
  const { adapter, calls } = await fixture(t);
  assert.equal(calls.length, 0);
  const capabilities = await adapter.capabilities();
  assert.equal(capabilities.existingWorktreeAdoption, true);
  assert.equal(capabilities.nativeSessionResume, false);
  assert.equal(capabilities.durableSourceFence, false);
  assert.equal(capabilities.externalControlMcp, false);
  assert.equal(capabilities.requiresRunningDesktopOnWindows, true);
  assert.equal(calls.some((call) => ['open', 'serve'].includes(call.args[0])), false);
});

test('argv remain separate, shell is disabled, profile is pinned, and foreign Orca identity is removed', async (t) => {
  const { directory, run, calls } = await fixture(t);
  const prior = process.env.ORCA_TERMINAL_HANDLE;
  const priorRemote = process.env.ORCA_ENVIRONMENT;
  process.env.ORCA_TERMINAL_HANDLE = 'term_someone_else';
  process.env.ORCA_ENVIRONMENT = 'remote-unrelated';
  t.after(() => {
    if (prior === undefined) delete process.env.ORCA_TERMINAL_HANDLE; else process.env.ORCA_TERMINAL_HANDLE = prior;
    if (priorRemote === undefined) delete process.env.ORCA_ENVIRONMENT; else process.env.ORCA_ENVIRONMENT = priorRemote;
  });
  const cliEntry = path.join(directory, 'app path', 'index.js');
  const profileDir = path.join(directory, 'profile ; $(touch escaped)');
  const adapter = new OrcaAdapter({ executable: process.execPath, cliEntry, profileDir, stateDir: path.join(directory, 'other-state'), run: async (exe, args, opts) => { calls.push({ executable: exe, args, options: opts }); return reply({ worktrees: [] }); } });
  const literalRoot = path.join(directory, 'repo ; `echo hacked` $(touch escaped)');
  await adapter.listWorktrees(literalRoot);
  assert.deepEqual(calls[0].args, [cliEntry, 'worktree', 'list', '--repo', `path:${literalRoot}`, '--environment', 'local', '--json']);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.env.ORCA_USER_DATA_PATH, profileDir);
  assert.equal(calls[0].options.env.ORCA_TERMINAL_HANDLE, undefined);
  assert.equal(calls[0].options.env.ORCA_ENVIRONMENT, undefined);
  assert.ok(calls[0].options.maxBuffer <= 4 * 1024 * 1024);
  assert.ok(calls[0].options.timeout <= 120_000);
});

test('adoption proves exact paths and rollback restores metadata without deleting files or registrations', async (t) => {
  const { adapter, project, worktree, calls, state } = await fixture(t);
  const originalFile = path.join(worktree, 'uncommitted.txt');
  await writeFile(originalFile, 'keep my uncommitted work\n');
  const receipt = await adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [{ path: worktree }] });
  assert.equal(receipt.complete, true);
  assert.equal(receipt.previousVisibility, 'hide');
  assert.equal(receipt.recognizedWorktrees[0].path, worktree);
  assert.equal(state.visibility, 'show');
  // Forging a different root in the caller's object cannot redirect saved-receipt rollback.
  const rollback = await adapter.rollbackAdoption({ ...receipt, root: '/unrelated' });
  assert.equal(state.visibility, 'hide');
  assert.equal(rollback.status, 'rolled_back');
  assert.equal(rollback.rollback.worktreesDeleted, false);
  assert.equal(await readFile(originalFile, 'utf8'), 'keep my uncommitted work\n');
  assert.equal(calls.some((call) => call.args.includes('rm') || call.args.includes('remove') || call.args.includes('--run-hooks')), false);
  const before = calls.length;
  await adapter.rollbackAdoption(receipt.id);
  assert.equal(calls.length, before, 'rollback of a completed receipt is idempotent');
});

test('new repository registration is retained safely during rollback', async (t) => {
  const { adapter, project, worktree, state, calls } = await fixture(t, { registered: false, visibility: 'inherit' });
  const receipt = await adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] });
  assert.equal(receipt.registeredRepo, true);
  assert.equal(receipt.previousVisibility, 'inherit');
  const rollback = await adapter.rollbackAdoption(receipt);
  assert.equal(rollback.rollback.registrationRetained, true);
  assert.equal(state.registered, true);
  assert.equal(state.visibility, 'inherit');
  assert.equal(calls.filter((call) => call.args.slice(0, 2).join(' ') === 'repo add').length, 1);
});

test('an existing inherited override is preserved even when CLI responses project the hide default', async (t) => {
  const { adapter, project, worktree, state, calls } = await fixture(t, { visibility: 'inherit' });
  assert.equal((await adapter.listProjects())[0].externalWorktreeVisibility, 'hide');
  const receipt = await adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] });
  assert.equal(receipt.previousVisibility, 'inherit');
  assert.equal(receipt.visibilityBefore.source, 'orca-profile-state-sqlite');
  const result = await adapter.rollbackAdoption(receipt.id);
  assert.equal(result.status, 'rolled_back');
  assert.equal(result.rollback.confirmed, true);
  assert.equal(result.rollback.visibilityEvidence.explicitVisibility, 'inherit');
  assert.equal(state.visibility, 'inherit');
  const values = calls.filter((call) => call.args.slice(0, 2).join(' ') === 'repo set').map((call) => call.args[call.args.indexOf('--external-worktree-visibility') + 1]);
  assert.deepEqual(values, ['show', 'inherit'], 'inheritance must not become an explicit hide override');
});

test('a lost rollback receipt is reconciled from raw metadata without repeating the write', async (t) => {
  const { adapter, project, worktree, calls, metadataPath } = await fixture(t, { visibility: 'inherit' });
  const receipt = await adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] });
  const originalRun = adapter.run;
  adapter.run = async (executable, args, options) => {
    const result = await originalRun(executable, args, options);
    if (args.slice(0, 2).join(' ') === 'repo set') throw new Error('reply lost after the committed metadata update');
    return result;
  };
  await assert.rejects(adapter.rollbackAdoption(receipt.id), { code: 'orca_mutation_unknown' });
  const mutations = calls.filter((call) => call.args.slice(0, 2).join(' ') === 'repo set').length;
  adapter.run = originalRun;
  await assert.rejects(adapter.rollbackAdoption(receipt.id), { code: 'orca_rollback_unconfirmed' });
  const originalBytes = await readFile(metadataPath);
  const result = await adapter.reconcileAdoptionRollback({ ...receipt, root: '/forged-root' });
  assert.equal(result.status, 'rolled_back');
  assert.equal(result.rollback.confirmed, true);
  assert.equal(result.rollback.reconciled, true);
  assert.equal(result.rollback.visibilityEvidence.explicitVisibility, 'inherit');
  assert.equal(calls.filter((call) => call.args.slice(0, 2).join(' ') === 'repo set').length, mutations);
  assert.deepEqual(await readFile(metadataPath), originalBytes, 'reconciliation never writes Orca metadata');
});

test('legacy new-registration rollback can be observed, while an unproven old existing override cannot', async (t) => {
  for (const existedBefore of [false, true]) {
    const { adapter, project, worktree, directory, state, calls } = await fixture(t, { registered: existedBefore, visibility: 'inherit' });
    const receipt = await adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] });
    delete receipt.visibilityBefore;
    delete receipt.profileId;
    delete receipt.repoId;
    await writeFile(path.join(directory, 'state', 'adoptions', `${receipt.id}.json`), JSON.stringify(receipt));
    state.visibility = 'inherit';
    const mutations = calls.filter((call) => call.args.slice(0, 2).join(' ') === 'repo set').length;
    if (existedBefore) await assert.rejects(adapter.reconcileAdoptionRollback(receipt.id), { code: 'orca_prior_visibility_unqualified' });
    else assert.equal((await adapter.reconcileAdoptionRollback(receipt.id)).rollback.confirmed, true);
    assert.equal(calls.filter((call) => call.args.slice(0, 2).join(' ') === 'repo set').length, mutations);
  }
});

test('unconfirmed or conflicting raw visibility keeps reconciliation on hold with no mutation', async (t) => {
  const { adapter, project, worktree, directory, state, calls } = await fixture(t, { visibility: 'inherit' });
  const receipt = await adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] });
  const receiptFile = path.join(directory, 'state', 'adoptions', `${receipt.id}.json`);
  const savedBytes = await readFile(receiptFile);
  const mutations = calls.filter((call) => call.args.slice(0, 2).join(' ') === 'repo set').length;
  for (const visibility of ['show', 'hide']) {
    state.visibility = visibility;
    await assert.rejects(adapter.reconcileAdoptionRollback(receipt.id), { code: 'orca_rollback_unconfirmed' });
    assert.deepEqual(await readFile(receiptFile), savedBytes);
  }
  assert.equal(calls.filter((call) => call.args.slice(0, 2).join(' ') === 'repo set').length, mutations);
});

test('unknown profile schema, identity, digest or oversized metadata blocks adoption before writes', async (t) => {
  const corruptions = [
    (db) => db.exec('PRAGMA user_version=4'),
    (db) => db.prepare('UPDATE profile_state_meta SET value=? WHERE key=?').run('other-profile', 'profile_id'),
    (db) => db.prepare('UPDATE profile_state_documents SET content_hash=? WHERE domain=?').run('0'.repeat(64), 'repos'),
    (db) => db.prepare('UPDATE profile_state_documents SET payload=? WHERE domain=?').run(' '.repeat(4 * 1024 * 1024 + 1), 'repos'),
  ];
  for (const corrupt of corruptions) {
    const { adapter, project, worktree, metadataPath, calls } = await fixture(t);
    const database = new DatabaseSync(metadataPath);
    try { corrupt(database); } finally { database.close(); }
    await assert.rejects(adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] }), { code: 'orca_metadata_unqualified' });
    assert.equal(calls.some((call) => ['add', 'set'].includes(call.args[1])), false);
  }
});

test('version mismatch blocks every adoption mutation', async (t) => {
  const { adapter, project, worktree, calls } = await fixture(t, { version: '1.4.295' });
  await assert.rejects(adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] }), { code: 'orca_version_mismatch' });
  assert.equal(calls.some((call) => ['add', 'set'].includes(call.args[1])), false);
});

test('not_running status and mismatched runtime cannot be treated as mutation capabilities', async (t) => {
  const { adapter, project, worktree, calls } = await fixture(t);
  const originalRun = adapter.run;
  adapter.run = async (executable, args, options) => args[0] === 'status'
    ? reply({ app: { running: false }, runtime: { reachable: false, state: 'not_running', runtimeId: null } })
    : originalRun(executable, args, options);
  const capabilities = await adapter.capabilities();
  assert.equal(capabilities.available, false);
  assert.equal(capabilities.existingWorktreeAdoption, false);
  assert.equal(capabilities.workerLifecycle, false);
  await assert.rejects(adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] }), { code: 'orca_runtime_unavailable' });
  assert.equal(calls.some((call) => ['add', 'set'].includes(call.args[1])), false);
  adapter.run = async (executable, args, options) => args[0] === 'status'
    ? reply({ app: { running: true }, runtime: { reachable: true, appVersion: '1.4.293', runtimeId: 'other' } })
    : originalRun(executable, args, options);
  await assert.rejects(adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] }), { code: 'orca_runtime_version_mismatch' });
});

test('project executable hooks require exact digest review before any registration', async (t) => {
  const { adapter, project, worktree, calls } = await fixture(t);
  await writeFile(path.join(project, 'orca.yaml'), 'scripts:\n  setup: dangerous-unreviewed-command\n');
  await assert.rejects(adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] }), { code: 'orca_hook_review_required' });
  assert.equal(calls.length, 0);
  const inspection = await adapter.inspectProjectHooks(project, [worktree]);
  assert.equal(inspection.requiresReview, true);
  assert.ok(!JSON.stringify(inspection).includes('dangerous-unreviewed-command'));
  const receipt = await adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree], reviewedHookDigests: [inspection.files[0].sha256] });
  assert.equal(receipt.complete, true);
  assert.equal(calls.some((call) => call.args.includes('--setup') || call.args.includes('dangerous-unreviewed-command')), false);
});

test('unrecognized worktree leaves a recoverable receipt and never claims completed adoption', async (t) => {
  const { adapter, project, worktree, state } = await fixture(t, { wrongWorktree: '/another/worktree' });
  let receiptId;
  await assert.rejects(adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] }), (error) => {
    receiptId = error.details.receiptId;
    return error.code === 'orca_worktree_unrecognized' && Boolean(receiptId);
  });
  const restored = await adapter.rollbackAdoption(receiptId);
  assert.equal(restored.complete, false);
  assert.equal(state.visibility, 'hide');
});

test('rollback refuses a concurrent user metadata change', async (t) => {
  const { adapter, project, worktree, state } = await fixture(t, { visibility: 'hide' });
  const receipt = await adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] });
  state.visibility = 'inherit';
  await assert.rejects(adapter.rollbackAdoption(receipt), { code: 'orca_rollback_conflict' });
  assert.equal(state.visibility, 'inherit');
});

test('unknown mutation is not retried and stderr secrets are not surfaced', async (t) => {
  const { adapter, project, worktree, calls, state } = await fixture(t);
  const originalRun = adapter.run;
  adapter.run = async (executable, args, options) => {
    if (args.slice(0, 2).join(' ') === 'repo set') {
      calls.push({ executable, args, options });
      state.visibility = 'show';
      throw Object.assign(new Error('secret-token-should-never-escape'), { stderr: 'Bearer private-value', killed: true });
    }
    return originalRun(executable, args, options);
  };
  let receiptId;
  await assert.rejects(adapter.adoptWorktrees({ projectId: 'mjobs', root: project, worktrees: [worktree] }), (error) => {
    receiptId = error.details.receiptId;
    assert.ok(!JSON.stringify(error).includes('private-value'));
    assert.ok(!error.message.includes('secret-token'));
    return error.code === 'orca_mutation_unknown';
  });
  assert.equal(calls.filter((call) => call.args.slice(0, 2).join(' ') === 'repo set').length, 1);
  adapter.run = originalRun;
  const rollback = await adapter.rollbackAdoption(receiptId);
  assert.equal(rollback.status, 'rolled_back');
  assert.equal(state.visibility, 'hide');
});

test('a bridge-owned coordinator and verified live model are required for worker launch', async (t) => {
  const { adapter, worktree, directory, calls } = await fixture(t);
  await assert.rejects(adapter.createRun({ objective: 'Test pilot', from: 'term_existing_worker' }), { code: 'orca_unowned_coordinator' });
  const { handle } = await adapter.createTerminal(worktree);
  await adapter.createRun({ objective: 'Test pilot', from: handle });
  const specFile = path.join(directory, 'task-spec.md');
  await writeFile(specFile, '/goal Verify migration bridge.\n');
  await adapter.createTask({ runId: 'run_bridge_1', from: handle, title: 'Pilot worker', specFile });
  const request = { runId: 'run_bridge_1', taskId: 'task_bridge_1', from: handle, worktreePath: worktree, model: 'verified-luna-model' };
  await assert.rejects(adapter.startWorker({ ...request, model: 'unavailable' }), { code: 'orca_model_unavailable' });
  await assert.rejects(adapter.startWorker({ ...request, effort: 'high' }), { code: 'orca_pilot_policy' });
  const started = await adapter.startWorker(request);
  assert.equal(started.state, 'starting', 'starting is preserved instead of relabeled success');
  const startCalls = calls.filter((call) => call.args.slice(0, 2).join(' ') === 'orchestration worker-start');
  assert.equal(startCalls.length, 1);
  assert.ok(startCalls[0].args.includes('--keep-open'));
  assert.equal(startCalls[0].args[startCalls[0].args.indexOf('--effort') + 1], 'medium');
  const stopped = await adapter.stopWorker('dispatch_bridge_1');
  assert.equal(stopped.state, 'stop_unknown', 'uncertain stop is not relabeled stopped');
});

test('absolute paths and control-free identifiers reject malformed inputs before execution', async (t) => {
  const { adapter, calls } = await fixture(t);
  await assert.rejects(adapter.listWorktrees('relative/path'), { code: 'invalid_argument' });
  await assert.rejects(adapter.getWorker('dispatch_one\n--reset'), { code: 'invalid_argument' });
  assert.equal(calls.length, 0);
  await assert.rejects(adapter.rollbackAdoption('../../other'), { code: 'invalid_argument' });
});

test('runtime responses redact credential fields', async (t) => {
  const { adapter } = await fixture(t);
  adapter.run = async (_executable, args) => args[0] === '--version' ? { stdout: '1.4.294' } : reply({ app: { running: true }, authToken: 'secret', nested: { refreshToken: 'refresh', text: 'Bearer private-token' } });
  const status = await adapter.status();
  assert.equal(status.authToken, '[redacted]');
  assert.equal(status.nested.refreshToken, '[redacted]');
  assert.equal(status.nested.text, 'Bearer [redacted]');
});
