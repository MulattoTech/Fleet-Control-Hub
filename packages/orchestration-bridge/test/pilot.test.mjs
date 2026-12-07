import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { BridgeEngine } from '../src/engine.mjs';
import { PilotRunner, buildPilotSpec } from '../src/pilot.mjs';
import { BridgeService } from '../src/service.mjs';
import { createHttpServer } from '../src/mcp-server.mjs';

const execute = promisify(execFile);
const policy = 'service_tier = "default"\nmodel = "gpt-6-luna"\nmodel_reasoning_effort = "medium"\nsandbox_mode = "read-only"\napproval_policy = "never"\n';

async function git(root, args) {
  return execute('git', [...(root ? ['-C', root] : []), ...args], { shell: false, windowsHide: true, timeout: 20_000, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

async function fixture(t, changes = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'mtech-pilot-test-'));
  const production = path.join(directory, 'production');
  const repository = path.join(directory, 'isolated');
  const paths = [path.join(directory, 'worker-one'), path.join(directory, 'worker-two')];
  const specs = path.join(directory, 'specs');
  await mkdir(production); await mkdir(specs);
  await git(production, ['init', '--initial-branch=main']);
  await git(production, ['config', 'core.autocrlf', 'false']);
  await writeFile(path.join(production, 'README.md'), 'Unchanged source project\n');
  await git(production, ['add', 'README.md']);
  await git(production, ['-c', 'user.name=Pilot Test', '-c', 'user.email=pilot@example.invalid', 'commit', '-m', 'test fixture']);
  await git(null, ['-c', 'core.autocrlf=false', 'clone', '--config', 'core.autocrlf=false', '--no-hardlinks', production, repository]);
  for (let i = 0; i < paths.length; i++) {
    await git(repository, ['worktree', 'add', '-b', `pilot-${i + 1}`, paths[i]]);
    await mkdir(path.join(paths[i], '.codex'));
    await writeFile(path.join(paths[i], '.codex', 'config.toml'), policy);
  }
  const originalBytes = new Map(await Promise.all([production, ...paths].map(async (root) => [root, await readFile(path.join(root, 'README.md'))])));
  const calls = [];
  const remote = { workers: [], fast: false, nativeGoal: true, duplicateNative: false, completed: true, ...changes };
  const engine = new BridgeEngine({ stateDir: path.join(directory, 'engine'), source: {}, target: {} });
  t.after(async () => { engine.close(); await rm(directory, { recursive: true, force: true }); });
  const expectedActions = { adoptWorktrees: 'ADOPT_ISOLATED_WORKTREES', createTerminal: 'CREATE_COORDINATOR_TERMINAL', createRun: 'CREATE_RUN', createTask: 'CREATE_TASK', startWorker: 'START_WORKER', stopWorker: 'STOP_WORKER', releaseWorker: 'RELEASE_WORKER', closeOwnedTerminal: 'CLOSE_COORDINATOR', rollbackAdoption: 'ROLLBACK_ADOPTION' };
  function mutation(name) {
    calls.push(name);
    const controller = engine.store.listOperations().find((entry) => entry.kind === 'isolated-pilot-controller');
    assert.equal(controller?.pending?.action, expectedActions[name], `durable intent must precede ${name}`);
  }
  let taskNumber = 0;
  const target = {
    async capabilities() { return { available: true, workerLifecycle: true, existingWorktreeAdoption: true, nativeSessionResume: false }; },
    async listModels() { return [{ id: 'gpt-6-luna', efforts: [{ value: 'low' }, { value: 'medium' }], serviceTiers: [{ value: 'priority' }], supportsFastMode: true }]; },
    async adoptWorktrees() { mutation('adoptWorktrees'); return { id: 'adoption-test', complete: true }; },
    async createTerminal() { mutation('createTerminal'); return { handle: 'term_own_coordinator' }; },
    async createRun() { mutation('createRun'); return { run: { id: 'run_test' } }; },
    async createTask() { mutation('createTask'); return { task: { id: `task_${++taskNumber}` } }; },
    async startWorker(args) {
      mutation('startWorker');
      const row = { dispatchId: `dispatch_${remote.workers.length + 1}`, taskId: args.taskId, args, stopped: false };
      remote.workers.push(row);
      if (remote.loseStartReceipt) throw Object.assign(new Error('lost reply'), { code: 'orca_mutation_unknown' });
      return { dispatchId: row.dispatchId, state: 'starting', launch: { effective: { agent: 'codex', model: args.model, effort: args.effort } } };
    },
    async getWorker(dispatchId) { return { dispatchId, state: remote.workers.find((row) => row.dispatchId === dispatchId)?.stopped ? 'stopped' : 'ready' }; },
    async readWorker() { return { entries: [{ text: 'Read-only Git status report' }] }; },
    async listWorkers() { return { workers: remote.workers.map(({ dispatchId, taskId }) => ({ dispatchId, taskId })), page: { hasMore: false } }; },
    async stopWorker(dispatchId) {
      mutation('stopWorker');
      if (remote.uncertainStop) return { dispatchId, state: 'stop_unknown', processAction: 'closed_agent_terminal' };
      remote.workers.find((row) => row.dispatchId === dispatchId).stopped = true;
      return { dispatchId, state: 'stopped', helpers: [], processAction: 'closed_agent_terminal' };
    },
    async releaseWorker(dispatchId) { mutation('releaseWorker'); return { dispatchId, state: 'released' }; },
    async closeOwnedTerminal(handle) { mutation('closeOwnedTerminal'); return { close: { handle, tabId: 'test-coordinator-tab', ptyKilled: true } }; },
    async rollbackAdoption() { mutation('rollbackAdoption'); return { status: 'rolled_back', worktreesDeleted: false }; },
  };
  const config = {
    projectId: 'mjobs', repositoryRoot: repository, coordinatorPath: repository, productionRoot: production,
    workers: paths.map((worktreePath, i) => ({ id: `pilot-${i + 1}`, worktreePath, goal: `Report the isolated pilot ${i + 1} Git state without changing any files.`, specFile: path.join(specs, `worker-${i + 1}.md`) })),
    model: 'gpt-6-luna', effort: 'medium', fast: false,
    evidenceProvider: async (worker) => ({
      model: 'gpt-6-luna', effort: 'medium', fast: remote.fast,
      goal: worker.goal, nativeGoalVerified: remote.nativeGoal,
      sessionId: remote.duplicateNative ? 'native_shared' : `native_${worker.id}`,
      completed: remote.completed, active: remote.uncertainStop || !remote.completed, quiescent: !remote.uncertainStop && remote.completed,
      worktreePath: worker.worktreePath, authMode: 'api-key', source: 'test native Codex SQLite observation',
    }),
  };
  const stateDir = path.join(directory, 'runner');
  const runner = new PilotRunner({ stateDir, engine, target, config });
  return { directory, production, repository, paths, config, stateDir, engine, target, runner, calls, remote, originalBytes };
}

test('isolated pilot journals before mutations, launches exactly two and requires observed qualification', async (t) => {
  const f = await fixture(t);
  const started = await f.runner.start({ operationId: 'pilot-op' });
  assert.equal(started.status, 'RUNNING');
  assert.equal(started.qualification, 'UNVERIFIED');
  assert.equal(started.workers.length, 2);
  assert.equal(f.engine.status().lifetimeWorkers, 2);
  assert.equal(f.calls.filter((call) => call === 'startWorker').length, 2);
  assert.equal(await readFile(f.config.workers[0].specFile, 'utf8'), buildPilotSpec(f.config.workers[0]));
  const status = await f.runner.status();
  assert.equal(status.status, 'QUALIFIED_ISOLATED');
  assert.equal(status.sourceMigrationQualified, false);
  assert.equal(status.fullCutover, false);
  assert.equal(status.workers.every((worker) => worker.engineRecorded), true);
  assert.equal(f.engine.status().operations.filter((operation) => operation.kind === 'isolated-pilot' && operation.status === 'PILOT_RECORDED').length, 2);
  await f.runner.start({ operationId: 'pilot-op' });
  assert.equal(f.calls.filter((call) => call === 'startWorker').length, 2, 'a repeated start does not relaunch');
});

test('read-scoped SDK calls cannot poll or write pilot ownership; explicit operate verification records qualification', async (t) => {
  const f = await fixture(t);
  await f.runner.start({ operationId: 'pilot-op' });
  let pilotPolls = 0;
  for (const method of ['getWorker', 'readWorker', 'listWorkers']) {
    const original = f.target[method];
    f.target[method] = async (...args) => { pilotPolls++; return original(...args); };
  }
  const source = {
    config: { id: 'source-test' },
    requireProject(projectId) { assert.equal(projectId, 'mjobs'); },
    async status() { return { available: true, port: 4200 }; },
    capabilities() { return { provider: 'orchestrator', available: true }; },
    async listProjects() { return [{ id: 'mjobs' }]; },
    async listAgents() { return [{ id: 'source-worker', status: 'running' }]; },
    async campaignStatus() { return { mode: 'running', revision: 1 }; },
  };
  f.target.status = async () => ({ available: true });
  f.target.listProjects = async () => [];
  const service = new BridgeService({ activeSource: 'source-test', projectId: 'mjobs', stateDir: f.stateDir }, { sources: [source], target: f.target, engine: f.engine, pilot: f.runner });
  const token = randomBytes(32).toString('hex');
  const readToken = randomBytes(32).toString('hex');
  const tokenFile = path.join(f.directory, 'operate.token');
  const readTokenFile = path.join(f.directory, 'read.token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  await writeFile(readTokenFile, readToken, { mode: 0o600 });
  const server = createHttpServer({ service, port: 0, tokenFile, readTokenFile });
  const clients = [];
  const totalChanges = () => f.engine.store.db.prepare('SELECT total_changes() AS changes').get().changes;
  const before = { changes: totalChanges(), status: f.engine.status(), pilot: await f.runner.peekStatus() };
  t.after(async () => {
    for (const client of clients) await client.close();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  server.listen(); await once(server, 'listening');
  async function connect(credential) {
    const client = new Client({ name: 'pilot-scope-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${credential}` } } }));
    return client;
  }
  const reader = await connect(readToken);
  const readTools = (await reader.listTools()).tools;
  assert.equal(readTools.length, 5);
  for (const tool of readTools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    const result = await reader.callTool({ name: tool.name, arguments: tool.name === 'list_agents' ? { projectId: 'mjobs' } : {} });
    assert.notEqual(result.isError, true, tool.name);
  }
  const rejected = await reader.callTool({ name: 'verify_pilot', arguments: {} }).catch((error) => ({ error }));
  assert.ok(rejected.isError || rejected.error, 'read credentials must not dispatch the verifying method');
  assert.equal(pilotPolls, 0, 'stored status does not observe or reserve a native worker');
  assert.equal(totalChanges(), before.changes, 'read calls must not even acquire a transient SQLite execution claim');
  assert.deepEqual(f.engine.status(), before.status);
  assert.deepEqual(await f.runner.peekStatus(), before.pilot);
  assert.equal(before.pilot.status, 'RUNNING');
  assert.equal(before.pilot.qualification, 'UNVERIFIED');
  const operator = await connect(token);
  assert.equal((await operator.listTools()).tools.find((tool) => tool.name === 'verify_pilot').annotations.readOnlyHint, false);
  const verified = await operator.callTool({ name: 'verify_pilot', arguments: {} });
  assert.notEqual(verified.isError, true);
  assert.equal(verified.structuredContent.status, 'QUALIFIED_ISOLATED');
  assert.ok(totalChanges() > before.changes);
  assert.ok(pilotPolls > 0);
  assert.equal(f.engine.status().operations.filter((operation) => operation.status === 'PILOT_RECORDED').length, 2);
  assert.equal(f.calls.filter((call) => call === 'startWorker').length, 2, 'verification never launches another worker');
});

test('worktrees that share the production common directory are refused before admission', async (t) => {
  const f = await fixture(t);
  const runner = new PilotRunner({ stateDir: f.stateDir, engine: f.engine, target: f.target, config: { ...f.config, repositoryRoot: f.production, coordinatorPath: f.production } });
  await assert.rejects(runner.start({ operationId: 'pilot-op' }), { code: 'PILOT_NOT_ISOLATED' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.engine.status().lifetimeWorkers, 0);
});

test('wrong worker Git identity and unsupported medium effort are refused', async (t) => {
  const f = await fixture(t);
  const wrong = { ...f.config, workers: [{ ...f.config.workers[0], worktreePath: f.production }, f.config.workers[1]] };
  const runner = new PilotRunner({ stateDir: f.stateDir, engine: f.engine, target: f.target, config: wrong });
  await assert.rejects(runner.start({ operationId: 'pilot-op' }), { code: 'PILOT_COMMON_DIR_MISMATCH' });
  f.target.listModels = async () => [{ id: 'gpt-6-luna', efforts: [{ value: 'high' }] }];
  await assert.rejects(f.runner.start({ operationId: 'pilot-op' }), { code: 'PILOT_MODEL_UNPROVEN' });
  assert.equal(f.calls.length, 0);
});

test('native goal and effective Fast proof are independent of the task prompt and launch request', async (t) => {
  const f = await fixture(t, { fast: undefined, nativeGoal: false });
  await f.runner.start({ operationId: 'pilot-op' });
  const held = await f.runner.status();
  assert.equal(held.status, 'HOLD');
  assert.ok(held.workers[0].observation.problems.includes('FAST_OFF_UNPROVEN'));
  assert.ok(held.workers[0].observation.problems.includes('NATIVE_GOAL_UNPROVEN'));
  assert.equal(f.engine.status().operations.some((operation) => operation.status === 'PILOT_RECORDED'), false);
  f.remote.fast = false; f.remote.nativeGoal = true;
  const verified = await f.runner.status();
  assert.equal(verified.status, 'QUALIFIED_ISOLATED');
});

test('lost start receipt is held after restart, never replayed, and can be reconciled only for rollback', async (t) => {
  const f = await fixture(t, { loseStartReceipt: true });
  const held = await f.runner.start({ operationId: 'pilot-op' });
  assert.equal(held.status, 'HOLD');
  assert.equal(held.pending.action, 'START_WORKER');
  assert.equal(f.calls.filter((call) => call === 'startWorker').length, 1);
  const restarted = new PilotRunner({ stateDir: f.stateDir, engine: f.engine, target: f.target, config: f.config });
  const again = await restarted.start({ operationId: 'pilot-op' });
  assert.equal(again.status, 'HOLD');
  assert.equal(f.calls.filter((call) => call === 'startWorker').length, 1);
  const rolled = await restarted.rollback({ operationId: 'pilot-op' });
  assert.equal(rolled.status, 'ROLLED_BACK');
  assert.equal(f.calls.filter((call) => call === 'stopWorker').length, 1);
  assert.equal(f.engine.status().lifetimeWorkers, 2, 'rollback does not refund lifetime admission');
  assert.ok(f.engine.status().ownership.every((owner) => owner.released === 1));
});

test('rollback proves stops and preserves all Git files while retaining the two-worker limit', async (t) => {
  const f = await fixture(t);
  await f.runner.start({ operationId: 'pilot-op' });
  await f.runner.status();
  const rolled = await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(rolled.status, 'ROLLED_BACK');
  assert.equal(rolled.workers.every((worker) => worker.stopConfirmed && worker.ownershipReleased), true);
  assert.equal(f.engine.status().lifetimeWorkers, 2);
  for (const worker of f.config.workers) assert.deepEqual(await readFile(path.join(worker.worktreePath, 'README.md')), f.originalBytes.get(worker.worktreePath));
  assert.deepEqual(await readFile(path.join(f.production, 'README.md')), f.originalBytes.get(f.production));
  const count = f.calls.length;
  await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(f.calls.length, count, 'completed rollback is idempotent');
});

test('uncertain worker stop holds ownership and is not retried blindly', async (t) => {
  const f = await fixture(t);
  await f.runner.start({ operationId: 'pilot-op' });
  f.remote.uncertainStop = true;
  const held = await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(held.status, 'HOLD');
  assert.equal(held.error.code, 'PILOT_STOP_UNKNOWN');
  assert.ok(f.engine.status().ownership.some((owner) => owner.released === 0));
  await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(f.calls.filter((call) => call === 'stopWorker').length, 1);
  assert.equal(f.calls.includes('rollbackAdoption'), false);
});

test('an uncertain adoption rollback is reconciled only from explicit proof without retrying a mutation', async (t) => {
  const f = await fixture(t);
  const rollbackAdoption = f.target.rollbackAdoption;
  f.target.rollbackAdoption = async (...args) => {
    await rollbackAdoption(...args);
    throw Object.assign(new Error('lost metadata receipt'), { code: 'orca_mutation_unknown' });
  };
  await f.runner.start({ operationId: 'pilot-op' });
  const held = await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(held.status, 'HOLD');
  assert.equal(held.pending.action, 'ROLLBACK_ADOPTION');
  assert.ok(held.workers.every((worker) => worker.stopConfirmed && worker.ownershipReleased));
  assert.equal(held.coordinatorClosed.close.ptyKilled, true);
  const callsBefore = [...f.calls];
  const unavailable = await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(unavailable.error.code, 'PILOT_ADOPTION_RECONCILE_UNAVAILABLE');
  assert.deepEqual(unavailable.pending, held.pending);
  let observations = 0;
  f.target.reconcileAdoptionRollback = async (adoption) => {
    observations++;
    return { id: adoption.id, status: 'rolled_back', rollback: { visibilityRestored: true, reconciled: true, confirmed: false } };
  };
  const unconfirmed = await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(unconfirmed.status, 'HOLD');
  assert.equal(unconfirmed.error.code, 'PILOT_ADOPTION_ROLLBACK_UNCONFIRMED');
  assert.deepEqual(unconfirmed.pending, held.pending);
  assert.deepEqual(f.calls, callsBefore, 'missing or incomplete proof cannot repeat upstream cleanup');
  f.target.reconcileAdoptionRollback = async (adoption) => {
    observations++;
    return { id: adoption.id, status: 'rolled_back', rollback: { visibilityRestored: true, reconciled: true, confirmed: true, worktreesDeleted: false, providerSessionsChanged: false } };
  };
  const reconciled = await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(reconciled.status, 'ROLLED_BACK');
  assert.equal(reconciled.pending, null);
  assert.equal(reconciled.adoptionRollback.rollback.reconciled, true);
  assert.equal(observations, 2);
  assert.deepEqual(f.calls, callsBefore, 'successful reconciliation only observes the prior mutation');
  assert.equal(f.calls.filter((call) => call === 'rollbackAdoption').length, 1);
  for (const worker of f.config.workers) assert.deepEqual(await readFile(path.join(worker.worktreePath, 'README.md')), f.originalBytes.get(worker.worktreePath));
});

test('adoption reconciliation cannot clear an uncertain coordinator-close intent', async (t) => {
  const f = await fixture(t);
  const close = f.target.closeOwnedTerminal;
  f.target.closeOwnedTerminal = async (...args) => {
    await close(...args);
    throw Object.assign(new Error('lost coordinator receipt'), { code: 'orca_mutation_unknown' });
  };
  f.target.reconcileAdoptionRollback = async () => { assert.fail('an unrelated pending mutation must not enter adoption reconciliation'); };
  await f.runner.start({ operationId: 'pilot-op' });
  const held = await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(held.pending.action, 'CLOSE_COORDINATOR');
  const count = f.calls.length;
  const again = await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(again.status, 'HOLD');
  assert.equal(again.error.code, 'PILOT_MUTATION_OUTCOME_UNKNOWN');
  assert.deepEqual(again.pending, held.pending);
  assert.equal(f.calls.length, count);
});

for (const [label, change] of [
  ['a different terminal handle', { handle: 'term_unrelated' }],
  ['an unconfirmed PTY stop', { ptyKilled: false }],
]) {
  test(`coordinator cleanup with ${label} retains its intent and holds adoption rollback`, async (t) => {
    const f = await fixture(t);
    const close = f.target.closeOwnedTerminal;
    f.target.closeOwnedTerminal = async (...args) => {
      const receipt = await close(...args);
      return { close: { ...receipt.close, ...change } };
    };
    await f.runner.start({ operationId: 'pilot-op' });
    const held = await f.runner.rollback({ operationId: 'pilot-op' });
    assert.equal(held.status, 'HOLD');
    assert.equal(held.error.code, 'PILOT_COORDINATOR_CLOSE_UNCONFIRMED');
    assert.equal(held.pending.action, 'CLOSE_COORDINATOR');
    assert.deepEqual(held.coordinatorClosed.close, { handle: 'term_own_coordinator', tabId: 'test-coordinator-tab', ptyKilled: true, ...change });
    assert.equal(f.calls.includes('rollbackAdoption'), false);
    const count = f.calls.length;
    const again = await f.runner.rollback({ operationId: 'pilot-op' });
    assert.equal(again.status, 'HOLD');
    assert.deepEqual(again.pending, held.pending);
    assert.equal(f.calls.length, count, 'an unconfirmed close must not be repeated');
  });
}

test('an unexpected file change prevents qualification and is preserved during rollback', async (t) => {
  const f = await fixture(t);
  await f.runner.start({ operationId: 'pilot-op' });
  const changed = path.join(f.paths[0], 'README.md');
  await writeFile(changed, 'Unexpected but preserved change\n');
  const held = await f.runner.status();
  assert.equal(held.status, 'HOLD');
  assert.ok(held.workers[0].observation.problems.includes('WORKTREE_CHANGED_OR_UNPROVEN'));
  const rolled = await f.runner.rollback({ operationId: 'pilot-op' });
  assert.equal(rolled.status, 'HOLD');
  assert.equal(rolled.error.code, 'PILOT_PRESERVATION_CHANGED');
  assert.equal(await readFile(changed, 'utf8'), 'Unexpected but preserved change\n');
});

test('the same native session cannot qualify or be owned by both pilot workers', async (t) => {
  const f = await fixture(t, { duplicateNative: true });
  await f.runner.start({ operationId: 'pilot-op' });
  const held = await f.runner.status();
  assert.equal(held.status, 'HOLD');
  assert.equal(held.error.code, 'OWNERSHIP_CONFLICT');
  assert.equal(f.engine.status().operations.some((operation) => operation.status === 'PILOT_RECORDED'), false);
});

test('project policy changes and a third configured worker are refused', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.paths[0], '.codex', 'config.toml'), policy.replace('"default"', '"priority"'));
  await assert.rejects(f.runner.start({ operationId: 'pilot-op' }), { code: 'PILOT_CONFIG_POLICY' });
  assert.equal(f.calls.length, 0);
  assert.throws(() => new PilotRunner({ stateDir: f.stateDir, engine: f.engine, target: f.target, config: { ...f.config, workers: [...f.config.workers, { ...f.config.workers[0], id: 'pilot-3' }] } }), { code: 'PILOT_EXACTLY_TWO' });
});
