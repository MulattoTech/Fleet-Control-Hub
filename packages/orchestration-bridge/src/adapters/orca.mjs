import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_CONFIG_BYTES = 256 * 1024;
const VISIBILITIES = new Set(['show', 'hide', 'inherit']);
const TERMINAL_SHELLS = new Set(['pwsh.exe', 'powershell.exe', 'cmd.exe']);
const PROFILE_INDEX_LIMIT = 64 * 1024;
const REPO_DOCUMENT_LIMIT = 4 * 1024 * 1024;
const RAW_METADATA_VERSION = '1.4.294';

async function boundedFile(filename, limit) {
  const file = await open(filename, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error('unqualified metadata file');
    const buffer = Buffer.alloc(limit + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total > limit) throw new Error('metadata limit exceeded');
    return buffer.subarray(0, total).toString('utf8');
  } finally { await file.close(); }
}

function checkMetadataColumns(database, table, definitions) {
  const exists = database.prepare('SELECT type FROM sqlite_master WHERE name = ?').get(table);
  if (exists?.type !== 'table') throw new Error('unqualified metadata table');
  const columns = new Map(database.prepare(`PRAGMA table_info(${table})`).all().map((row) => [row.name, row]));
  for (const [name, [type, primaryKey]] of Object.entries(definitions)) {
    const column = columns.get(name);
    if (!column || column.type.toUpperCase() !== type || column.notnull !== 1 || (column.pk === 1) !== primaryKey) throw new Error('unqualified metadata column');
  }
}

export class OrcaAdapterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'OrcaAdapterError';
    this.code = code;
    this.details = details;
  }
}

function text(value, label, max = 32_768) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw new OrcaAdapterError('invalid_argument', `${label} must be nonempty text without control characters.`);
  }
  return value;
}

function absolutePath(value, label) {
  text(value, label);
  if (!path.isAbsolute(value) && !path.win32.isAbsolute(value)) {
    throw new OrcaAdapterError('invalid_argument', `${label} must be an absolute path.`);
  }
  return value;
}

function identifier(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(value)) {
    throw new OrcaAdapterError('invalid_argument', `${label} is not a valid identifier.`);
  }
  return value;
}

function pathKey(value) {
  if (typeof value !== 'string') return null;
  if (path.win32.isAbsolute(value) && (value.includes('\\') || /^[a-zA-Z]:/.test(value))) {
    return path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase();
  }
  return path.normalize(value).replace(/\/+$/, '') || '/';
}

function safeErrorCode(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value) ? value : undefined;
}

function rows(result, keys) {
  if (Array.isArray(result)) return result;
  for (const key of keys) if (Array.isArray(result?.[key])) return result[key];
  throw new OrcaAdapterError('orca_response_unrecognized', 'Orca returned an unrecognized list response.');
}

function projectRow(row) {
  return {
    id: row.id ?? row.repoId,
    name: row.name ?? row.displayName,
    root: row.path ?? row.rootPath ?? row.repoPath,
    provider: 'orca',
    externalWorktreeVisibility: row.externalWorktreeVisibility ?? null,
    hiddenAt: row.hiddenAt ?? null,
  };
}

function worktreeRow(row) {
  return {
    id: row.id ?? row.worktreeId,
    path: row.path ?? row.worktreePath,
    branch: row.branch ?? row.branchName ?? null,
    repoId: row.repoId ?? null,
    name: row.name ?? row.displayName ?? null,
    provider: 'orca',
  };
}

function redact(value, depth = 0) {
  if (depth > 12) return '[depth limit]';
  if (typeof value === 'string') {
    return value
      .replace(/\b(?:sk-[a-zA-Z0-9_-]{8,}|gh[opusr]_[a-zA-Z0-9]{16,})\b/g, '[redacted]')
      .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]');
  }
  if (Array.isArray(value)) return value.slice(0, 2000).map((entry) => redact(entry, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key,
      /^(?:auth(?:Token|entication)?|authorization|accessToken|refreshToken|apiKey|password|secret|credential|dispatchCapability)$/i.test(key)
        ? '[redacted]'
        : redact(entry, depth + 1),
    ]));
  }
  return value;
}

