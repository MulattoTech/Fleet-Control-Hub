import { execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { canonicalPath, stableStringify, BridgeError } from './engine.mjs';
import { inspectWorktree } from './git-preservation.mjs';
import { redact } from './shared.mjs';

const execute = promisify(execFile);
const digest = (value) => createHash('sha256').update(stableStringify(value)).digest('hex');
const now = () => new Date().toISOString();
const clone = (value) => JSON.parse(JSON.stringify(value));

function requireText(value, name, max = 16_384) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new BridgeError('PILOT_CONFIG_INVALID', `${name} must be nonempty bounded text.`);
  return value;
}

function requireId(value, name) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,150}$/.test(value)) throw new BridgeError('PILOT_CONFIG_INVALID', `${name} must be a bounded identifier.`);
  return value;
}

function inside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function gitIdentity(input) {
  try {
    const canonical = await realpath(input);
    const options = { shell: false, windowsHide: true, encoding: 'utf8', timeout: 20_000, maxBuffer: 512 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } };
    const top = (await execute('git', ['-C', canonical, 'rev-parse', '--show-toplevel'], options)).stdout.trim();
    const common = (await execute('git', ['-C', canonical, 'rev-parse', '--path-format=absolute', '--git-common-dir'], options)).stdout.trim();
    if (canonicalPath(top) !== canonicalPath(canonical)) throw new Error('not a worktree root');
    return { path: canonical, gitCommonDir: await realpath(common) };
  } catch {
    throw new BridgeError('PILOT_GIT_IDENTITY_UNPROVEN', 'A configured pilot path is not an inspectable Git worktree root.');
  }
}

function supportsMedium(model) {
  const choices = [
    ...(model.efforts ?? []), ...(model.effortLevels ?? []), ...(model.supportedReasoningEfforts ?? []),
    ...(model.options?.find((option) => option.id === 'effort')?.kind?.choices ?? []),
  ];
  return choices.some((choice) => (typeof choice === 'string' ? choice : choice.value ?? choice.reasoningEffort ?? choice.id) === 'medium');
}

export function buildPilotSpec(worker) {
  return `Goal to set in the native Codex session: ${worker.goal}\n\n` +
    'This is an isolated M-TechLabs migration qualification task. Work only in the current pilot worktree. ' +
    'First set the exact goal above using your native goal tool if that tool is available. A task prompt alone is not a saved native goal; if no native goal tool is available, report that limitation. ' +
    'Do not create helper workers or subagents, change models, enable Fast mode, edit files, install software, commit, push, merge, or contact production orchestrators. ' +
    'Use read-only commands to report the current Git HEAD, current branch, and git status --porcelain. ' +
    'State whether the worktree is clean. Do not remediate changes. Report the result through the supplied Orca completion mechanism, then stop.\n';
}

/** An isolated execution pilot. It never invokes the production migration path. */
export class PilotRunner {
  constructor({ stateDir, engine, target, config }) {
    if (!engine?.store || typeof engine.reservePilot !== 'function' || typeof engine.recordPilot !== 'function') throw new BridgeError('PILOT_ENGINE_REQUIRED', 'A shared bridge engine is required for lifetime admission.');
    if (!config || !Array.isArray(config.workers) || config.workers.length !== 2) throw new BridgeError('PILOT_EXACTLY_TWO', 'The isolated pilot requires exactly two configured workers.');
    if (config.effort !== 'medium' || config.fast !== false || typeof config.model !== 'string' || !/luna/i.test(config.model)) throw new BridgeError('PILOT_MODEL_POLICY', 'The pilot requires a verified Luna model, Medium reasoning, and Fast off.');
    this.stateDir = requireText(stateDir, 'Pilot state directory');
    canonicalPath(stateDir);
    this.engine = engine;
    this.target = target;
    this.evidenceProvider = config.evidenceProvider;
    this.config = {
      projectId: requireId(config.projectId, 'Project ID'),
      repositoryRoot: requireText(config.repositoryRoot, 'Isolated repository root'),
      productionRoot: requireText(config.productionRoot, 'Production repository root'),
      coordinatorPath: requireText(config.coordinatorPath, 'Coordinator worktree'),
      model: config.model, effort: config.effort, fast: config.fast,
      expectedAuthMode: config.expectedAuthMode ?? null,
      reviewedHookDigests: config.reviewedHookDigests ?? [],
      workers: config.workers.map((worker) => ({ id: requireId(worker.id, 'Worker ID'), worktreePath: requireText(worker.worktreePath, 'Worker worktree'), goal: requireText(worker.goal, 'Native goal'), specFile: requireText(worker.specFile, 'Task specification path') })),
    };
    const workers = this.config.workers;
    if (new Set(workers.map((worker) => worker.id)).size !== 2 || new Set(workers.map((worker) => canonicalPath(worker.worktreePath))).size !== 2) throw new BridgeError('PILOT_DUPLICATE_WORKER', 'Pilot worker IDs and canonical worktree paths must be distinct.');
    for (const value of [this.config.repositoryRoot, this.config.productionRoot, this.config.coordinatorPath, ...workers.map((worker) => worker.specFile)]) canonicalPath(value);
    this.fingerprint = digest(this.config);
    this.pointerPath = path.join(this.stateDir, 'pilot-controller.json');
    this.executorId = randomUUID();
    this.inFlight = new Set();
  }

