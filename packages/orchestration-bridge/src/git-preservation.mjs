import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

const execute = promisify(execFile);
const MiB = 1024 * 1024;
const DEFAULTS = Object.freeze({ maxFileBytes: 64 * MiB, maxTotalBytes: 512 * MiB, maxDiffBytes: 128 * MiB, maxPaths: 100_000, timeoutMs: 60_000 });
const digest = value => createHash('sha256').update(value).digest('hex');

function failure(code, detail, relativePath) {
  return { code, detail, ...(relativePath === undefined ? {} : { path: relativePath }) };
}

function limits(options) {
  const result = { ...DEFAULTS, ...options };
  for (const key of Object.keys(DEFAULTS)) {
    if (!Number.isSafeInteger(result[key]) || result[key] < 1) throw Object.assign(new Error(`Invalid preservation limit: ${key}`), { code: 'INVALID_LIMIT' });
  }
  return result;
}

async function git(root, args, options) {
  try {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
    // A bridge started inside another Git process must still inspect the chosen root.
    for (const key of Object.keys(env)) {
      if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|CONFIG|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(key)) delete env[key];
    }
    const { stdout } = await execute('git', ['-C', root, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
      encoding: 'buffer', shell: false, windowsHide: true,
      env,
      maxBuffer: options.maxDiffBytes, timeout: options.timeoutMs,
    });
    return stdout;
  } catch (cause) {
    // Native stderr may contain secrets in repository configuration; never forward it.
    const code = cause.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'GIT_OUTPUT_LIMIT' : cause.killed ? 'GIT_TIMEOUT' : 'GIT_INSPECTION_FAILED';
    throw Object.assign(new Error(`Git preservation command failed (${code}).`), { code });
  }
}

function within(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function identity(input, options) {
  try {
    if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error();
    const canonical = await fs.realpath(input);
    const top = (await git(canonical, ['rev-parse', '--show-toplevel'], options)).toString('utf8').trim();
    const canonicalPath = await fs.realpath(top);
    if (canonical !== canonicalPath && path.relative(canonical, canonicalPath) !== '') throw new Error();
    const head = (await git(canonicalPath, ['rev-parse', '--verify', 'HEAD'], options)).toString('utf8').trim();
    const branch = (await git(canonicalPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], options).catch(() => Buffer.alloc(0))).toString('utf8').trim() || null;
    const common = (await git(canonicalPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], options)).toString('utf8').trim();
    return { path: path.resolve(input), canonicalPath, head, branch, gitCommonDir: await fs.realpath(common) };
  } catch {
    throw Object.assign(new Error('The selected worktree is unavailable or has no committed HEAD.'), { code: 'WORKTREE_UNAVAILABLE' });
  }
}

function parsePaths(bytes, errors, maxPaths) {
  const result = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] !== 0) continue;
    const raw = bytes.subarray(start, index);
    start = index + 1;
    if (!raw.length) continue;
    if (result.length >= maxPaths) {
      errors.push(failure('PATH_COUNT_LIMIT', 'Untracked path count exceeds the configured limit.'));
      break;
    }
    const name = raw.toString('utf8');
    if (!Buffer.from(name).equals(raw)) {
      errors.push(failure('UNSUPPORTED_FILENAME_ENCODING', 'An untracked name cannot be represented losslessly as UTF-8.', `base64:${raw.toString('base64')}`));
      continue;
    }
    if (name.split('/').some(part => part === '..' || part === '.git') || path.isAbsolute(name)) {
      errors.push(failure('UNSAFE_UNTRACKED_PATH', 'A reported untracked path is outside the export scope.', name));
      continue;
    }
    result.push(name);
  }
  return result.sort();
}

async function checkParents(root, filename) {
  const parent = path.dirname(filename);
  if (!within(root, parent)) throw Object.assign(new Error(), { code: 'UNSAFE_UNTRACKED_PATH' });
  let current = root;
  for (const part of path.relative(root, parent).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Object.assign(new Error(), { code: 'UNSAFE_UNTRACKED_PARENT' });
  }
}