async function fileDigest(filename) {
  if (!filename) return null;
  try {
    const info = await stat(filename);
    if (!info.isFile()) return null;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(filename)) hash.update(chunk);
    return hash.digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new OrcaAdapterError('orca_binary_unreadable', 'Unable to inspect the pinned Orca executable.');
  }
}

/** Official CLI adapter, pinned to a binary and profile. No constructor starts a runtime. */
export class OrcaAdapter {
  constructor({ executable, cliEntry, profileDir, stateDir, expectedVersion = '1.4.294', run } = {}) {
    this.executable = absolutePath(executable, 'Orca executable');
    this.cliEntry = cliEntry ? absolutePath(cliEntry, 'Orca CLI entry') : undefined;
    this.profileDir = profileDir ? absolutePath(profileDir, 'Orca profile') : undefined;
    this.stateDir = absolutePath(stateDir, 'Adapter state directory');
    this.expectedVersion = text(expectedVersion, 'Expected Orca version', 80);
    this.run = run ?? execFileAsync;
    this._adoptionQueue = Promise.resolve();
    this._terminalQueue = Promise.resolve();
  }

  async _execute(args, { mutation = false, json = true, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (args.some((arg) => typeof arg !== 'string' || arg.includes('\0') || arg.length > 262_144)) {
      throw new OrcaAdapterError('invalid_argument', 'Invalid Orca argument.');
    }
    const invocation = [...(this.cliEntry ? [this.cliEntry] : []), ...args];
    if (json) invocation.push('--environment', 'local', '--json');
    const env = { ...process.env };
    // A request must not inherit an unrelated coding agent's identity or remote routing.
    for (const key of Object.keys(env)) if (key.startsWith('ORCA_')) delete env[key];
    if (this.profileDir) env.ORCA_USER_DATA_PATH = this.profileDir;
    let stdout;
    try {
      const response = await this.run(this.executable, invocation, {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        timeout: Math.min(Math.max(timeoutMs, 1), MAX_TIMEOUT_MS),
        maxBuffer: MAX_OUTPUT_BYTES,
        env,
      });
      stdout = typeof response === 'string' ? response : response?.stdout;
      if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES) throw new Error('invalid output');
      if (typeof response?.exitCode === 'number' && response.exitCode !== 0) throw new Error('nonzero exit');
    } catch (error) {
      throw new OrcaAdapterError(
        mutation ? 'orca_mutation_unknown' : 'orca_command_failed',
        mutation
          ? 'Orca did not return a confirmed mutation outcome. Inspect the runtime before retrying; no automatic retry was made.'
          : 'The pinned Orca CLI command failed. Check the selected runtime and CLI installation.',
        { command: args.slice(0, 2), outcome: mutation ? 'unknown' : 'failed', exitCode: typeof error.code === 'number' ? error.code : undefined },
      );
    }
    if (!json) return stdout.trim();
    let response;
    try { response = JSON.parse(stdout); } catch {
      throw new OrcaAdapterError(mutation ? 'orca_mutation_unknown' : 'orca_response_unrecognized', 'Orca did not return valid JSON.', { outcome: mutation ? 'unknown' : 'failed' });
    }
    if (response?.ok !== true || !Object.hasOwn(response, 'result')) {
      throw new OrcaAdapterError(
        safeErrorCode(response?.error?.code) ?? (mutation ? 'orca_mutation_unknown' : 'orca_response_unrecognized'),
        'Orca refused the command or returned an unrecognized response.',
        { outcome: mutation ? 'unknown' : 'failed' },
      );
    }
    return redact(response.result);
  }

