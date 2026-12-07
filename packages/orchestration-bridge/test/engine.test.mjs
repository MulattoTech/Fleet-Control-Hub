import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { BridgeEngine, canonicalPath, stableStringify } from '../src/engine.mjs';

const clone = value => JSON.parse(JSON.stringify(value));
const digest = value => createHash('sha256').update(stableStringify(value)).digest('hex');

function fixture(t, count = 3) {
  const root = mkdtempSync(join(tmpdir(), 'mtech-bridge-engine-'));
  const workers = new Map();
  for (let i = 1; i <= count; i++) {
    const id = `worker-${i}`;
    const worktreePath = join(root, 'worktrees', id);
    mkdirSync(worktreePath, { recursive: true });
    workers.set(id, {
      id, goal: `Preserve the existing goal for ${id}.`, model: 'gpt-6-luna', effort: 'medium', fast: false,
      status: 'idle', session: { provider: 'codex', id: `native-session-${i}`, home: join(root, 'native-home'), cwd: worktreePath },
      worktree: { path: worktreePath, canonicalPath: worktreePath, head: 'a'.repeat(40), branch: `work/${id}`, gitCommonDir: join(root, 'repo', '.git'), dirtyFingerprint: `dirty-${i}` },
    });
  }
  const calls = [];
  const fences = new Map();
  const targets = new Map();
  const sourceCapabilities = { durableFence: true, proveQuiescent: true };
  const targetCapabilities = { adoptPaused: true, nativeSessionResume: true, stop: true };
  const data = { instanceId: 'source-instance-a', sourceQuiescent: true, goalsPreserved: true };
  const snapshot = ids => {
    const result = { instanceId: data.instanceId, project: { id: 'mjobs', root: join(root, 'repo') }, workers: ids.map(id => clone(workers.get(id))) };
    return { ...result, fingerprint: digest(result) };
  };
  const source = {
    capabilities: async () => ({ ...sourceCapabilities }),
    snapshot: async (projectId, ids) => { calls.push(['source.snapshot', projectId, ids]); return snapshot(ids); },
    exportProject: async projectId => { calls.push(['source.export', projectId]); return { manifestId: 'immutable-export', manifestPath: join(root, 'private-export.json'), sha256: 'b'.repeat(64), immutable: true }; },
    fence: async (worker, options) => {
      calls.push(['source.fence', worker.id]);
      assert.equal(options.expectedFingerprint, snapshot([worker.id]).fingerprint);
      const receipt = { operationId: options.operationId, workerId: worker.id, fenceToken: `private-fence-${worker.id}` };
      fences.set(worker.id, receipt);
      return receipt;
    },
    verifyFence: async (worker, receipt) => {
      calls.push(['source.verifyFence', worker.id]);
      const current = fences.get(worker.id);
      if (current && !receipt.recovery) assert.equal(receipt.fenceToken, current.fenceToken, 'private fencing capability must remain available internally');
      return { fenced: Boolean(current), quiescent: data.sourceQuiescent };
    },
    releaseFence: async (worker, options) => {
      calls.push(['source.releaseFence', worker.id]);
      assert.equal(options.receipt.fenceToken, fences.get(worker.id)?.fenceToken);
      fences.delete(worker.id);
      return { released: true };
    },
  };
  const target = {
    capabilities: async () => ({ ...targetCapabilities }),
    adoptPaused: async (worker, { operationId }) => {
      calls.push(['target.adoptPaused', worker.id]);
      targets.set(operationId, {
        operationId, exists: true, active: false, quiescent: true, started: false,
        sessionId: worker.session.id, goal: worker.goal, model: worker.model, effort: worker.effort, fast: worker.fast,
        worktreePath: worker.worktree.canonicalPath,
      });
      return { operationId, adopted: true, paused: true };
    },
    start: async (worker, { operationId }) => {
      calls.push(['target.start', worker.id]);
      Object.assign(targets.get(operationId), { active: true, quiescent: false, started: true });
      return { started: true };
    },
    status: async (_worker, { operationId }) => {
      calls.push(['target.status', operationId]);
      return clone(targets.get(operationId) ?? { exists: false, active: false, quiescent: true });
    },
    stop: async (worker, { operationId }) => {
      calls.push(['target.stop', worker.id]);
      Object.assign(targets.get(operationId), { active: false, quiescent: true });
      return { stopped: true };
    },
  };
  const stateDir = join(root, 'state');
  const engines = [];
  const newEngine = () => {
    const engine = new BridgeEngine({ stateDir, source, target, pilotLimit: 2 });
    engines.push(engine);
    return engine;
  };
  const engine = newEngine();
  t.after(() => {
    for (const item of engines) { try { item.close(); } catch {} }
    rmSync(root, { recursive: true, force: true });
  });
  const mutations = () => calls.filter(([name]) => ['source.fence', 'source.releaseFence', 'target.adoptPaused', 'target.start', 'target.stop'].includes(name));
  const callCount = name => calls.filter(([entry]) => entry === name).length;
  const plan = (ids = ['worker-1']) => engine.planMigration({ projectId: 'mjobs', workerIds: ids });
  const migrate = (planId, workerId = 'worker-1', operationId = 'operation-1') => engine.migrateAgent({ planId, workerId, operationId });
  return { root, workers, calls, fences, targets, sourceCapabilities, targetCapabilities, data, source, target, stateDir, engine, newEngine, mutations, callCount, plan, migrate };
}