async function untrackedEntry(root, relativePath, budget, options, blobsDir) {
  const filename = path.resolve(root, relativePath);
  await checkParents(root, filename);
  const stat = await fs.lstat(filename);
  const mode = stat.mode & 0o777;
  const observed = { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
  if (stat.isSymbolicLink()) {
    const targetBytes = await fs.readlink(filename, { encoding: 'buffer' });
    if (budget.bytes + targetBytes.length > options.maxTotalBytes) throw Object.assign(new Error(), { code: 'TOTAL_SIZE_LIMIT' });
    budget.bytes += targetBytes.length;
    return { path: relativePath, kind: 'symlink', mode, size: targetBytes.length, targetBase64: targetBytes.toString('base64'), sha256: digest(targetBytes), observed };
  }
  if (!stat.isFile()) throw Object.assign(new Error(), { code: 'UNSUPPORTED_UNTRACKED_TYPE' });
  if (stat.size > options.maxFileBytes) throw Object.assign(new Error(), { code: 'FILE_SIZE_LIMIT' });
  if (budget.bytes + stat.size > options.maxTotalBytes) throw Object.assign(new Error(), { code: 'TOTAL_SIZE_LIMIT' });
  const source = await fs.open(filename, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  let output, temp;
  try {
    const opened = await source.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw Object.assign(new Error(), { code: 'FILE_CHANGED_DURING_CAPTURE' });
    if (blobsDir) {
      temp = path.join(blobsDir, `${randomUUID()}.tmp`);
      output = await fs.open(temp, 'wx', 0o600);
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(MiB);
    let size = 0;
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > options.maxFileBytes) throw Object.assign(new Error(), { code: 'FILE_SIZE_LIMIT' });
      if (budget.bytes + size > options.maxTotalBytes) throw Object.assign(new Error(), { code: 'TOTAL_SIZE_LIMIT' });
      hash.update(buffer.subarray(0, bytesRead));
      if (output) await output.writeFile(buffer.subarray(0, bytesRead));
    }
    const after = await source.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || size !== stat.size) throw Object.assign(new Error(), { code: 'FILE_CHANGED_DURING_CAPTURE' });
    await checkParents(root, filename);
    const current = await fs.lstat(filename);
    if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) throw Object.assign(new Error(), { code: 'FILE_CHANGED_DURING_CAPTURE' });
    budget.bytes += size;
    const sha256 = hash.digest('hex');
    const entry = { path: relativePath, kind: 'file', mode, size, sha256, observed };
    if (output) {
      await output.sync();
      await output.close(); output = null;
      const blob = `${sha256}.blob`;
      const target = path.join(blobsDir, blob);
      try { await fs.link(temp, target); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      await fs.unlink(temp); temp = null;
      entry.blob = `blobs/${blob}`;
    }
    return entry;
  } finally {
    await output?.close().catch(() => {});
    await source.close();
    if (temp) await fs.unlink(temp).catch(() => {});
  }
}

