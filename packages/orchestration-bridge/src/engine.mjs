import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { BridgeStore, StoreError } from './store.mjs';

export class BridgeError extends Error {
  constructor(code, message) { super(message); this.name = 'BridgeError'; this.code = code; }
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item) ?? 'null').join(',')}]`;
  return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}
const hash = value => createHash('sha256').update(stableStringify(value)).digest('hex');
const timestamp = () => new Date().toISOString();
const clone = value => JSON.parse(JSON.stringify(value));

function text(value, name, max = 4096) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new BridgeError('INVALID_INPUT', `${name} must be a nonempty bounded string without NUL characters.`);
  }
  return value;
}

export function canonicalPath(value) {
  text(value, 'Path');
  if (!path.isAbsolute(value) && !/^[a-z]:[\\/]/i.test(value) && !/^\\\\/.test(value)) {
    throw new BridgeError('PATH_NOT_ABSOLUTE', 'Worktree, session, and repository paths must be absolute.');
  }
  // Windows snapshots may also be reviewed from Linux. The adapter supplies its
  // real canonical path; resolve locally when the filesystem is available.
  let resolved = value;
  try { resolved = realpathSync.native(value); } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EINVAL'].includes(error.code)) throw error;
  }
  if (/^[a-z]:[\\/]/i.test(resolved) || /^\\\\/.test(resolved)) {
    resolved = resolved.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
    const normalized = path.win32.normalize(resolved).replaceAll('\\', '/').toLowerCase();
    return /^[a-z]:\/$/.test(normalized) ? normalized : normalized.replace(/\/$/, '');
  }
  return path.resolve(resolved).replace(/\/$/, '') || '/';
}

function sanitize(value, depth = 0) {
  if (depth > 16) return '[DEPTH_LIMIT]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => sanitize(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /(?:token|secret|password|authorization|cookie|api[_-]?key|credential)/i.test(key)
      ? '[REDACTED]' : sanitize(item, depth + 1)]));
}

function preservedWorker(worker) {
  return {
    id: worker.id, goal: worker.goal, model: worker.model, effort: worker.effort, fast: worker.fast,
    session: {
      provider: worker.session?.provider, id: worker.session?.id,
      home: worker.session?.home ? canonicalPath(worker.session.home) : null,
      cwd: worker.session?.cwd ? canonicalPath(worker.session.cwd) : null,
    },
    worktree: {
      path: worker.worktree?.canonicalPath || worker.worktree?.path
        ? canonicalPath(worker.worktree.canonicalPath || worker.worktree.path) : null,
      head: worker.worktree?.head, branch: worker.worktree?.branch ?? null,
      gitCommonDir: worker.worktree?.gitCommonDir ? canonicalPath(worker.worktree.gitCommonDir) : null,
      dirtyFingerprint: worker.worktree?.dirtyFingerprint,
    },
  };
}

function resourceKeys(worker) {
  const keys = [`worktree:${canonicalPath(worker.worktree.canonicalPath || worker.worktree.path)}`];
  // Native IDs are exclusive across profile homes too: copying a session does
  // not turn it into a safe independent worker.
  keys.push(`session:${stableStringify([worker.session.provider.toLowerCase(), worker.session.id])}`);
  return keys;
}

function workerProblems(worker) {
  const problems = [];
  const add = (code, message) => problems.push({ code, workerId: worker?.id, message });
  if (!worker || typeof worker !== 'object') return [{ code: 'WORKER_MISSING', message: 'A requested worker is absent from the source snapshot.' }];
  if (typeof worker.goal !== 'string' || !worker.goal.trim()) add('GOAL_MISSING', 'A preserved native goal is required.');
  if (typeof worker.model !== 'string' || !/luna/i.test(worker.model)) add('MODEL_POLICY', 'The pilot requires the verified Luna model ID.');
  if (typeof worker.effort !== 'string' || worker.effort.toLowerCase() !== 'medium') add('EFFORT_POLICY', 'The pilot requires Medium reasoning.');
  if (worker.fast !== false) add('FAST_POLICY', 'Fast mode must be explicitly disabled.');
  for (const key of ['provider', 'id', 'home', 'cwd']) {
    if (typeof worker.session?.[key] !== 'string' || !worker.session[key].trim()) add('SESSION_METADATA_MISSING', `Native session ${key} is required.`);
  }
  for (const key of ['head', 'gitCommonDir', 'dirtyFingerprint']) {
    if (typeof worker.worktree?.[key] !== 'string' || !worker.worktree[key].trim()) add('WORKTREE_METADATA_MISSING', `Worktree ${key} is required.`);
  }
  if (typeof (worker.worktree?.canonicalPath || worker.worktree?.path) !== 'string') add('WORKTREE_METADATA_MISSING', 'The canonical worktree path is required.');
  if (worker.session?.cwd && (worker.worktree?.canonicalPath || worker.worktree?.path)
    && canonicalPath(worker.session.cwd) !== canonicalPath(worker.worktree.canonicalPath || worker.worktree.path)) {
    add('SESSION_CWD_MISMATCH', 'The native session cwd differs from the adopted worktree.');
  }
  if (worker.active === true || /^(running|active|busy|starting|working|processing)$/i.test(worker.status ?? '')) {
    add('SOURCE_BUSY', 'The source worker is active; wait for a natural quiescent checkpoint.');
  }
  return problems;
}

function capabilityProblems(source, target) {
  const problems = [];
  for (const name of ['durableFence', 'proveQuiescent']) {
    if (source?.[name] !== true) problems.push({ code: 'SOURCE_CAPABILITY_UNVERIFIED', capability: name, message: `The source has not verified ${name}.` });
  }
  for (const name of ['adoptPaused', 'nativeSessionResume', 'stop']) {
    if (target?.[name] !== true) problems.push({ code: 'TARGET_CAPABILITY_UNVERIFIED', capability: name, message: `The target has not verified ${name}.` });
  }
  return problems;
}

function assertSnapshot(snapshot, projectId, workerIds) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.workers)) throw new BridgeError('SNAPSHOT_INVALID', 'The adapter returned an invalid project snapshot.');
  text(snapshot.instanceId, 'Source instance ID');
  text(snapshot.project?.root, 'Project root');
  if (snapshot.project?.id !== projectId) throw new BridgeError('PROJECT_IDENTITY_MISMATCH', 'The adapter returned a different project.');
  text(snapshot.fingerprint, 'Snapshot fingerprint');
  const ids = snapshot.workers.map(worker => worker.id);
  if (new Set(ids).size !== ids.length) throw new BridgeError('SNAPSHOT_INVALID', 'The source snapshot contains duplicate worker IDs.');
  for (const id of workerIds) if (!ids.includes(id)) throw new BridgeError('WORKER_NOT_FOUND', 'A requested worker is absent from the source snapshot.');
  return snapshot;
}

function publicOperation(operation) {
  if (!operation) return undefined;
  const { state, ...rest } = operation;
  return sanitize({ ...rest, status: state });
}

function adapterError(error, action) {
  if (error instanceof BridgeError || error instanceof StoreError) return { code: error.code, message: error.message, action };
  // Adapter exceptions can contain authorization headers or command arguments.
  return { code: 'ADAPTER_FAILURE', message: `The adapter failed during ${action || 'an operation'}; control remains held.`, action };
}

/** All mutations pass through this journal; construction never dispatches. */
export class BridgeEngine {
  constructor({ stateDir, source, target, pilotLimit = 2 }) {
    text(stateDir, 'State directory');
    this.store = new BridgeStore(stateDir, { pilotLimit });
    this.source = source;
    this.target = target;
    this.executorId = randomUUID();
    this.inFlight = new Set();
  }

  async exportProject({ projectId }) {
    text(projectId, 'Project ID');
    if (typeof this.source?.exportProject !== 'function') throw new BridgeError('EXPORT_UNSUPPORTED', 'The source does not implement non-destructive export.');
    const manifest = await this.source.exportProject(projectId);
    if (!manifest || typeof manifest !== 'object') throw new BridgeError('EXPORT_INVALID', 'The source did not return an immutable export reference.');
    return { status: 'EXPORTED', projectId, manifest: sanitize(manifest) };
  }

  async _capabilities() {
    const [source, target] = await Promise.all([
      typeof this.source?.capabilities === 'function' ? this.source.capabilities() : {},
      typeof this.target?.capabilities === 'function' ? this.target.capabilities() : {},
    ]);
    return { source: source ?? {}, target: target ?? {} };
  }

  async planMigration({ projectId, workerIds }) {
    text(projectId, 'Project ID');
    if (!Array.isArray(workerIds) || !workerIds.length || workerIds.length > this.store.pilotLimit) {
      throw new BridgeError('PILOT_LIMIT', 'Select one or two explicit workers for the pilot.');
    }
    workerIds.forEach(id => text(id, 'Worker ID', 512));
    if (new Set(workerIds).size !== workerIds.length) throw new BridgeError('DUPLICATE_WORKER', 'Pilot worker IDs must be distinct.');
    const selectedIds = [...workerIds].sort();
    const snapshot = assertSnapshot(await this.source.snapshot(projectId, selectedIds), projectId, selectedIds);
    const capabilities = await this._capabilities();
    const workers = selectedIds.map(id => clone(snapshot.workers.find(worker => worker.id === id)));
    const problems = [...capabilityProblems(capabilities.source, capabilities.target), ...workers.flatMap(workerProblems)];
    const workerFingerprints = Object.fromEntries(workers.map(worker => [worker.id, hash(preservedWorker(worker))]));
    const identity = { instanceId: snapshot.instanceId, projectId, projectRoot: canonicalPath(snapshot.project.root) };
    const body = { identity, workerIds: selectedIds, workerFingerprints, capabilities, problems };
    const planId = `plan-${hash(body).slice(0, 40)}`;
    const plan = this.store.putPlan({
      planId, createdAt: timestamp(), status: problems.length ? 'HOLD' : 'READY',
      ...body, workers, sourceSnapshotFingerprint: snapshot.fingerprint,
      notice: 'A dry run does not establish source exclusion or transfer ownership.',
    });
    return sanitize(plan);
  }

  _planWorker(planId, workerId) {
    const plan = this.store.getPlan(planId);
    if (!plan) throw new BridgeError('PLAN_NOT_FOUND', 'The requested migration plan does not exist.');
    const worker = plan.workers.find(item => item.id === workerId);
    if (!worker) throw new BridgeError('WORKER_NOT_IN_PLAN', 'The selected worker is not part of this migration plan.');
    return { plan, worker };
  }

  async _fresh(plan, worker, { checkBusy = true } = {}) {
    const snapshot = assertSnapshot(await this.source.snapshot(plan.identity.projectId, [worker.id]), plan.identity.projectId, [worker.id]);
    if (snapshot.instanceId !== plan.identity.instanceId || canonicalPath(snapshot.project.root) !== plan.identity.projectRoot) {
      throw new BridgeError('SOURCE_IDENTITY_CHANGED', 'The source instance or project root differs from the plan.');
    }
    const current = snapshot.workers.find(item => item.id === worker.id);
    if (hash(preservedWorker(current)) !== plan.workerFingerprints[worker.id]) {
      throw new BridgeError('STALE_PLAN', 'The selected worker, goal, session, or worktree changed after planning.');
    }
    if (checkBusy && workerProblems(current).some(item => item.code === 'SOURCE_BUSY')) {
      throw new BridgeError('SOURCE_BUSY', 'The selected source worker is active.');
    }
    return snapshot;
  }

  _update(operation, changes, event) {
    return this.store.updateOperation(operation.operationId, changes, event);
  }

  _intent(operation, action) {
    return this._update(operation, { state: action, pending: { action, createdAt: timestamp() }, error: null }, 'intent_recorded');
  }

  _receipt(operation, name, receipt, phase) {
    return this._update(operation, {
      phase, state: phase, pending: null, error: null,
      // Native fencing receipts can contain opaque release capabilities. Keep
      // them private in the local database; redact only at public boundaries.
      receipts: { ...operation.receipts, [name]: clone(receipt ?? { acknowledged: true }) },
    }, 'receipt_recorded');
  }

  _hold(operation, error) {
    const latest = this.store.getOperation(operation.operationId) ?? operation;
    return this._update(latest, { state: 'HOLD', error: adapterError(error, latest.pending?.action ?? latest.phase) }, 'operation_held');
  }

  async _exclusive(operationId, fn) {
    const operation = this.store.getOperation(operationId);
    if (!operation) throw new BridgeError('OPERATION_NOT_FOUND', 'The requested operation does not exist.');
    if (this.inFlight.has(operationId)) return { ...publicOperation(operation), status: 'BUSY', reason: 'This operation is already running.' };
    const claim = this.store.acquireExecution(operationId, this.executorId);
    if (!claim.acquired) return { ...publicOperation(operation), status: 'BUSY', reason: claim.reason };
    this.inFlight.add(operationId);
    try { return await fn(operation); }
    catch (error) { return publicOperation(this._hold(this.store.getOperation(operationId), error)); }
    finally {
      this.inFlight.delete(operationId);
      this.store.releaseExecution(operationId, this.executorId);
    }
  }

  _fenceReceipt(operation) { return { ...(operation.receipts.fence ?? {}), operationId: operation.operationId, recovery: !operation.receipts.fence }; }

  async _proveSource(worker, operation) {
    const proof = await this.source.verifyFence(worker, this._fenceReceipt(operation));
    if (proof?.fenced !== true) throw new BridgeError('SOURCE_FENCE_UNPROVEN', 'The source has not proved durable dispatch exclusion.');
    if (proof?.quiescent !== true) throw new BridgeError('SOURCE_NOT_QUIESCENT', 'A source-owned worker may still be active.');
    return clone(proof);
  }

  _continuity(worker, observed) {
    if (!observed || observed.exists === false || observed.sessionId !== worker.session.id) {
      throw new BridgeError('SESSION_CONTINUITY_UNPROVEN', 'The target did not report the original native session ID.');
    }
    if (observed.goal !== worker.goal) throw new BridgeError('GOAL_CONTINUITY_UNPROVEN', 'The target goal differs from the preserved source goal.');
    if (observed.model !== worker.model || typeof observed.effort !== 'string' || observed.effort.toLowerCase() !== 'medium' || observed.fast !== false) {
      throw new BridgeError('TARGET_MODEL_POLICY', 'The target did not confirm the exact Luna model, Medium reasoning, and Fast mode off.');
    }
    if (observed.active === true && observed.quiescent === true) throw new BridgeError('TARGET_STATE_AMBIGUOUS', 'The target reported contradictory runtime state.');
    if (observed.worktreePath && canonicalPath(observed.worktreePath) !== canonicalPath(worker.worktree.canonicalPath || worker.worktree.path)) {
      throw new BridgeError('WORKTREE_CONTINUITY_UNPROVEN', 'The target reported a different worktree path.');
    }
    return observed;
  }

  async _reconcilePending(operation, worker) {
    const action = operation.pending?.action;
    if (!action) return operation;
    if (action === 'FENCING') {
      const proof = await this._proveSource(worker, operation);
      return this._receipt(operation, 'fence', { ...proof, operationId: operation.operationId, recovered: true }, 'SOURCE_FENCED');
    }
    if (action === 'ADOPTING' || action === 'STARTING') {
      const observed = this._continuity(worker, await this.target.status(worker, { operationId: operation.operationId }));
      if (action === 'ADOPTING') {
        if (observed.active !== false || observed.quiescent !== true) throw new BridgeError('ADOPTION_OUTCOME_UNKNOWN', 'Paused adoption was not proved; it will not be repeated blindly.');
        return this._receipt(operation, 'adoption', { operationId: operation.operationId, recovered: true, status: observed }, 'TARGET_ADOPTED_PAUSED');
      }
      if (observed.active !== true && observed.started !== true && !observed.startedAt) {
        throw new BridgeError('START_OUTCOME_UNKNOWN', 'A lost start receipt cannot distinguish a completed worker from one never started.');
      }
      return this._receipt(operation, 'start', { operationId: operation.operationId, recovered: true, status: observed }, 'TARGET_ACTIVE');
    }
    throw new BridgeError('ROLLBACK_IN_PROGRESS', 'Finish rollback before attempting to migrate or verify this operation.');
  }

  async migrateAgent({ planId, workerId, operationId }) {
    text(planId, 'Plan ID', 512); text(workerId, 'Worker ID', 512); text(operationId, 'Operation ID', 512);
    const { plan, worker } = this._planWorker(planId, workerId);
    const workerKey = hash([plan.identity.instanceId, plan.identity.projectId, workerId]);
    this.store.createOperation({
      operationId, kind: 'migration', planId, projectId: plan.identity.projectId,
      workerId, workerKey, state: 'PLANNED', phase: 'PLANNED', pending: null, receipts: {}, error: null,
    }, hash({ kind: 'migration', planId, workerId }));
    return this._exclusive(operationId, async operation => {
      if (['VERIFIED', 'ROLLED_BACK'].includes(operation.phase)) return publicOperation(operation);
      const capabilities = await this._capabilities();
      const problems = [...capabilityProblems(capabilities.source, capabilities.target), ...workerProblems(worker).filter(item => item.code !== 'SOURCE_BUSY')];
      if (problems.length) throw new BridgeError('CAPABILITY_OR_POLICY_HOLD', problems.map(item => item.message).join(' '));
      for (const [adapter, names] of [[this.source, ['snapshot', 'fence', 'verifyFence', 'releaseFence']], [this.target, ['adoptPaused', 'start', 'status', 'stop']]]) {
        if (names.some(name => typeof adapter?.[name] !== 'function')) throw new BridgeError('ADAPTER_INCOMPLETE', 'A verified capability lacks its required adapter method.');
      }
      // Once target execution began, dirty files may legitimately change. Never
      // compare them to the pre-migration snapshot or replay the start action.
      if (operation.phase === 'TARGET_ACTIVE' || operation.pending?.action === 'STARTING') {
        operation = await this._reconcilePending(operation, worker);
        return this._verify(operation, worker);
      }
      const fresh = await this._fresh(plan, worker);
      const reservation = this.store.reserve({ operationId, workerKey, resourceKeys: resourceKeys(worker) });
      operation = this._update(operation, { reservation }, 'reservation_confirmed');
      operation = await this._reconcilePending(operation, worker);
      if (operation.phase === 'PLANNED') {
        operation = this._intent(operation, 'FENCING');
        const receipt = await this.source.fence(worker, { operationId, expectedFingerprint: fresh.fingerprint });
        operation = this._receipt(operation, 'fence', receipt, 'SOURCE_FENCED');
      }
      await this._proveSource(worker, operation);
      await this._fresh(plan, worker, { checkBusy: false });
      if (operation.phase === 'SOURCE_FENCED') operation = this._update(operation, { state: 'QUIESCENT', phase: 'QUIESCENT', error: null }, 'source_quiescent');
      if (operation.phase === 'QUIESCENT') {
        operation = this._intent(operation, 'ADOPTING');
        const adoption = await this.target.adoptPaused(worker, { operationId });
        if (!adoption || typeof adoption !== 'object') throw new BridgeError('ADOPTION_RECEIPT_MISSING', 'The target did not return a paused-adoption receipt.');
        operation = this._receipt(operation, 'adoption', adoption, 'TARGET_ADOPTED_PAUSED');
      }
      if (operation.phase !== 'TARGET_ADOPTED_PAUSED') throw new BridgeError('MIGRATION_STATE_INVALID', 'The journal is not at a safe target-start boundary.');
      const paused = this._continuity(worker, await this.target.status(worker, { operationId }));
      if (paused.active !== false || paused.quiescent !== true) throw new BridgeError('TARGET_NOT_PAUSED', 'The target must prove paused adoption before launch.');
      await this._proveSource(worker, operation);
      await this._fresh(plan, worker, { checkBusy: false });
      operation = this._intent(operation, 'STARTING');
      const started = await this.target.start(worker, { operationId, adoption: operation.receipts.adoption });
      operation = this._receipt(operation, 'start', started, 'TARGET_ACTIVE');
      return this._verify(operation, worker);
    });
  }

  async _verify(operation, worker) {
    const source = await this._proveSource(worker, operation);
    const target = this._continuity(worker, await this.target.status(worker, { operationId: operation.operationId }));
    if (target.active !== true && target.quiescent !== true) throw new BridgeError('TARGET_STATE_UNKNOWN', 'The target runtime is neither active nor proven quiescent.');
    if (target.active !== true && target.started !== true && !target.startedAt && operation.receipts.start?.started !== true) {
      throw new BridgeError('TARGET_START_UNPROVEN', 'A paused target alone does not prove native session execution.');
    }
    operation = this._receipt(operation, 'verification', { source, target, verifiedAt: timestamp() }, 'VERIFIED');
    return publicOperation(operation);
  }

  async verifyMigration({ operationId }) {
    text(operationId, 'Operation ID', 512);
    return this._exclusive(operationId, async operation => {
      if (operation.kind !== 'migration') throw new BridgeError('WRONG_OPERATION_KIND', 'Isolated execution receipts do not establish migration continuity.');
      if (operation.phase === 'ROLLED_BACK') return publicOperation(operation);
      const { worker } = this._planWorker(operation.planId, operation.workerId);
      operation = await this._reconcilePending(operation, worker);
      if (!['TARGET_ACTIVE', 'VERIFIED'].includes(operation.phase)) throw new BridgeError('NOT_STARTED', 'Migration has not reached target execution.');
      return this._verify(operation, worker);
    });
  }

  async rollbackMigration({ operationId }) {
    text(operationId, 'Operation ID', 512);
    return this._exclusive(operationId, async operation => {
      if (operation.kind !== 'migration') throw new BridgeError('WRONG_OPERATION_KIND', 'This rollback is for migration operations only.');
      if (operation.phase === 'ROLLED_BACK') return publicOperation(operation);
      const { plan, worker } = this._planWorker(operation.planId, operation.workerId);
      const targetMayExist = Boolean(operation.receipts.adoption || operation.receipts.start
        || ['ADOPTING', 'STARTING', 'STOPPING', 'RELEASING_SOURCE'].includes(operation.pending?.action));
      if (targetMayExist) {
        let observed = await this.target.status(worker, { operationId });
        // A drifted goal or model blocks verification, but must not prevent
        // stopping the same verified native session during rollback.
        if (observed?.exists !== false && observed?.sessionId !== worker.session.id) {
          throw new BridgeError('ROLLBACK_TARGET_IDENTITY', 'The target session identity is uncertain; no worker will be stopped.');
        }
        if (observed?.operationId && observed.operationId !== operationId) {
          throw new BridgeError('ROLLBACK_TARGET_IDENTITY', 'The target reported a different operation.');
        }
        if (observed?.worktreePath && canonicalPath(observed.worktreePath) !== canonicalPath(worker.worktree.canonicalPath || worker.worktree.path)) {
          throw new BridgeError('ROLLBACK_TARGET_IDENTITY', 'The target reported a different worktree.');
        }
        if (observed?.active === true) {
          if ((await this.target.capabilities())?.stop !== true) throw new BridgeError('STOP_UNVERIFIED', 'The target stop capability is no longer verified.');
          operation = this._intent(operation, 'STOPPING');
          const stopped = await this.target.stop(worker, { operationId, adoption: operation.receipts.adoption });
          operation = this._receipt(operation, 'stop', stopped, 'TARGET_STOPPED');
          observed = await this.target.status(worker, { operationId });
        }
        if (observed?.active !== false || observed?.quiescent !== true) throw new BridgeError('TARGET_STOP_UNPROVEN', 'The target may still be active; source ownership remains fenced.');
        operation = this._receipt(operation, 'targetQuiescence', observed, 'TARGET_STOPPED');
      }
      const sourceWasTouched = Boolean(operation.receipts.fence || operation.pending?.action === 'FENCING'
        || operation.receipts.sourceRelease || operation.pending?.action === 'RELEASING_SOURCE');
      if (sourceWasTouched) {
        const snapshot = assertSnapshot(await this.source.snapshot(plan.identity.projectId, [worker.id]), plan.identity.projectId, [worker.id]);
        if (snapshot.instanceId !== plan.identity.instanceId || canonicalPath(snapshot.project.root) !== plan.identity.projectRoot) {
          throw new BridgeError('SOURCE_IDENTITY_CHANGED', 'Rollback will not release a different source instance.');
        }
        const current = snapshot.workers.find(item => item.id === worker.id);
        if (current.session?.id !== worker.session.id || current.session?.provider !== worker.session.provider
          || canonicalPath(current.session?.home) !== canonicalPath(worker.session.home)
          || canonicalPath(current.session?.cwd) !== canonicalPath(worker.session.cwd)
          || canonicalPath(current.worktree?.canonicalPath || current.worktree?.path) !== canonicalPath(worker.worktree.canonicalPath || worker.worktree.path)
          || canonicalPath(current.worktree?.gitCommonDir) !== canonicalPath(worker.worktree.gitCommonDir)
          || (current.worktree?.branch ?? null) !== (worker.worktree.branch ?? null)) {
          throw new BridgeError('ROLLBACK_IDENTITY_CHANGED', 'The source session, profile, repository, or branch identity changed; preserve the work and investigate.');
        }
        // This captures newer target edits. It intentionally does not compare or
        // restore the old dirty fingerprint, HEAD, or branch.
        operation = this._receipt(operation, 'preservedOnRollback', { worktree: current.worktree, sessionId: current.session.id }, 'TARGET_STOPPED');
        let proof = await this.source.verifyFence(worker, this._fenceReceipt(operation));
        if (proof?.fenced === true) {
          if (proof.quiescent !== true) throw new BridgeError('SOURCE_NOT_QUIESCENT', 'Source activity is ambiguous before ownership release.');
          operation = this._intent(operation, 'RELEASING_SOURCE');
          const released = await this.source.releaseFence(worker, { operationId, receipt: operation.receipts.fence });
          operation = this._receipt(operation, 'sourceRelease', released, 'SOURCE_RELEASED');
          proof = await this.source.verifyFence(worker, this._fenceReceipt(operation));
        }
        if (proof?.fenced !== false) throw new BridgeError('SOURCE_RELEASE_UNPROVEN', 'The source has not confirmed release of its dispatch exclusion.');
      }
      this.store.releaseOwnership(operationId);
      operation = this._update(operation, { phase: 'ROLLED_BACK', state: 'ROLLED_BACK', pending: null, error: null }, 'rollback_complete');
      return publicOperation(operation);
    });
  }

  reservePilot({ operationId, workerId, worktreePath, sessionId, sessionProvider = 'codex', sessionHome }) {
    text(operationId, 'Operation ID', 512); text(workerId, 'Worker ID', 512);
    text(sessionId, 'Session ID', 512); text(sessionProvider, 'Session provider', 128);
    const normalizedPath = canonicalPath(worktreePath);
    const workerKey = `isolated:${workerId}`;
    const payload = { kind: 'isolated-pilot', workerId, worktreePath: normalizedPath, sessionId, sessionProvider: sessionProvider.toLowerCase(), sessionHome: sessionHome ? canonicalPath(sessionHome) : null };
    let { operation } = this.store.createOperation({
      operationId, kind: 'isolated-pilot', workerId, workerKey, state: 'PLANNED', phase: 'PLANNED',
      pending: null, receipts: {}, error: null, pilot: payload,
    }, hash(payload));
    const claim = this.store.acquireExecution(operationId, this.executorId);
    if (!claim.acquired) return { ...publicOperation(operation), status: 'BUSY', reason: claim.reason };
    try {
      operation = this.store.getOperation(operationId);
      if (operation.phase === 'PILOT_RECORDED') return publicOperation(operation);
      const reservation = this.store.reserve({ operationId, workerKey, resourceKeys: [
        `worktree:${normalizedPath}`, `session:${stableStringify([sessionProvider.toLowerCase(), sessionId])}`,
      ] });
      operation = this._update(operation, { state: 'PILOT_RESERVED', phase: 'PILOT_RESERVED', reservation, error: null }, 'pilot_reserved');
    } catch (error) { operation = this._hold(operation, error); }
    finally { this.store.releaseExecution(operationId, this.executorId); }
    return publicOperation(operation);
  }

  recordPilot({ operationId, receipt }) {
    text(operationId, 'Operation ID', 512);
    let operation = this.store.getOperation(operationId);
    if (!operation || operation.kind !== 'isolated-pilot') throw new BridgeError('PILOT_NOT_FOUND', 'Reserve an isolated pilot before recording execution.');
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new BridgeError('INVALID_RECEIPT', 'A pilot receipt must be an object.');
    const claim = this.store.acquireExecution(operationId, this.executorId);
    if (!claim.acquired) return { ...publicOperation(operation), status: 'BUSY', reason: claim.reason };
    try {
      operation = this.store.getOperation(operationId);
      const receiptHash = hash(receipt);
      if (operation.receiptHash) {
        if (operation.receiptHash !== receiptHash) throw new BridgeError('IDEMPOTENCY_CONFLICT', 'This operation already has a different pilot receipt.');
        return publicOperation(operation);
      }
      if (operation.phase !== 'PILOT_RESERVED') throw new BridgeError('PILOT_NOT_RESERVED', 'The isolated pilot does not own its resources.');
      if (receipt.sessionId && receipt.sessionId !== operation.pilot.sessionId) {
        // A newly created isolated session ID can become known after launch;
        // register its exclusion before accepting its execution receipt.
        this.store.reserve({ operationId, workerKey: operation.workerKey, resourceKeys: [
          `worktree:${operation.pilot.worktreePath}`, `session:${stableStringify([operation.pilot.sessionProvider, text(receipt.sessionId, 'Session ID', 512)])}`,
        ] });
      }
      return publicOperation(this._update(operation, {
        state: 'PILOT_RECORDED', phase: 'PILOT_RECORDED', receiptHash,
        receipts: { execution: sanitize(receipt) },
        qualification: 'ISOLATED_EXECUTION_ONLY',
      }, 'isolated_execution_recorded'));
    } finally { this.store.releaseExecution(operationId, this.executorId); }
  }

  status() {
    return {
      pilotLimit: this.store.pilotLimit,
      lifetimeWorkers: this.store.reservations().length,
      reservations: this.store.reservations(),
      ownership: this.store.owners(),
      operations: this.store.listOperations().map(publicOperation),
      plans: this.store.listPlans().map(({ planId, createdAt, status, identity, workerIds, problems }) => ({ planId, createdAt, status, identity, workerIds, problems })),
      startupDispatch: false,
      leaseExpiryTransfersOwnership: false,
    };
  }

  close() {
    if (this.inFlight.size) throw new BridgeError('BRIDGE_BUSY', 'Cannot close the engine while an operation is running.');
    this.store.close();
  }
}