test('cold start is observational and read-only export does not reserve workers', async t => {
  const f = fixture(t);
  assert.deepEqual(f.calls, []);
  const exported = await f.engine.exportProject({ projectId: 'mjobs' });
  assert.equal(exported.status, 'EXPORTED');
  assert.equal(exported.manifest.immutable, true);
  assert.equal(f.engine.status().lifetimeWorkers, 0);
  assert.equal(f.engine.status().startupDispatch, false);
  assert.deepEqual(f.mutations(), []);
});

test('capability hold never reserves, fences, adopts, or launches a live worker', async t => {
  const f = fixture(t);
  f.sourceCapabilities.durableFence = false;
  f.targetCapabilities.nativeSessionResume = undefined;
  const plan = await f.plan();
  assert.equal(plan.status, 'HOLD');
  const result = await f.migrate(plan.planId);
  assert.equal(result.status, 'HOLD');
  assert.equal(result.error.code, 'CAPABILITY_OR_POLICY_HOLD');
  assert.equal(f.engine.status().lifetimeWorkers, 0);
  assert.deepEqual(f.mutations(), []);
});

test('missing native goals and unknown model settings block migration', async t => {
  const f = fixture(t);
  Object.assign(f.workers.get('worker-1'), { goal: '', model: 'fallback-model', fast: undefined, effort: 'high' });
  const plan = await f.plan();
  assert.equal(plan.status, 'HOLD');
  assert.deepEqual(new Set(plan.problems.map(item => item.code)), new Set(['GOAL_MISSING', 'MODEL_POLICY', 'FAST_POLICY', 'EFFORT_POLICY']));
  const result = await f.migrate(plan.planId);
  assert.equal(result.status, 'HOLD');
  assert.deepEqual(f.mutations(), []);
});

test('stale worktree fingerprint and instance changes cause zero mutations', async t => {
  const f = fixture(t);
  const plan = await f.plan();
  f.workers.get('worker-1').worktree.dirtyFingerprint = 'new-local-edits';
  let result = await f.migrate(plan.planId);
  assert.equal(result.error.code, 'STALE_PLAN');
  f.workers.get('worker-1').worktree.dirtyFingerprint = 'dirty-1';
  f.data.instanceId = 'different-authenticated-installation';
  result = await f.migrate(plan.planId);
  assert.equal(result.error.code, 'SOURCE_IDENTITY_CHANGED');
  assert.deepEqual(f.mutations(), []);
});

test('an active source worker is not interrupted', async t => {
  const f = fixture(t);
  const plan = await f.plan();
  f.workers.get('worker-1').status = 'running';
  const result = await f.migrate(plan.planId);
  assert.equal(result.error.code, 'SOURCE_BUSY');
  assert.deepEqual(f.mutations(), []);
});