  _operation(operationId) { return this.engine.store.getOperation(operationId); }
  _state(operationId) { return this._operation(operationId)?.pilotRunner; }

  _save(state, event = 'pilot_progress') {
    state.updatedAt = now();
    this.engine.store.updateOperation(state.operationId, { state: state.status, phase: state.phase, pending: state.pending, pilotRunner: clone(state) }, event);
    return state;
  }

  _public(state) {
    if (!state) return { status: 'NOT_STARTED', configuredWorkers: 2, fullCutover: false, sourceMigrationQualified: false };
    return redact({ ...state, fullCutover: false, sourceMigrationQualified: false, qualificationScope: 'ISOLATED_EXECUTION_ONLY' });
  }

  async _pointer() {
    try { return JSON.parse(await readFile(this.pointerPath, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw new BridgeError('PILOT_JOURNAL_UNREADABLE', 'The pilot pointer could not be read.'); }
  }

  async _claimPointer(operationId) {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const value = { operationId, configFingerprint: this.fingerprint };
    try {
      const file = await open(this.pointerPath, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(value) + '\n'); await file.sync(); } finally { await file.close(); }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = await this._pointer();
      if (previous?.operationId !== operationId || previous.configFingerprint !== this.fingerprint) throw new BridgeError('PILOT_ALREADY_ASSIGNED', 'This pilot state directory already belongs to another operation or configuration.');
    }
  }

  async _exclusive(operationId, action) {
    if (this.inFlight.has(operationId)) return { ...this._public(this._state(operationId)), status: 'BUSY' };
    const claim = this.engine.store.acquireExecution(operationId, this.executorId);
    if (!claim.acquired) return { ...this._public(this._state(operationId)), status: 'BUSY', reason: claim.reason };
    this.inFlight.add(operationId);
    try { return await action(); }
    finally { this.inFlight.delete(operationId); this.engine.store.releaseExecution(operationId, this.executorId); }
  }

  async _isolation() {
    const paths = [this.config.productionRoot, this.config.repositoryRoot, this.config.coordinatorPath, ...this.config.workers.map((worker) => worker.worktreePath)];
    const identities = await Promise.all(paths.map(gitIdentity));
    const [production, repository, coordinator, ...workers] = identities;
    const common = canonicalPath(repository.gitCommonDir);
    if (common === canonicalPath(production.gitCommonDir) || canonicalPath(repository.path) === canonicalPath(production.path)) throw new BridgeError('PILOT_NOT_ISOLATED', 'The pilot shares production Git metadata. Use a separate repository clone.');
    if (canonicalPath(coordinator.path) !== canonicalPath(repository.path)) throw new BridgeError('PILOT_COORDINATOR_PATH', 'The coordinator must use the isolated primary clone.');
    if (new Set([coordinator, ...workers].map((identity) => canonicalPath(identity.path))).size !== 3) throw new BridgeError('PILOT_PATH_COLLISION', 'The coordinator and both workers must use three distinct worktrees.');
    if ([coordinator, ...workers].some((identity) => canonicalPath(identity.gitCommonDir) !== common)) throw new BridgeError('PILOT_COMMON_DIR_MISMATCH', 'Every pilot worktree must belong to the isolated clone.');
    for (const worker of this.config.workers) {
      const specParent = await realpath(path.dirname(worker.specFile));
      if (inside(production.path, specParent) || inside(production.gitCommonDir, specParent)) throw new BridgeError('PILOT_SPEC_INSIDE_PRODUCTION', 'Pilot specification files must stay outside production.');
    }
    return { production, repository, coordinator, workers, separated: true };
  }

  async _policyConfig(worker) {
    let source;
    const filename = path.join(worker.worktreePath, '.codex', 'config.toml');
    try { source = await readFile(filename, 'utf8'); } catch { throw new BridgeError('PILOT_CONFIG_MISSING', 'Each isolated worktree needs its own reviewed Codex configuration.'); }
    if (Buffer.byteLength(source) > 16_384) throw new BridgeError('PILOT_CONFIG_UNREVIEWED', 'The isolated Codex configuration exceeds the pilot review bound.');
    const expected = { service_tier: 'default', model: this.config.model, model_reasoning_effort: 'medium', sandbox_mode: 'read-only', approval_policy: 'never' };
    const found = {};
    for (const raw of source.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const match = line.match(/^([a-z_]+)\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/);
      if (!match || !Object.hasOwn(expected, match[1]) || Object.hasOwn(found, match[1])) throw new BridgeError('PILOT_CONFIG_UNREVIEWED', 'Pilot configuration may contain only the five reviewed root policy settings.');
      found[match[1]] = match[2] ?? match[3];
    }
    if (Object.entries(expected).some(([key, value]) => found[key] !== value)) throw new BridgeError('PILOT_CONFIG_POLICY', 'The isolated native Codex configuration does not match the pilot policy.');
    return { path: filename, sha256: createHash('sha256').update(source).digest('hex'), settings: found, effectiveSettingsProven: false };
  }

  async _preflight() {
    const isolation = await this._isolation();
    const capabilities = await this.target.capabilities();
    if (capabilities.available !== true || capabilities.workerLifecycle !== true || capabilities.existingWorktreeAdoption !== true) throw new BridgeError('PILOT_TARGET_UNAVAILABLE', 'The qualified Orca runtime is not ready for an isolated pilot.');
    const models = await this.target.listModels();
    const model = models.find((entry) => entry.id === this.config.model);
    if (!model || !supportsMedium(model)) throw new BridgeError('PILOT_MODEL_UNPROVEN', 'The live Codex catalog must explicitly support the selected Luna model and Medium effort.');
    const policies = await Promise.all(this.config.workers.map((worker) => this._policyConfig(worker)));
    const baselines = await Promise.all(this.config.workers.map((worker) => inspectWorktree(worker.worktreePath)));
    if (baselines.some((baseline) => !baseline.complete)) throw new BridgeError('PILOT_BASELINE_INCOMPLETE', 'The isolated worktree preservation baseline is incomplete.');
    return { isolation, capabilities, model, policies, baselines, checkedAt: now() };
  }

  async _mutate(state, action, workerId, fn) {
    state.pending = { action, workerId: workerId ?? null, recordedAt: now() };
    state.events.push({ ...state.pending, state: 'INTENT' });
    this._save(state, 'pilot_intent_recorded');
    const receipt = await fn();
    state.events.at(-1).state = 'RECEIVED';
    state.pending = null;
    return receipt;
  }

  _hold(state, error) {
    state.status = 'HOLD';
    state.error = { code: typeof error?.code === 'string' ? error.code : 'PILOT_ACTION_FAILED', message: error instanceof BridgeError ? error.message : 'The pilot action did not complete with a confirmed receipt; no automatic retry was made.' };
    this._save(state, 'pilot_held');
    return this._public(state);
  }

  async start({ operationId }) {
    requireId(operationId, 'Operation ID');
    const pointer = await this._pointer();
    if (pointer && (pointer.operationId !== operationId || pointer.configFingerprint !== this.fingerprint)) throw new BridgeError('PILOT_ALREADY_ASSIGNED', 'This pilot has already been assigned; another two-worker run is not permitted.');
    const existing = this._state(operationId);
    if (existing) return this.status();
    const preflight = await this._preflight();
    await this._claimPointer(operationId);
    const state = {
      operationId, configFingerprint: this.fingerprint, projectId: this.config.projectId,
      status: 'STARTING', phase: 'PREFLIGHT_PASSED', createdAt: now(), updatedAt: now(),
      pending: null, error: null, events: [], preflight, adoption: null, coordinator: null, run: null,
      workers: this.config.workers.map((worker, index) => ({ ...worker, operationId: `${operationId}:${worker.id}`, reservation: null, task: null, start: null, dispatchId: null, baseline: preflight.baselines[index], policy: preflight.policies[index], observation: null, engineRecorded: false })),
    };
    const created = this.engine.store.createOperation({ operationId, kind: 'isolated-pilot-controller', state: state.status, phase: state.phase, pending: null, receipts: {}, pilotRunner: state }, this.fingerprint);
    if (!created.created) return this.status();
    return this._exclusive(operationId, async () => {
      try {
        for (const worker of state.workers) {
          worker.reservation = await this._mutate(state, 'RESERVE_WORKER', worker.id, () => this.engine.reservePilot({ operationId: worker.operationId, workerId: worker.id, worktreePath: worker.worktreePath, sessionId: `pending:${operationId}:${worker.id}`, sessionProvider: 'codex' }));
          this._save(state, 'pilot_worker_reserved');
          if (worker.reservation.status !== 'PILOT_RESERVED') throw new BridgeError('PILOT_ADMISSION_HOLD', 'The shared two-worker lifetime admission did not reserve both workers.');
        }
        for (const worker of state.workers) {
          const spec = buildPilotSpec(worker);
          worker.specSha256 = createHash('sha256').update(spec).digest('hex');
          await this._mutate(state, 'SAVE_SPECIFICATION', worker.id, async () => {
            try {
              const file = await open(worker.specFile, 'wx', 0o600);
              try { await file.writeFile(spec); await file.sync(); } finally { await file.close(); }
            } catch (error) {
              if (error.code !== 'EEXIST' || await readFile(worker.specFile, 'utf8') !== spec) throw new BridgeError('PILOT_SPEC_CONFLICT', 'An existing pilot specification differs; it was not overwritten.');
            }
            return { sha256: worker.specSha256 };
          });
          this._save(state, 'pilot_specification_saved');
        }
        state.adoption = await this._mutate(state, 'ADOPT_ISOLATED_WORKTREES', null, () => this.target.adoptWorktrees({ projectId: `pilot-${this.config.projectId}`, root: this.config.repositoryRoot, worktrees: this.config.workers.map((worker) => worker.worktreePath), reviewedHookDigests: this.config.reviewedHookDigests }));
        this._save(state, 'pilot_worktrees_adopted');
        state.coordinator = await this._mutate(state, 'CREATE_COORDINATOR_TERMINAL', null, () => this.target.createTerminal(this.config.coordinatorPath, { title: 'M-TechLabs isolated pilot coordinator', shell: 'pwsh.exe' }));
        this._save(state, 'pilot_coordinator_created');
        const from = state.coordinator.handle ?? state.coordinator.terminal?.handle;
        if (!from) throw new BridgeError('PILOT_COORDINATOR_UNPROVEN', 'Orca did not return the bridge-owned coordinator handle.');
        state.run = await this._mutate(state, 'CREATE_RUN', null, () => this.target.createRun({ objective: 'Qualify exactly two isolated MJobs Luna Medium workers with Fast off; no production changes and no helper agents.', from }));
        state.runId = state.run.run?.id ?? state.run.runId;
        this._save(state, 'pilot_run_created');
        if (!state.runId) throw new BridgeError('PILOT_RUN_UNPROVEN', 'Orca did not return the pilot run ID.');
        for (const worker of state.workers) {
          worker.task = await this._mutate(state, 'CREATE_TASK', worker.id, () => this.target.createTask({ runId: state.runId, from, title: `M-TechLabs isolated ${worker.id}`, specFile: worker.specFile }));
          worker.taskId = worker.task.task?.id ?? worker.task.taskId;
          this._save(state, 'pilot_task_created');
          if (!worker.taskId) throw new BridgeError('PILOT_TASK_UNPROVEN', 'Orca did not return a pilot task ID.');
        }
        for (const worker of state.workers) {
          await this._isolation();
          await this._policyConfig(worker);
          worker.start = await this._mutate(state, 'START_WORKER', worker.id, () => this.target.startWorker({ runId: state.runId, taskId: worker.taskId, from, worktreePath: worker.worktreePath, model: this.config.model, effort: 'medium' }));
          worker.dispatchId = worker.start.dispatchId ?? worker.start.dispatch?.id;
          this._save(state, 'pilot_worker_start_received');
          if (!worker.dispatchId) throw new BridgeError('PILOT_START_UNKNOWN', 'A worker launch lacks its dispatch ID; no additional worker was started.');
          const effective = worker.start.launch?.effective;
          if (effective && ((effective.model && effective.model !== this.config.model) || (effective.effort && effective.effort !== 'medium'))) throw new BridgeError('PILOT_LAUNCH_POLICY', 'The worker launch reported a different effective model or reasoning setting.');
        }
        state.status = 'RUNNING'; state.phase = 'WORKERS_STARTED';
        state.qualification = 'UNVERIFIED';
        this._save(state, 'pilot_workers_started');
        return this._public(state);
      } catch (error) { return this._hold(state, error); }
    });
  }

  _evidenceProblems(worker, evidence, after) {
    const problems = [];
    const add = (code) => problems.push(code);
    if (!evidence || typeof evidence !== 'object' || typeof evidence.source !== 'string' || !evidence.source.trim()) add('NATIVE_EVIDENCE_MISSING');
    if (typeof evidence?.sessionId !== 'string' || !evidence.sessionId.trim()) add('NATIVE_SESSION_ID_MISSING');
    if (evidence?.model !== this.config.model) add('EFFECTIVE_MODEL_UNPROVEN');
    if (evidence?.effort !== 'medium') add('EFFECTIVE_EFFORT_UNPROVEN');
    if (evidence?.fast !== false) add('FAST_OFF_UNPROVEN');
    if (evidence?.goal !== worker.goal || (evidence?.nativeGoalVerified !== true && evidence?.goalSource !== 'native')) add('NATIVE_GOAL_UNPROVEN');
    if (evidence?.completed !== true) add('COMPLETION_UNPROVEN');
    if (evidence?.active !== false || evidence?.quiescent !== true) add('QUIESCENCE_UNPROVEN');
    if (!evidence?.worktreePath || canonicalPath(evidence.worktreePath) !== canonicalPath(worker.worktreePath)) add('NATIVE_CWD_UNPROVEN');
    if (this.config.expectedAuthMode && evidence?.authMode !== this.config.expectedAuthMode) add('AUTH_MODE_UNPROVEN');
    if (!after?.complete || after.head !== worker.baseline.head || after.dirtyFingerprint !== worker.baseline.dirtyFingerprint || canonicalPath(after.gitCommonDir) !== canonicalPath(worker.baseline.gitCommonDir)) add('WORKTREE_CHANGED_OR_UNPROVEN');
    return problems;
  }

  async _observe(worker) {
    if (!worker.dispatchId) return { evidence: null, problems: ['DISPATCH_ID_MISSING'] };
    const [dispatch, output, after] = await Promise.all([
      this.target.getWorker(worker.dispatchId),
      this.target.readWorker(worker.dispatchId, { limit: 100 }),
      inspectWorktree(worker.worktreePath),
    ]);
    const evidence = typeof this.evidenceProvider === 'function'
      ? await this.evidenceProvider(clone(worker), { start: worker.start, dispatch, output, task: worker.task })
      : null;
    return { checkedAt: now(), dispatch: redact(dispatch), output: redact(output), after, evidence: redact(evidence), problems: this._evidenceProblems(worker, evidence, after) };
  }

  /** Read stored evidence only. No claims, reservations, qualification, or provider calls. */
  async peekStatus() {
    const pointer = await this._pointer();
    if (!pointer) return this._public(null);
    if (pointer.configFingerprint !== this.fingerprint) throw new BridgeError('PILOT_CONFIG_CHANGED', 'The configured pilot differs from its persisted journal.');
    const state = this._state(pointer.operationId);
    if (!state) return { status: 'HOLD', reason: 'Pilot pointer has no durable controller record.', fullCutover: false, sourceMigrationQualified: false };
    return this._public(state);
  }

  /** Explicit operate-scoped verification: observes providers and persists qualification. */
  async status() {
    const pointer = await this._pointer();
    if (!pointer) return this._public(null);
    if (pointer.configFingerprint !== this.fingerprint) throw new BridgeError('PILOT_CONFIG_CHANGED', 'The configured pilot differs from its persisted journal.');
    const state = this._state(pointer.operationId);
    if (!state) return { status: 'HOLD', reason: 'Pilot pointer has no durable controller record.', fullCutover: false, sourceMigrationQualified: false };
    return this._exclusive(state.operationId, async () => {
      if (state.status === 'ROLLED_BACK') return this._public(state);
      if (state.pending || state.phase !== 'WORKERS_STARTED') return this._hold(state, new BridgeError('PILOT_INTERRUPTED', 'An earlier pilot step is incomplete or uncertain. Start will not replay it; inspect the journal and roll back.'));
      try {
        await this._isolation();
        const observed = await Promise.allSettled(state.workers.map((worker) => this._observe(worker)));
        for (let i = 0; i < observed.length; i++) {
          state.workers[i].observation = observed[i].status === 'fulfilled' ? observed[i].value : { checkedAt: now(), evidence: null, problems: ['OBSERVATION_UNAVAILABLE'] };
        }
        const fleet = await this.target.listWorkers(state.runId);
        const fleetRows = Array.isArray(fleet) ? fleet : fleet.workers;
        const expected = new Set(state.workers.map((worker) => worker.dispatchId));
        const fleetProven = Array.isArray(fleetRows) && fleetRows.length === 2 && fleetRows.every((row) => expected.has(row.dispatchId)) && !fleet.page?.hasMore;
        state.fleetEvidence = { checkedAt: now(), exactlyTwo: fleetProven, dispatchIds: Array.isArray(fleetRows) ? fleetRows.map((row) => row.dispatchId) : [], pageComplete: !fleet.page?.hasMore };
        const nativeIds = state.workers.map((worker) => worker.observation.evidence?.sessionId).filter(Boolean);
        const uniqueNativeSessions = nativeIds.length === 2 && new Set(nativeIds).size === 2;
        const allProven = fleetProven && uniqueNativeSessions && state.workers.every((worker) => worker.observation.problems.length === 0);
        for (const worker of state.workers) {
          const nativeId = worker.observation.evidence?.sessionId;
          if (typeof nativeId === 'string' && nativeId.trim()) {
            this.engine.store.reserve({ operationId: worker.operationId, workerKey: `isolated:${worker.id}`, resourceKeys: [`worktree:${canonicalPath(worker.worktreePath)}`, `session:${stableStringify(['codex', nativeId])}`] });
          }
        }
        if (allProven) {
          for (const worker of state.workers) {
            if (!worker.engineRecorded) {
              worker.executionReceipt = { ...worker.observation.evidence, dispatchId: worker.dispatchId, taskId: worker.taskId, runId: state.runId, worktreePreserved: true, qualificationScope: 'ISOLATED_EXECUTION_ONLY' };
              worker.engineReceipt = this.engine.recordPilot({ operationId: worker.operationId, receipt: worker.executionReceipt });
              if (worker.engineReceipt.status !== 'PILOT_RECORDED') throw new BridgeError('PILOT_RECORD_HELD', 'The engine did not accept the qualified isolated execution receipt.');
              worker.engineRecorded = true;
              this._save(state, 'pilot_execution_recorded');
            }
          }
          state.status = 'QUALIFIED_ISOLATED'; state.qualification = 'PASS'; state.error = null;
        } else {
          const onlyRunning = state.workers.every((worker) => worker.observation.problems.every((code) => ['COMPLETION_UNPROVEN', 'QUIESCENCE_UNPROVEN', 'NATIVE_GOAL_UNPROVEN', 'NATIVE_EVIDENCE_MISSING', 'NATIVE_SESSION_ID_MISSING', 'NATIVE_CWD_UNPROVEN', 'EFFECTIVE_MODEL_UNPROVEN', 'EFFECTIVE_EFFORT_UNPROVEN', 'FAST_OFF_UNPROVEN'].includes(code)));
          state.status = onlyRunning && state.workers.some((worker) => worker.observation.evidence?.active === true) ? 'RUNNING' : 'HOLD';
          state.qualification = 'HOLD';
          state.error = { code: 'PILOT_EVIDENCE_INCOMPLETE', message: 'Execution does not qualify until native identity, goal, effective settings, completion, exclusivity, and worktree preservation are proven.', fleetProven, uniqueNativeSessions };
        }
        this._save(state, 'pilot_observation_recorded');
        return this._public(state);
      } catch (error) { return this._hold(state, error); }
    });
  }

  _stopProven(receipt, observation) {
    const helpersStopped = !receipt?.helperWarning && !receipt?.helperStopError && (receipt?.helpers ?? []).every((helper) => ['stopped', 'already_finished'].includes(helper.outcome));
    if (!helpersStopped) return false;
    if (receipt?.state === 'stopped' && !receipt.lastError) return true;
    const evidence = observation?.evidence;
    return evidence?.active === false && evidence?.quiescent === true && ['stopped', 'released', 'already_released'].includes(observation?.dispatch?.state ?? observation?.dispatch?.worker?.state);
  }

  _coordinatorCloseProven(coordinator, receipt) {
    const handle = coordinator?.handle ?? coordinator?.terminal?.handle;
    if (typeof handle !== 'string' || !handle) return false;
    if (receipt?.close) return receipt.close.handle === handle && receipt.close.ptyKilled === true;
    return receipt?.handle === handle && receipt.closed === true;
  }

  async rollback({ operationId }) {
    requireId(operationId, 'Operation ID');
    const pointer = await this._pointer();
    if (pointer?.operationId !== operationId || pointer.configFingerprint !== this.fingerprint) throw new BridgeError('PILOT_NOT_FOUND', 'The rollback does not match this configured pilot.');
    const state = this._state(operationId);
    if (!state) throw new BridgeError('PILOT_JOURNAL_UNREADABLE', 'No controller journal is available.');
    return this._exclusive(operationId, async () => {
      if (state.status === 'ROLLED_BACK') return this._public(state);
      try {
        await this._isolation();
        if (state.pending?.action === 'ROLLBACK_ADOPTION') {
          const intent = state.events.at(-1);
          const workerOperations = new Set(state.workers.map((worker) => worker.operationId));
          const stillOwned = this.engine.store.owners().some((owner) => workerOperations.has(owner.operationId) && owner.released !== 1);
          const settled = state.workers.every((worker) => !worker.dispatchId || (worker.stopConfirmed === true && worker.ownershipReleased === true));
          if (!state.adoption?.id || state.pending.workerId !== null || intent?.action !== 'ROLLBACK_ADOPTION' || intent.state !== 'INTENT' || intent.recordedAt !== state.pending.recordedAt || !settled || stillOwned || (state.coordinator && !this._coordinatorCloseProven(state.coordinator, state.coordinatorClosed))) {
            throw new BridgeError('PILOT_ADOPTION_RECONCILE_UNSAFE', 'Adoption rollback can be reconciled only after the recorded workers and coordinator have confirmed cleanup.');
          }
          if (typeof this.target.reconcileAdoptionRollback !== 'function') throw new BridgeError('PILOT_ADOPTION_RECONCILE_UNAVAILABLE', 'The adapter cannot prove the outcome of the prior adoption rollback without repeating a mutation.');
          const receipt = await this.target.reconcileAdoptionRollback(state.adoption);
          if (receipt?.id !== state.adoption.id || receipt?.status !== 'rolled_back' || receipt.rollback?.confirmed !== true || receipt.rollback?.reconciled !== true || receipt.rollback?.visibilityRestored !== true) throw new BridgeError('PILOT_ADOPTION_ROLLBACK_UNCONFIRMED', 'The original adoption metadata has not been proven restored; the pending intent is retained.');
          state.adoptionRollback = receipt;
          intent.state = 'RECONCILED_FROM_OBSERVATION';
          state.pending = null;
          this._save(state, 'pilot_adoption_rollback_reconciled');
        } else if (state.pending?.action === 'START_WORKER' && state.runId) {
          const fleet = await this.target.listWorkers(state.runId);
          const worker = state.workers.find((entry) => entry.id === state.pending.workerId);
          const matches = (fleet.workers ?? []).filter((row) => row.taskId === worker?.taskId);
          if (matches.length !== 1 || fleet.page?.hasMore) throw new BridgeError('PILOT_START_OUTCOME_UNKNOWN', 'The uncertain launch cannot be uniquely reconciled for stopping.');
          worker.dispatchId = matches[0].dispatchId;
          worker.start = { dispatchId: worker.dispatchId, recoveredForRollbackOnly: true };
          state.pending = null;
          this._save(state, 'pilot_dispatch_recovered_for_stop');
        } else if (state.pending && state.pending.action !== 'STOP_WORKER') {
          throw new BridgeError('PILOT_MUTATION_OUTCOME_UNKNOWN', 'A prior non-worker mutation is uncertain; preserve its state for inspection before rollback.');
        }
        state.status = 'ROLLING_BACK';
        this._save(state, 'pilot_rollback_started');
        for (const worker of state.workers) {
          if (!worker.dispatchId) {
            if (state.events.some((event) => event.action === 'START_WORKER' && event.workerId === worker.id)) throw new BridgeError('PILOT_START_OUTCOME_UNKNOWN', 'A launch intent has no identified dispatch; its ownership remains reserved.');
            if (worker.reservation?.status === 'PILOT_RESERVED') {
              this.engine.store.releaseOwnership(worker.operationId);
              worker.ownershipReleased = true;
              this._save(state, 'pilot_unstarted_worker_ownership_released');
            }
            continue;
          }
          if (state.pending?.action === 'STOP_WORKER' && state.pending.workerId === worker.id) {
            const observation = await this._observe(worker);
            if (!this._stopProven(worker.stop, observation)) throw new BridgeError('PILOT_STOP_UNKNOWN', 'The prior stop is unconfirmed and will not be repeated blindly.');
            state.pending = null;
            worker.stop = { ...worker.stop, recoveredFromObservation: true, state: 'stopped' };
            this._save(state, 'pilot_stop_reconciled');
          }
          if (!worker.stop) {
            worker.stop = await this._mutate(state, 'STOP_WORKER', worker.id, () => this.target.stopWorker(worker.dispatchId));
            this._save(state, 'pilot_worker_stop_received');
          }
          const observation = await this._observe(worker).catch(() => null);
          if (!this._stopProven(worker.stop, observation)) throw new BridgeError('PILOT_STOP_UNKNOWN', 'The worker or a helper may still be active; ownership remains reserved.');
          worker.stopConfirmed = true;
          if (!worker.release && state.pending?.action !== 'RELEASE_WORKER') {
            worker.release = await this._mutate(state, 'RELEASE_WORKER', worker.id, () => this.target.releaseWorker(worker.dispatchId));
            this._save(state, 'pilot_worker_release_received');
          }
          if (!['released', 'already_released'].includes(worker.release?.state)) throw new BridgeError('PILOT_RELEASE_UNCONFIRMED', 'The settled worker resource has not confirmed release.');
          this.engine.store.releaseOwnership(worker.operationId);
          worker.ownershipReleased = true;
          this._save(state, 'pilot_worker_ownership_released');
        }
        if (state.coordinator && !state.coordinatorClosed) {
          if (typeof this.target.closeOwnedTerminal !== 'function') throw new BridgeError('PILOT_COORDINATOR_CLOSE_UNAVAILABLE', 'The adapter cannot yet close its own coordinator terminal.');
          state.coordinatorClosed = await this._mutate(state, 'CLOSE_COORDINATOR', null, async () => {
            const receipt = await this.target.closeOwnedTerminal(state.coordinator.handle ?? state.coordinator.terminal?.handle);
            state.coordinatorClosed = receipt;
            this._save(state, 'pilot_coordinator_close_received');
            if (!this._coordinatorCloseProven(state.coordinator, receipt)) throw new BridgeError('PILOT_COORDINATOR_CLOSE_UNCONFIRMED', 'The close response does not prove that the exact owned coordinator PTY stopped; its intent is retained.');
            return receipt;
          });
          this._save(state, 'pilot_coordinator_closed');
        }
        if (state.coordinator && !this._coordinatorCloseProven(state.coordinator, state.coordinatorClosed)) throw new BridgeError('PILOT_COORDINATOR_CLOSE_UNCONFIRMED', 'The stored close receipt does not prove that the exact owned coordinator stopped.');
        if (state.adoption && !state.adoptionRollback) {
          state.adoptionRollback = await this._mutate(state, 'ROLLBACK_ADOPTION', null, () => this.target.rollbackAdoption(state.adoption));
          this._save(state, 'pilot_adoption_rolled_back');
        }
        const after = await Promise.all(state.workers.map((worker) => inspectWorktree(worker.worktreePath)));
        if (after.some((value, index) => !value.complete || value.head !== state.workers[index].baseline.head || value.dirtyFingerprint !== state.workers[index].baseline.dirtyFingerprint)) throw new BridgeError('PILOT_PRESERVATION_CHANGED', 'Pilot worktree files changed; they were preserved for inspection, not reset.');
        state.afterRollback = after;
        state.pending = null; state.status = 'ROLLED_BACK'; state.phase = 'ROLLED_BACK'; state.error = null;
        this._save(state, 'pilot_rollback_complete');
        return this._public(state);
      } catch (error) { return this._hold(state, error); }
    });
  }
}

export default PilotRunner;