async function scan(input, options, destination) {
  const meta = await identity(input, options);
  const errors = [];
  const captured = {};
  for (const [name, args] of [
    ['status', ['status', '--porcelain=v2', '-z', '--untracked-files=all']],
    ['staged', ['diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-textconv']],
    ['unstaged', ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv']],
    ['untracked', ['ls-files', '--others', '--exclude-standard', '-z']],
    ['unmerged', ['ls-files', '--unmerged', '-z']],
  ]) {
    try { captured[name] = await git(meta.canonicalPath, args, options); }
    catch (error) { errors.push(failure(error.code, `Unable to capture ${name} Git evidence.`)); captured[name] = Buffer.alloc(0); }
  }
  if (captured.unmerged.length) errors.push(failure('UNMERGED_INDEX', 'Conflicted index stages require separate recovery; patch export is incomplete.'));
  if (captured.status.toString('utf8').split('\0').some(record => /^[12] .{2} S/.test(record))) {
    errors.push(failure('SUBMODULE_REQUIRES_SEPARATE_CAPTURE', 'A changed submodule requires its own worktree export.'));
  }
  const paths = parsePaths(captured.untracked, errors, options.maxPaths);
  const budget = { bytes: captured.staged.length + captured.unstaged.length };
  const artifacts = [];
  if (budget.bytes > options.maxTotalBytes) errors.push(failure('TOTAL_SIZE_LIMIT', 'Tracked patches exceed the total export limit.'));
  if (destination && budget.bytes <= options.maxTotalBytes) {
    for (const name of ['staged', 'unstaged']) {
      const file = `${name}.patch`;
      await fs.writeFile(path.join(destination, file), captured[name], { flag: 'wx', mode: 0o600 });
      artifacts.push({ kind: 'patch', name: file, size: captured[name].length, sha256: digest(captured[name]) });
    }
  }
  const untracked = [];
  for (const relativePath of paths) {
    try { untracked.push(await untrackedEntry(meta.canonicalPath, relativePath, budget, options, destination && path.join(destination, 'blobs'))); }
    catch (error) { errors.push(failure(error.code || 'UNTRACKED_READ_FAILED', 'Untracked content could not be captured completely.', relativePath)); }
  }
  // Blob paths are export-specific; identity fingerprints contain only source evidence.
  const identityEntries = untracked.map(({ blob, observed, ...entry }) => entry);
  const dirtyFingerprint = digest(JSON.stringify({
    head: meta.head, branch: meta.branch,
    status: digest(captured.status), staged: digest(captured.staged), unstaged: digest(captured.unstaged),
    untracked: identityEntries, errors,
  }));
  return {
    ...meta, dirtyFingerprint, dirty: captured.status.length > 0, untrackedCount: paths.length,
    observationFingerprint: digest(JSON.stringify(untracked.map(entry => ({ path: entry.path, ...entry.observed })))),
    complete: errors.length === 0, errors,
    untracked, artifacts, capturedBytes: budget.bytes,
    evidence: { statusSha256: digest(captured.status), stagedSha256: digest(captured.staged), unstagedSha256: digest(captured.unstaged) },
  };
}

export async function inspectWorktree(input, options = {}) {
  const { untracked, artifacts, ...result } = await scan(input, limits(options));
  return result;
}

async function resolveFuturePath(input) {
  let parent = path.resolve(input);
  const missing = [];
  for (;;) {
    try { return path.join(await fs.realpath(parent), ...missing.reverse()); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const next = path.dirname(parent);
      if (next === parent) throw error;
      missing.push(path.basename(parent)); parent = next;
    }
  }
}

export async function captureWorktree(input, destDir, options = {}) {
  const configured = limits(options);
  const before = await inspectWorktree(input, configured);
  if (typeof destDir !== 'string' || !path.isAbsolute(destDir)) throw Object.assign(new Error('An absolute private export directory is required.'), { code: 'INVALID_EXPORT_PATH' });
  const directory = await resolveFuturePath(destDir);
  if (within(before.canonicalPath, directory) || within(before.gitCommonDir, directory)) {
    throw Object.assign(new Error('Export directory must be outside the worktree and Git metadata.'), { code: 'EXPORT_INSIDE_SOURCE' });
  }
  await fs.mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
  try { await fs.mkdir(directory, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw Object.assign(new Error('Export directory already exists; it was not overwritten.'), { code: 'EXPORT_EXISTS' });
    throw error;
  }
  await fs.mkdir(path.join(directory, 'blobs'), { mode: 0o700 });
  let capture, after;
  try { capture = await scan(input, configured, directory); }
  catch (error) {
    capture = { ...before, complete: false, dirtyFingerprint: null, untracked: [], artifacts: [], errors: [failure(error.code || 'CAPTURE_INTERRUPTED', 'Capture stopped before all source evidence was recorded.')] };
  }
  try { after = await inspectWorktree(input, configured); }
  catch (error) {
    after = { ...before, complete: false, dirtyFingerprint: null };
    capture.errors.push(failure(error.code || 'SOURCE_UNAVAILABLE_AFTER_CAPTURE', 'The source could not be inspected after capture.'));
  }
  const fingerprintsMatch = before.dirtyFingerprint === capture.dirtyFingerprint && capture.dirtyFingerprint === after.dirtyFingerprint
    && before.observationFingerprint === capture.observationFingerprint && capture.observationFingerprint === after.observationFingerprint
    && before.canonicalPath === after.canonicalPath && before.gitCommonDir === after.gitCommonDir;
  const stable = before.complete && capture.complete && after.complete && fingerprintsMatch;
  const errors = [...capture.errors];
  if (!fingerprintsMatch) errors.push(failure('SOURCE_CHANGED_DURING_CAPTURE', 'Source work changed during capture; retain this evidence and recapture before migration.'));
  else if (!stable) errors.push(failure('SOURCE_STABILITY_UNPROVEN', 'Incomplete evidence prevents proving source stability.'));
  const complete = before.complete && capture.complete && after.complete && stable;
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = {
    schemaVersion: 1, createdAt: new Date().toISOString(),
    source: { ...before }, capturedFingerprint: capture.dirtyFingerprint, afterFingerprint: after.dirtyFingerprint,
    stable, complete, errors, limits: configured, artifacts: capture.artifacts, untracked: capture.untracked,
    policy: { ignoredFiles: 'left-in-place-not-exported', emptyUntrackedDirectories: 'not-reported-by-git', credentials: 'not-read-from-ignored-or-git-directories', sourceMutations: false },
  };
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return { ...before, complete, errors, backup: { directory, manifestPath, complete, stable, artifacts: capture.artifacts } };
}