test('verified migration preserves native identifiers and repeated request never relaunches', async t => {
  const f = fixture(t);
  const plan = await f.plan(['worker-1', 'worker-2']);
  const result = await f.migrate(plan.planId);
  assert.equal(result.status, 'VERIFIED');
  assert.equal(result.receipts.verification.target.sessionId, 'native-session-1');
  assert.equal(result.receipts.verification.target.model, 'gpt-6-luna');
  assert.equal(result.receipts.verification.target.effort, 'medium');
  assert.equal(result.receipts.verification.target.fast, false);
  assert.equal(result.receipts.fence.fenceToken, '[REDACTED]');
  assert.equal(JSON.stringify(result).includes('private-fence-worker-1'), false);
  const repeated = await f.migrate(plan.planId);
  assert.equal(repeated.status, 'VERIFIED');
  assert.equal(f.callCount('target.start'), 1);
  await assert.rejects(f.migrate(plan.planId, 'worker-2', 'operation-1'), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('same operation racing across engine instances admits one execution', async t => {
  const f = fixture(t);
  const plan = await f.plan();
  const other = f.newEngine();
  const results = await Promise.all([
    f.migrate(plan.planId),
    other.migrateAgent({ planId: plan.planId, workerId: 'worker-1', operationId: 'operation-1' }),
  ]);
  assert.deepEqual(new Set(results.map(item => item.status)), new Set(['VERIFIED', 'BUSY']));
  assert.equal(f.callCount('target.start'), 1);
});

test('different operations racing for one worker cannot both own it', async t => {
  const f = fixture(t);
  const plan = await f.plan();
  const results = await Promise.all([
    f.migrate(plan.planId, 'worker-1', 'operation-a'),
    f.migrate(plan.planId, 'worker-1', 'operation-b'),
  ]);
  assert.equal(results.filter(item => item.status === 'VERIFIED').length, 1);
  assert.equal(results.filter(item => item.error?.code === 'OWNERSHIP_CONFLICT').length, 1);
  assert.equal(f.callCount('target.start'), 1);
  assert.equal(f.engine.status().lifetimeWorkers, 1);
});

test('source dispatch exclusion without quiescence never launches target', async t => {
  const f = fixture(t);
  f.data.sourceQuiescent = false;
  const plan = await f.plan();
  const result = await f.migrate(plan.planId);
  assert.equal(result.error.code, 'SOURCE_NOT_QUIESCENT');
  assert.equal(f.fences.has('worker-1'), true);
  assert.equal(f.callCount('target.adoptPaused'), 0);
  assert.equal(f.callCount('target.start'), 0);
});

test('source fingerprint is checked again after fencing', async t => {
  const f = fixture(t);
  const original = f.source.fence;
  f.source.fence = async (...args) => {
    const receipt = await original(...args);
    f.workers.get('worker-1').worktree.dirtyFingerprint = 'saved-after-plan';
    return receipt;
  };
  const plan = await f.plan();
  const result = await f.migrate(plan.planId);
  assert.equal(result.error.code, 'STALE_PLAN');
  assert.equal(f.fences.has('worker-1'), true);
  assert.equal(f.callCount('target.start'), 0);
});

test('lost fencing receipt is reconciled by operation ID without another fence', async t => {
  const f = fixture(t);
  const original = f.source.fence;
  f.source.fence = async (...args) => { await original(...args); throw new Error('transport lost with secret=do-not-log'); };
  const plan = await f.plan();
  const first = await f.migrate(plan.planId);
  assert.equal(first.status, 'HOLD');
  assert.equal(first.pending.action, 'FENCING');
  assert.equal(JSON.stringify(first).includes('do-not-log'), false);
  // The recovered native adapter returns its durable fence receipt.
  const verify = f.source.verifyFence;
  f.source.verifyFence = async (worker, receipt) => ({ ...(await verify(worker, receipt)), ...f.fences.get(worker.id) });
  const second = await f.migrate(plan.planId);
  assert.equal(second.status, 'VERIFIED');
  assert.equal(f.callCount('source.fence'), 1);
  assert.equal(f.callCount('target.start'), 1);
});

test('lost adoption receipt is reconciled without duplicate registration', async t => {
  const f = fixture(t);
  const original = f.target.adoptPaused;
  f.target.adoptPaused = async (...args) => { await original(...args); throw new Error('response lost'); };
  const plan = await f.plan();
  const first = await f.migrate(plan.planId);
  assert.equal(first.pending.action, 'ADOPTING');
  const second = await f.migrate(plan.planId);
  assert.equal(second.status, 'VERIFIED');
  assert.equal(f.callCount('target.adoptPaused'), 1);
  assert.equal(f.callCount('target.start'), 1);
});

test('crash after start is recovered after engine restart without duplicate launch', async t => {
  const f = fixture(t);
  const original = f.target.start;
  f.target.start = async (...args) => { await original(...args); throw new Error('lost start response'); };
  const plan = await f.plan();
  const first = await f.migrate(plan.planId);
  assert.equal(first.status, 'HOLD');
  assert.equal(first.pending.action, 'STARTING');
  f.engine.close();
  const restarted = f.newEngine();
  const result = await restarted.migrateAgent({ planId: plan.planId, workerId: 'worker-1', operationId: 'operation-1' });
  assert.equal(result.status, 'VERIFIED');
  assert.equal(f.callCount('target.start'), 1);
  assert.equal(restarted.status().lifetimeWorkers, 1);
});

test('ambiguous start before execution stays held and is never retried blindly', async t => {
  const f = fixture(t);
  f.target.start = async worker => { f.calls.push(['target.start', worker.id]); throw new Error('unknown outcome'); };
  const plan = await f.plan();
  await f.migrate(plan.planId);
  const again = await f.migrate(plan.planId);
  assert.equal(again.status, 'HOLD');
  assert.equal(again.error.code, 'START_OUTCOME_UNKNOWN');
  assert.equal(f.callCount('target.start'), 1);
  assert.equal(f.fences.has('worker-1'), true);
  const rolled = await f.engine.rollbackMigration({ operationId: 'operation-1' });
  assert.equal(rolled.status, 'ROLLED_BACK');
});

test('target metadata mismatch prevents launch and can still roll back safely', async t => {
  const f = fixture(t);
  const original = f.target.adoptPaused;
  f.target.adoptPaused = async (...args) => {
    const receipt = await original(...args);
    f.targets.get(args[1].operationId).goal = 'a replacement goal';
    return receipt;
  };
  const plan = await f.plan();
  const result = await f.migrate(plan.planId);
  assert.equal(result.error.code, 'GOAL_CONTINUITY_UNPROVEN');
  assert.equal(f.callCount('target.start'), 0);
  const rolled = await f.engine.rollbackMigration({ operationId: 'operation-1' });
  assert.equal(rolled.status, 'ROLLED_BACK');
  assert.equal(f.fences.has('worker-1'), false);
});

test('rollback stop timeout keeps source fenced, then preserves all new work', async t => {
  const f = fixture(t);
  const worker = f.workers.get('worker-1');
  const worktree = worker.worktree.path;
  const git = args => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.name', 'Bridge Test']);
  git(['config', 'user.email', 'bridge-test@example.invalid']);
  writeFileSync(join(worktree, 'tracked.txt'), 'committed\n');
  git(['add', 'tracked.txt']);
  git(['commit', '-qm', 'fixture']);
  writeFileSync(join(worktree, 'tracked.txt'), 'staged\n');
  git(['add', 'tracked.txt']);
  writeFileSync(join(worktree, 'tracked.txt'), 'staged plus unstaged\n');
  writeFileSync(join(worktree, 'binary.bin'), Buffer.from([0, 1, 2, 254, 255]));
  git(['add', 'binary.bin']);
  writeFileSync(join(worktree, 'untracked.txt'), 'existing untracked work\n');
  const plan = await f.plan();
  assert.equal((await f.migrate(plan.planId)).status, 'VERIFIED');
  writeFileSync(join(worktree, 'target-added.txt'), 'new target work\n');
  worker.worktree.dirtyFingerprint = 'new-target-work-is-preserved';
  const before = { status: git(['status', '--porcelain=v1']), staged: git(['diff', '--cached', '--binary']), unstaged: git(['diff', '--binary']) };
  const original = f.target.stop;
  f.target.stop = async worker => { f.calls.push(['target.stop', worker.id]); throw new Error('timeout'); };
  const failed = await f.engine.rollbackMigration({ operationId: 'operation-1' });
  assert.equal(failed.status, 'HOLD');
  assert.equal(f.fences.has('worker-1'), true);
  assert.equal(f.callCount('source.releaseFence'), 0);
  f.target.stop = original;
  const rolled = await f.engine.rollbackMigration({ operationId: 'operation-1' });
  assert.equal(rolled.status, 'ROLLED_BACK');
  assert.deepEqual({ status: git(['status', '--porcelain=v1']), staged: git(['diff', '--cached', '--binary']), unstaged: git(['diff', '--binary']) }, before);
  assert.equal(readFileSync(join(worktree, 'target-added.txt'), 'utf8'), 'new target work\n');
  assert.equal(readFileSync(join(worktree, 'untracked.txt'), 'utf8'), 'existing untracked work\n');
  assert.deepEqual(readFileSync(join(worktree, 'binary.bin')), Buffer.from([0, 1, 2, 254, 255]));
  assert.equal(rolled.receipts.preservedOnRollback.worktree.dirtyFingerprint, 'new-target-work-is-preserved');
});

test('lost source-release response is reconciled without repeating release', async t => {
  const f = fixture(t);
  const plan = await f.plan();
  await f.migrate(plan.planId);
  const original = f.source.releaseFence;
  f.source.releaseFence = async (...args) => { await original(...args); throw new Error('response lost'); };
  const first = await f.engine.rollbackMigration({ operationId: 'operation-1' });
  assert.equal(first.status, 'HOLD');
  const next = await f.engine.rollbackMigration({ operationId: 'operation-1' });
  assert.equal(next.status, 'ROLLED_BACK');
  assert.equal(f.callCount('source.releaseFence'), 1);
  assert.equal(f.callCount('target.stop'), 1);
});

test('rollback allows source dispatcher to resume after target is stopped', async t => {
  const f = fixture(t);
  const plan = await f.plan();
  await f.migrate(plan.planId);
  const original = f.source.releaseFence;
  f.source.releaseFence = async (...args) => { const result = await original(...args); f.data.sourceQuiescent = false; return result; };
  const rolled = await f.engine.rollbackMigration({ operationId: 'operation-1' });
  assert.equal(rolled.status, 'ROLLED_BACK');
  assert.equal(f.targets.get('operation-1').active, false);
});

test('rollback does not release another source installation', async t => {
  const f = fixture(t);
  const plan = await f.plan();
  await f.migrate(plan.planId);
  f.data.instanceId = 'source-instance-b';
  const result = await f.engine.rollbackMigration({ operationId: 'operation-1' });
  assert.equal(result.error.code, 'SOURCE_IDENTITY_CHANGED');
  assert.equal(f.targets.get('operation-1').active, false);
  assert.equal(f.callCount('source.releaseFence'), 0);
});

test('two distinct workers remain the lifetime limit after successful rollback', async t => {
  const f = fixture(t);
  const plan = await f.plan(['worker-1', 'worker-2']);
  for (const i of [1, 2]) {
    assert.equal((await f.migrate(plan.planId, `worker-${i}`, `operation-${i}`)).status, 'VERIFIED');
    assert.equal((await f.engine.rollbackMigration({ operationId: `operation-${i}` })).status, 'ROLLED_BACK');
  }
  const third = f.engine.reservePilot({ operationId: 'operation-3', workerId: 'isolated-3', worktreePath: f.workers.get('worker-3').worktree.path, sessionId: 'new-native-3' });
  assert.equal(third.status, 'HOLD');
  assert.equal(third.error.code, 'PILOT_LIMIT_REACHED');
  assert.equal(f.engine.status().lifetimeWorkers, 2);
  assert.equal((await f.migrate(plan.planId, 'worker-1', 'operation-1')).status, 'ROLLED_BACK');
  assert.equal(f.callCount('target.start'), 2);
});

test('reservations persist across restart and never expire or steal ownership', t => {
  const f = fixture(t);
  const input = { operationId: 'isolated-1', workerId: 'pilot-1', worktreePath: f.workers.get('worker-1').worktree.path, sessionId: 'native-one' };
  assert.equal(f.engine.reservePilot(input).status, 'PILOT_RESERVED');
  f.engine.store.db.prepare('UPDATE ownership SET updated_at = ?').run('2000-01-01T00:00:00.000Z');
  f.engine.close();
  const restarted = f.newEngine();
  const conflict = restarted.reservePilot({ ...input, operationId: 'isolated-2', workerId: 'pilot-2', sessionId: 'native-two' });
  assert.equal(conflict.error.code, 'OWNERSHIP_CONFLICT');
  assert.equal(restarted.status().lifetimeWorkers, 1);
  assert.equal(restarted.status().leaseExpiryTransfersOwnership, false);
});

test('independent processes cannot race past the global two-worker cap', async t => {
  const f = fixture(t);
  const moduleUrl = new URL('../src/engine.mjs', import.meta.url).href;
  const script = `
    import { BridgeEngine } from ${JSON.stringify(moduleUrl)};
    const [stateDir, id, worktreePath] = process.argv.slice(1);
    const engine = new BridgeEngine({stateDir, pilotLimit:2});
    const result = engine.reservePilot({operationId:id, workerId:id, worktreePath, sessionId:id});
    process.stdout.write(JSON.stringify({status:result.status, error:result.error?.code}));
    engine.close();
  `;
  const run = promisify(execFile);
  const results = await Promise.all([1, 2, 3].map(async number => {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script, f.stateDir, `process-${number}`, f.workers.get(`worker-${number}`).worktree.path]);
    return JSON.parse(stdout);
  }));
  assert.equal(results.filter(item => item.status === 'PILOT_RESERVED').length, 2);
  assert.equal(results.filter(item => item.error === 'PILOT_LIMIT_REACHED').length, 1);
  assert.equal(f.engine.status().lifetimeWorkers, 2);
});

test('Windows path aliases and duplicate native sessions cannot bypass ownership', t => {
  const f = fixture(t);
  const first = f.engine.reservePilot({ operationId: 'win-1', workerId: 'win-worker-1', worktreePath: 'C:\\Work\\MJobs\\Pilot', sessionId: 'native-windows' });
  assert.equal(first.status, 'PILOT_RESERVED');
  const pathAlias = f.engine.reservePilot({ operationId: 'win-2', workerId: 'win-worker-2', worktreePath: 'c:/work/mjobs/pilot/', sessionId: 'other-session' });
  assert.equal(pathAlias.error.code, 'OWNERSHIP_CONFLICT');
  const sessionAlias = f.engine.reservePilot({ operationId: 'win-3', workerId: 'win-worker-3', worktreePath: 'D:\\Different\\Path', sessionId: 'native-windows', sessionHome: 'D:\\OtherProfile' });
  assert.equal(sessionAlias.error.code, 'OWNERSHIP_CONFLICT');
  assert.equal(canonicalPath('\\\\?\\C:\\Work\\MJobs\\Pilot'), canonicalPath('C:/work/mjobs/pilot'));
  assert.throws(() => canonicalPath('relative/path'), { code: 'PATH_NOT_ABSOLUTE' });
});

test('isolated receipts are idempotent and never claim migration qualification', t => {
  const f = fixture(t);
  const input = { operationId: 'pilot-one', workerId: 'pilot-one', worktreePath: f.workers.get('worker-1').worktree.path, sessionId: 'placeholder-session' };
  f.engine.reservePilot(input);
  const receipt = { sessionId: 'actual-native-session', completed: true, model: 'gpt-6-luna', effort: 'medium', fast: false, accessToken: 'never-show-this' };
  const recorded = f.engine.recordPilot({ operationId: input.operationId, receipt });
  assert.equal(recorded.status, 'PILOT_RECORDED');
  assert.equal(recorded.qualification, 'ISOLATED_EXECUTION_ONLY');
  assert.equal(recorded.receipts.execution.accessToken, '[REDACTED]');
  assert.equal(f.engine.recordPilot({ operationId: input.operationId, receipt }).status, 'PILOT_RECORDED');
  assert.throws(() => f.engine.recordPilot({ operationId: input.operationId, receipt: { completed: false } }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => f.engine.reservePilot({ ...input, sessionId: 'different-request' }), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('verification detects a lost source fence without launching or stopping workers', async t => {
  const f = fixture(t);
  const plan = await f.plan();
  await f.migrate(plan.planId);
  f.fences.delete('worker-1');
  const result = await f.engine.verifyMigration({ operationId: 'operation-1' });
  assert.equal(result.status, 'HOLD');
  assert.equal(result.error.code, 'SOURCE_FENCE_UNPROVEN');
  assert.equal(f.callCount('target.start'), 1);
  assert.equal(f.callCount('target.stop'), 0);
});

test('every external migration side effect has a prior durable intent', async t => {
  const f = fixture(t);
  const checks = [
    [f.source, 'fence', 'FENCING'], [f.target, 'adoptPaused', 'ADOPTING'],
    [f.target, 'start', 'STARTING'], [f.target, 'stop', 'STOPPING'],
    [f.source, 'releaseFence', 'RELEASING_SOURCE'],
  ];
  for (const [adapter, method, action] of checks) {
    const original = adapter[method];
    adapter[method] = async (...args) => {
      const events = f.engine.store.events('operation-1');
      assert.equal(events.at(-1).event, 'intent_recorded');
      assert.equal(events.at(-1).document.pending, action);
      return original(...args);
    };
  }
  const plan = await f.plan();
  assert.equal((await f.migrate(plan.planId)).status, 'VERIFIED');
  assert.equal((await f.engine.rollbackMigration({ operationId: 'operation-1' })).status, 'ROLLED_BACK');
});