  async inspectVersion({ hashFiles = true } = {}) {
    const output = await this._execute(['--version'], { json: false });
    const actualVersion = output.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)(?:\s|$)/)?.[1] ?? null;
    const evidence = {
      expectedVersion: this.expectedVersion,
      actualVersion,
      match: actualVersion === this.expectedVersion,
      executable: this.executable,
      cliEntry: this.cliEntry ?? null,
      checkedAt: new Date().toISOString(),
    };
    if (hashFiles) {
      evidence.executableSha256 = await fileDigest(this.executable);
      evidence.cliEntrySha256 = await fileDigest(this.cliEntry);
    }
    return evidence;
  }

  async _requireVersion() {
    const evidence = await this.inspectVersion({ hashFiles: false });
    if (!evidence.match) throw new OrcaAdapterError('orca_version_mismatch', 'The installed Orca version has not been qualified for mutations.', evidence);
    const status = await this._execute(['status']);
    if (status.runtime?.reachable !== true || status.app?.running !== true) {
      throw new OrcaAdapterError('orca_runtime_unavailable', 'The selected Orca profile has no reachable running runtime; no mutation was attempted.');
    }
    if (status.runtime.appVersion !== this.expectedVersion) {
      throw new OrcaAdapterError('orca_runtime_version_mismatch', 'The selected runtime version does not match the qualified CLI version.', { expectedVersion: this.expectedVersion, actualVersion: status.runtime.appVersion ?? null });
    }
    return { ...evidence, runtimeId: status.runtime.runtimeId, runtimeVersion: status.runtime.appVersion };
  }

  async status() {
    const version = await this.inspectVersion({ hashFiles: false });
    const result = await this._execute(['status']);
    return { ...result, provider: 'orca', available: result.runtime?.reachable === true && result.app?.running === true, version };
  }

  async discover() { return this.status(); }

  async capabilities() {
    let status;
    try { status = await this.status(); } catch (error) {
      return { provider: 'orca', available: false, errorCode: safeErrorCode(error.code), nativeSessionResume: false, durableSourceFence: false, externalControlMcp: false };
    }
    const matched = status.available && status.version.match && status.runtime?.appVersion === this.expectedVersion;
    return {
      provider: 'orca', available: status.available, version: status.version,
      existingWorktreeAdoption: matched,
      workerLifecycle: matched,
      modelDiscovery: matched,
      nativeSessionResume: false,
      durableSourceFence: false,
      externalControlMcp: false,
      requiresCoordinatorIdentity: true,
      requiresRunningDesktopOnWindows: true,
      orchestrationExperimental: true,
      runtimeCapabilities: status.runtime?.capabilities ?? [],
      limitation: 'Native provider-session adoption and source dispatch fencing require separate live qualification.',
    };
  }

  async listProjects() {
    const result = await this._execute(['repo', 'list']);
    return rows(result, ['repos', 'projects']).map(projectRow);
  }

  async listRepos() { return this.listProjects(); }

  async listWorktrees(root) {
    const args = ['worktree', 'list'];
    if (root) args.push('--repo', `path:${absolutePath(root, 'Repository path')}`);
    const result = await this._execute(args);
    return rows(result, ['worktrees']).map(worktreeRow);
  }

  async listAgents() {
    const result = await this._execute(['agent', 'list']);
    return rows(result, ['agents', 'sessions']).map((row) => ({
      id: row.id ?? row.orcaSessionId ?? row.sessionId,
      provider: 'orca', agent: row.agent ?? row.agentType,
      status: row.status ?? row.state ?? null,
      worktreeId: row.worktreeId ?? null,
      nativeSessionId: row.providerSessionId ?? null,
      terminals: row.terminals ?? [],
    }));
  }

  async listModels() {
    const result = await this._execute(['agent', 'models', '--agent', 'codex'], { timeoutMs: 60_000 });
    return rows(result, ['models']).map((model) => ({ ...model, agent: 'codex', catalogOrigin: result.origin ?? null, catalogTimestamp: result.timestamp ?? result.updatedAt ?? null }));
  }

  async listCodexModels() { return this.listModels(); }

  async inspectProjectHooks(root, worktrees = []) {
    const locations = [...new Set([root, ...worktrees].map((entry) => absolutePath(entry, 'Worktree path')))];
    const files = [];
    for (const location of locations) {
      for (const name of ['orca.yaml', 'orca.yml']) {
        const filename = path.join(location, name);
        let contents;
        try {
          const info = await stat(filename);
          if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw new OrcaAdapterError('orca_hook_review_required', 'An Orca project configuration cannot be inspected within the size bound.');
          contents = await readFile(filename, 'utf8');
        } catch (error) {
          if (error.code === 'ENOENT') continue;
          throw error;
        }
        // Conservative static review only. This adapter never interprets or executes YAML.
        const executableKeys = [...contents.matchAll(/^\s*(setup|archive|startup|automations?|onCreate|onStart|command|commands|run)\s*:/gm)].map((match) => match[1]);
        const hasScripts = /^\s*scripts\s*:/m.test(contents);
        files.push({ path: filename, sha256: createHash('sha256').update(contents).digest('hex'), executableKeys: [...new Set(executableKeys)], requiresReview: hasScripts || executableKeys.length > 0 });
      }
    }
    return { files, requiresReview: files.some((file) => file.requiresReview), warning: files.length ? 'Existing worktrees do not rerun setup during adoption; project hooks were inspected without execution.' : null };
  }

  async _writeJson(filename, value) {
    await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    const temporary = `${filename}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, filename);
  }

  /** v1.4.294's CLI projects an inherited override as show/hide. Read only the
   * authoritative repos document; never infer the stored override from that view. */
  async _readStoredRepoVisibility(root, { expectedProfileId, expectedRepoId, allowMissing = false } = {}) {
    let database;
    let transaction = false;
    try {
      if (this.expectedVersion !== RAW_METADATA_VERSION || !this.profileDir) throw new Error('metadata reader is not qualified');
      const indexPath = path.join(this.profileDir, 'orca-profile-index.json');
      const before = await boundedFile(indexPath, PROFILE_INDEX_LIMIT);
      const index = JSON.parse(before);
      const profileId = index.activeProfileId;
      if (index.schemaVersion !== 1 || typeof profileId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(profileId) || !Array.isArray(index.profiles) || index.profiles.length > 256) throw new Error('unqualified profile index');
      if (index.profiles.filter((entry) => entry?.id === profileId && entry.kind === 'local').length !== 1 || (expectedProfileId && expectedProfileId !== profileId)) throw new Error('profile identity changed');
      const databasePath = path.join(this.profileDir, 'profiles', profileId, 'profile-state.db');
      const profileReal = await realpath(this.profileDir);
      const databaseReal = await realpath(databasePath);
      if (pathKey(databaseReal) !== pathKey(path.join(profileReal, 'profiles', profileId, 'profile-state.db'))) throw new Error('metadata storage is redirected');
      const info = await stat(databasePath);
      if (!info.isFile() || info.size > 256 * 1024 * 1024 || await boundedFile(`${databasePath}.authority`, 32) !== 'sqlite\n') throw new Error('unqualified metadata authority');
      database = new DatabaseSync(databasePath, { readOnly: true });
      database.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 2000; BEGIN');
      transaction = true;
      if (database.prepare('PRAGMA user_version').get()?.user_version !== 3) throw new Error('unqualified profile schema');
      checkMetadataColumns(database, 'profile_state_meta', { key: ['TEXT', true], value: ['TEXT', false] });
      checkMetadataColumns(database, 'profile_state_documents', { domain: ['TEXT', true], payload: ['TEXT', false], domain_version: ['INTEGER', false], revision: ['INTEGER', false], updated_at: ['INTEGER', false], content_hash: ['TEXT', false] });
      const savedProfile = database.prepare('SELECT value FROM profile_state_meta WHERE key = ?').get('profile_id')?.value;
      const savedRevision = database.prepare('SELECT value FROM profile_state_meta WHERE key = ?').get('revision')?.value;
      const revision = Number(savedRevision);
      if (savedProfile !== profileId || !/^\d+$/.test(savedRevision ?? '') || !Number.isSafeInteger(revision) || revision < 1) throw new Error('unqualified profile revision');
      const parts = database.prepare('SELECT type FROM sqlite_master WHERE name = ?').get('profile_state_document_parts_meta');
      if (parts && (parts.type !== 'table' || database.prepare('SELECT 1 AS present FROM profile_state_document_parts_meta WHERE domain = ?').get('repos'))) throw new Error('unqualified split repository document');
      const metadata = database.prepare('SELECT domain_version, revision, updated_at, content_hash, length(CAST(payload AS BLOB)) AS bytes FROM profile_state_documents WHERE domain = ?').get('repos');
      if (!metadata || metadata.domain_version !== 1 || !Number.isSafeInteger(metadata.revision) || metadata.revision < 1 || metadata.revision > revision || !Number.isSafeInteger(metadata.updated_at) || metadata.updated_at < 0 || !Number.isSafeInteger(metadata.bytes) || metadata.bytes > REPO_DOCUMENT_LIMIT || !/^[a-f0-9]{64}$/.test(metadata.content_hash)) throw new Error('unqualified repository document');
      const payload = database.prepare('SELECT payload FROM profile_state_documents WHERE domain = ?').get('repos')?.payload;
      if (typeof payload !== 'string' || Buffer.byteLength(payload) !== metadata.bytes || createHash('sha256').update(payload).digest('hex') !== metadata.content_hash) throw new Error('repository document integrity failed');
      const repos = JSON.parse(payload);
      if (!Array.isArray(repos) || repos.length > 10_000 || repos.some((repo) => !repo || typeof repo !== 'object' || typeof repo.id !== 'string' || typeof repo.path !== 'string')) throw new Error('unqualified repository records');
      const matches = repos.filter((repo) => pathKey(repo.path) === pathKey(root));
      if (matches.length > 1 || (!allowMissing && matches.length !== 1)) throw new Error('repository identity is not unique');
      const repo = matches[0];
      if (repo && expectedRepoId && repo.id !== expectedRepoId) throw new Error('repository identity changed');
      const hasOverride = repo && Object.hasOwn(repo, 'externalWorktreeVisibility');
      const visibility = hasOverride ? repo.externalWorktreeVisibility : 'inherit';
      if ((hasOverride && visibility !== 'show' && visibility !== 'hide') || !VISIBILITIES.has(visibility)) throw new Error('unqualified repository override');
      const result = { source: 'orca-profile-state-sqlite', schemaVersion: 3, domainVersion: 1, profileId, revision, documentRevision: metadata.revision, repoId: repo?.id ?? null, found: Boolean(repo), explicitVisibility: visibility, observedAt: new Date().toISOString() };
      database.exec('ROLLBACK'); transaction = false;
      database.close(); database = undefined;
      if (await boundedFile(indexPath, PROFILE_INDEX_LIMIT) !== before) throw new Error('active profile changed during inspection');
      return result;
    } catch {
      throw new OrcaAdapterError('orca_metadata_unqualified', 'The pinned Orca repository metadata could not be proven. No metadata write or inferred override is permitted.');
    } finally {
      if (database) {
        if (transaction) { try { database.exec('ROLLBACK'); } catch {} }
        database.close();
      }
    }
  }

  async _savedAdoption(receiptOrId) {
    const receiptPath = this._receiptPath(typeof receiptOrId === 'string' ? receiptOrId : receiptOrId?.id);
    const receipt = JSON.parse(await boundedFile(receiptPath, 4 * 1024 * 1024));
    if (receipt.provider !== 'orca' || receipt.profileDir !== (this.profileDir ?? null) || receipt.expectedVersion !== this.expectedVersion || !VISIBILITIES.has(receipt.previousVisibility)) throw new OrcaAdapterError('orca_receipt_mismatch', 'The adoption receipt belongs to a different adapter profile or version.');
    absolutePath(receipt.root, 'Saved repository root');
    return { receiptPath, receipt };
  }

  _requireRawPreviousVisibility(receipt) {
    if (receipt.visibilityBefore?.source === 'orca-profile-state-sqlite' && receipt.visibilityBefore.explicitVisibility === receipt.previousVisibility) return;
    // Earlier receipts for a newly registered repo began with no override. Existing
    // repos may have had CLI-projected defaults, so their old receipts cannot prove it.
    if (receipt.existedBefore === false && receipt.previousVisibility === 'inherit') return;
    throw new OrcaAdapterError('orca_prior_visibility_unqualified', 'This older receipt did not prove the original stored override; preserve the current metadata.');
  }

  async _confirmAdoptionRollback(receiptPath, receipt, visibilityEvidence, reconciled) {
    receipt.status = 'rolled_back';
    receipt.rolledBackAt = new Date().toISOString();
    receipt.rollback = { visibilityRestored: true, confirmed: true, reconciled, registrationRetained: receipt.registeredRepo || !receipt.existedBefore, worktreesDeleted: false, providerSessionsChanged: false, visibilityEvidence };
    await this._writeJson(receiptPath, receipt);
    return receipt;
  }

  _receiptPath(id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new OrcaAdapterError('invalid_argument', 'Invalid adoption receipt ID.');
    return path.join(this.stateDir, 'adoptions', `${id}.json`);
  }

  adoptWorktrees(input) {
    const pending = this._adoptionQueue.then(() => this._adoptWorktrees(input));
    this._adoptionQueue = pending.catch(() => {});
    return pending;
  }

  async _adoptWorktrees({ projectId, id, root, worktrees = [], reviewedHookDigests = [] }) {
    absolutePath(root, 'Project root');
    text(projectId ?? id, 'Project ID', 256);
    if (!Array.isArray(worktrees) || worktrees.length > 256) throw new OrcaAdapterError('invalid_argument', 'At most 256 explicit worktrees can be adopted.');
    const targets = [...new Map(worktrees.map((row) => { const value = absolutePath(typeof row === 'string' ? row : row.path, 'Worktree path'); return [pathKey(value), value]; })).values()];
    const hookInspection = await this.inspectProjectHooks(root, targets);
    const unreviewed = hookInspection.files.filter((file) => file.requiresReview && !reviewedHookDigests.includes(file.sha256));
    if (unreviewed.length) throw new OrcaAdapterError('orca_hook_review_required', 'Review the exact project configuration digests before registration; no adoption changes were made.', { files: unreviewed });
    const version = await this._requireVersion();
    const projects = await this.listProjects();
    const existing = projects.filter((project) => pathKey(project.root) === pathKey(root));
    if (existing.length > 1) throw new OrcaAdapterError('orca_ambiguous_project', 'More than one Orca project matches the root.');
    const before = await this._readStoredRepoVisibility(root, { expectedRepoId: existing[0]?.id, allowMissing: existing.length === 0 });
    if (before.found !== (existing.length === 1)) throw new OrcaAdapterError('orca_metadata_unqualified', 'The live repository catalog and stored metadata disagree; preserve both for inspection.');
    let previousVisibility = before.explicitVisibility;
    const receipt = {
      id: randomUUID(), provider: 'orca', projectId: projectId ?? id, root,
      profileDir: this.profileDir ?? null, expectedVersion: this.expectedVersion,
      createdAt: new Date().toISOString(), version, previousVisibility,
      profileId: before.profileId, repoId: before.repoId, visibilityBefore: before.found ? before : null,
      existedBefore: existing.length === 1, registeredRepo: false,
      visibilityChanged: false, requestedWorktrees: targets, recognizedWorktrees: [],
      hookInspection, steps: [], complete: false, status: 'planned',
    };
    const receiptPath = this._receiptPath(receipt.id);
    await this._writeJson(receiptPath, receipt);
    try {
      if (!existing.length) {
        receipt.steps.push({ operation: 'repo.add', state: 'pending' });
        await this._writeJson(receiptPath, receipt);
        const added = await this._execute(['repo', 'add', '--path', root], { mutation: true });
        receipt.registeredRepo = true;
        const visibility = await this._readStoredRepoVisibility(root, { expectedProfileId: before.profileId, expectedRepoId: added.repo?.id });
        receipt.repoId = visibility.repoId;
        receipt.visibilityBefore = visibility;
        previousVisibility = visibility.explicitVisibility;
        receipt.previousVisibility = previousVisibility;
        receipt.steps.at(-1).state = 'confirmed';
        await this._writeJson(receiptPath, receipt);
      }
      if (previousVisibility !== 'show') {
        receipt.steps.push({ operation: 'repo.set.visibility', state: 'pending' });
        await this._writeJson(receiptPath, receipt);
        const result = await this._execute(['repo', 'set', '--repo', `path:${root}`, '--external-worktree-visibility', 'show'], { mutation: true });
        receipt.visibilityChanged = true;
        if (result.repo?.externalWorktreeVisibility !== 'show') throw new OrcaAdapterError('orca_mutation_unknown', 'Orca did not confirm the requested worktree visibility.');
        receipt.steps.at(-1).state = 'confirmed';
        await this._writeJson(receiptPath, receipt);
      }
      // Exact selectors prove every requested path, independently of list pagination.
      for (const target of targets) {
        const result = await this._execute(['worktree', 'show', '--worktree', `path:${target}`]);
        const row = worktreeRow(result.worktree ?? {});
        if (pathKey(row.path) !== pathKey(target)) throw new OrcaAdapterError('orca_worktree_unrecognized', 'Orca did not recognize an exact requested worktree path.', { path: target });
        receipt.recognizedWorktrees.push(row);
      }
      receipt.complete = true;
      receipt.status = 'adopted';
      await this._writeJson(receiptPath, receipt);
      return receipt;
    } catch (error) {
      receipt.status = error.code === 'orca_mutation_unknown' ? 'outcome_unknown' : 'incomplete';
      receipt.errorCode = safeErrorCode(error.code) ?? 'adoption_failed';
      await this._writeJson(receiptPath, receipt);
      if (error instanceof OrcaAdapterError) error.details = { ...error.details, receiptId: receipt.id };
      throw error;
    }
  }

  rollbackAdoption(receiptOrId) {
    const pending = this._adoptionQueue.then(() => this._rollbackAdoption(receiptOrId));
    this._adoptionQueue = pending.catch(() => {});
    return pending;
  }

  async _rollbackAdoption(receiptOrId) {
    // Only the adapter's saved receipt is authoritative; caller fields cannot redirect rollback.
    const { receiptPath, receipt } = await this._savedAdoption(receiptOrId);
    if (receipt.status === 'rolled_back') return receipt;
    await this._requireVersion();
    this._requireRawPreviousVisibility(receipt);
    if (receipt.rollbackIntent) throw new OrcaAdapterError('orca_rollback_unconfirmed', 'A prior rollback write has an unresolved intent. Reconcile it by observation; no additional write was issued.');
    let observed = await this._readStoredRepoVisibility(receipt.root, { expectedProfileId: receipt.profileId, expectedRepoId: receipt.repoId });
    if (receipt.steps.some((step) => step.operation === 'repo.set.visibility')) {
      const current = observed.explicitVisibility;
      if (current !== 'show' && current !== receipt.previousVisibility) {
        throw new OrcaAdapterError('orca_rollback_conflict', 'Worktree visibility changed after adoption; preserving the newer setting.');
      }
      if (current !== receipt.previousVisibility) {
        receipt.rollbackIntent = { operation: 'repo.set.visibility', requestedVisibility: receipt.previousVisibility, createdAt: new Date().toISOString() };
        await this._writeJson(receiptPath, receipt);
        await this._execute(['repo', 'set', '--repo', `path:${receipt.root}`, '--external-worktree-visibility', receipt.previousVisibility], { mutation: true });
        observed = await this._readStoredRepoVisibility(receipt.root, { expectedProfileId: receipt.profileId, expectedRepoId: receipt.repoId });
      }
    }
    if (observed.explicitVisibility !== receipt.previousVisibility) throw new OrcaAdapterError('orca_rollback_unconfirmed', 'The stored repository override does not match the recorded prior value.');
    return this._confirmAdoptionRollback(receiptPath, receipt, observed, false);
  }

  /** Reconcile an already-issued metadata rollback by observation only. This never
   * invokes repo set, creates a process beyond the read CLI checks, or clears intent. */
  reconcileAdoptionRollback(receiptOrId) {
    const pending = this._adoptionQueue.then(async () => {
      const { receiptPath, receipt } = await this._savedAdoption(receiptOrId);
      await this._requireVersion();
      this._requireRawPreviousVisibility(receipt);
      const visible = await this._execute(['repo', 'show', '--repo', `path:${receipt.root}`]);
      if (pathKey(visible.repo?.path) !== pathKey(receipt.root)) throw new OrcaAdapterError('orca_rollback_unconfirmed', 'The live repository identity does not match the saved rollback receipt.');
      const observed = await this._readStoredRepoVisibility(receipt.root, { expectedProfileId: receipt.profileId, expectedRepoId: receipt.repoId ?? visible.repo?.id });
      if (observed.explicitVisibility !== receipt.previousVisibility) throw new OrcaAdapterError('orca_rollback_unconfirmed', 'The prior metadata rollback is not proven; no additional metadata write was issued.');
      return this._confirmAdoptionRollback(receiptPath, receipt, observed, true);
    });
    this._adoptionQueue = pending.catch(() => {});
    return pending;
  }

  async createTerminal(worktreePath, { title = 'M-TechLabs bridge coordinator', shell = 'pwsh.exe' } = {}) {
    absolutePath(worktreePath, 'Worktree path');
    text(title, 'Terminal title', 200);
    if (!TERMINAL_SHELLS.has(shell)) throw new OrcaAdapterError('invalid_argument', 'Use an explicit supported Windows shell.');
    await this._requireVersion();
    const result = await this._execute(['terminal', 'create', '--worktree', `path:${worktreePath}`, '--title', title, '--shell', shell, '--keep-open'], { mutation: true });
    const handle = result.terminal?.handle ?? result.handle;
    identifier(handle, 'Created terminal handle');
    const pending = this._terminalQueue.then(async () => {
      const filename = path.join(this.stateDir, 'owned-terminals.json');
      let owned = [];
      try { owned = JSON.parse(await readFile(filename, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      owned.push({ handle, worktreePath, profileDir: this.profileDir ?? null, createdAt: new Date().toISOString() });
      await this._writeJson(filename, owned);
    });
    this._terminalQueue = pending.catch(() => {});
    await pending;
    return { ...result, handle };
  }

  async _requireOwnedCoordinator(handle) {
    identifier(handle, 'Coordinator handle');
    let owned = [];
    try { owned = JSON.parse(await readFile(path.join(this.stateDir, 'owned-terminals.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!owned.some((row) => row.handle === handle && row.profileDir === (this.profileDir ?? null))) {
      throw new OrcaAdapterError('orca_unowned_coordinator', 'Use a coordinator terminal created by this bridge adapter.');
    }
  }

  async closeOwnedTerminal(handle) {
    await this._requireOwnedCoordinator(handle);
    await this._requireVersion();
    return this._execute(['terminal', 'close', '--terminal', handle], { mutation: true });
  }

  async createRun({ objective, from }) {
    text(objective, 'Run objective');
    await this._requireOwnedCoordinator(from);
    await this._requireVersion();
    return this._execute(['orchestration', 'run-create', '--objective', objective, '--from', from, '--full'], { mutation: true });
  }

  async createTask({ runId, from, title, specFile }) {
    identifier(runId, 'Run ID'); text(title, 'Task title', 1000); absolutePath(specFile, 'Task specification');
    await this._requireOwnedCoordinator(from);
    await this._requireVersion();
    return this._execute(['orchestration', 'task-create', '--run', runId, '--from', from, '--task-title', title, '--spec-file', specFile, '--full'], { mutation: true });
  }

  async startWorker({ runId, taskId, from, worktreePath, model, effort = 'medium' }) {
    identifier(runId, 'Run ID'); identifier(taskId, 'Task ID'); absolutePath(worktreePath, 'Worktree path'); text(model, 'Model ID', 256);
    if (effort !== 'medium') throw new OrcaAdapterError('orca_pilot_policy', 'The pilot is restricted to Medium reasoning.');
    await this._requireOwnedCoordinator(from);
    await this._requireVersion();
    const models = await this.listModels();
    if (!models.some((entry) => entry.id === model)) throw new OrcaAdapterError('orca_model_unavailable', 'The selected model is not in the live Codex catalog.');
    // Model choice is supplied by the bridge's Luna allowlist; never infer aliases here.
    return this._execute(['orchestration', 'worker-start', '--run', runId, '--task', taskId, '--from', from, '--worktree', `path:${worktreePath}`, '--agent', 'codex', '--model', model, '--effort', effort, '--keep-open', '--full'], { mutation: true, timeoutMs: 90_000 });
  }

  async listWorkers(runId) {
    const args = ['orchestration', 'worker-list', '--full'];
    if (runId) args.push('--run', identifier(runId, 'Run ID'));
    return this._execute(args);
  }

  async getWorker(dispatchId) {
    return this._execute(['orchestration', 'worker-show', '--dispatch', identifier(dispatchId, 'Dispatch ID'), '--full']);
  }

  async readWorker(dispatchId, { cursor, limit = 100 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new OrcaAdapterError('invalid_argument', 'Output limit must be between 1 and 500.');
    const args = ['orchestration', 'worker-read', '--dispatch', identifier(dispatchId, 'Dispatch ID'), '--source', 'auto', '--limit', String(limit)];
    if (cursor !== undefined) args.push('--cursor', text(cursor, 'Output cursor', 1000));
    return this._execute(args);
  }

  async stopWorker(dispatchId) {
    await this._requireVersion();
    return this._execute(['orchestration', 'worker-stop', '--dispatch', identifier(dispatchId, 'Dispatch ID'), '--full'], { mutation: true });
  }

  async releaseWorker(dispatchId) {
    await this._requireVersion();
    return this._execute(['orchestration', 'worker-release', '--dispatch', identifier(dispatchId, 'Dispatch ID'), '--full'], { mutation: true });
  }
}

export default OrcaAdapter;
