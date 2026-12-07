import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectWorktree, captureWorktree } from '../src/git-preservation.mjs';

const execute = promisify(execFile);
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
async function git(root, ...args) {
  const { stdout } = await execute('git', ['-C', root, ...args], {
    shell: false, windowsHide: true, encoding: 'buffer',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'bridge-git-test-'));
  const root = path.join(dir, 'source');
  await fs.mkdir(root);
  await git(root, 'init', '--initial-branch=main');
  await git(root, 'config', 'user.name', 'Bridge Test');
  await git(root, 'config', 'user.email', 'bridge-test@example.invalid');
  await git(root, 'config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(root, 'tracked.txt'), 'base\n');
  await fs.writeFile(path.join(root, 'binary.dat'), Buffer.from([0, 1, 2, 3, 255]));
  await fs.writeFile(path.join(root, 'deleted.txt'), 'delete later\n');
  await fs.writeFile(path.join(root, '.gitignore'), 'ignored/\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'Fixture base');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, root, dest: path.join(dir, 'private-export') };
}

test('clean worktree inspection reads identity without changing its index', async t => {
  const f = await fixture(t);
  const indexBefore = hash(await fs.readFile(path.join(f.root, '.git', 'index')));
  const result = await inspectWorktree(f.root);
  assert.equal(result.complete, true);
  assert.equal(result.branch, 'main');
  assert.equal(result.dirty, false);
  assert.equal(result.untrackedCount, 0);
  assert.match(result.head, /^[a-f0-9]{40}$/);
  assert.match(result.dirtyFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(hash(await fs.readFile(path.join(f.root, '.git', 'index'))), indexBefore);
});

test('capture preserves binary, staged, unstaged, deleted, and NUL-safe untracked files; patches restore only a clone', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'tracked.txt'), 'staged\n');
  await git(f.root, 'add', 'tracked.txt');
  await fs.writeFile(path.join(f.root, 'tracked.txt'), 'staged\nunstaged\n');
  await fs.writeFile(path.join(f.root, 'binary.dat'), Buffer.from([0, 88, 2, 255, 77, 0]));
  await fs.unlink(path.join(f.root, 'deleted.txt'));
  const unusual = process.platform === 'win32' ? 'new-unicode-δ.txt' : 'new\nfile\tδ.txt';
  await fs.writeFile(path.join(f.root, unusual), Buffer.from([88, 0, 0, 89]));
  await fs.writeFile(path.join(f.root, '.env'), 'LOCAL_PRIVATE_TEST=not-a-real-credential\n');
  await fs.mkdir(path.join(f.root, 'ignored'));
  await fs.writeFile(path.join(f.root, 'ignored', 'auth.json'), 'ignored credential never exported');
  const sourceIndex = hash(await fs.readFile(path.join(f.root, '.git', 'index')));
  const sourceBefore = await inspectWorktree(f.root);
  const capture = await captureWorktree(f.root, f.dest);
  assert.equal(capture.backup.complete, true);
  assert.equal(capture.backup.stable, true);
  assert.equal(capture.untrackedCount, 2);
  assert.equal(sourceIndex, hash(await fs.readFile(path.join(f.root, '.git', 'index'))));
  assert.equal(sourceBefore.dirtyFingerprint, (await inspectWorktree(f.root)).dirtyFingerprint);
  const manifest = JSON.parse(await fs.readFile(capture.backup.manifestPath, 'utf8'));
  assert.equal(manifest.policy.ignoredFiles, 'left-in-place-not-exported');
  assert.ok(!JSON.stringify(manifest).includes('ignored/auth.json'));
  assert.ok(manifest.untracked.some(entry => entry.path === unusual));
  for (const entry of manifest.untracked) {
    const bytes = await fs.readFile(path.join(f.dest, entry.blob));
    assert.equal(hash(bytes), entry.sha256);
    assert.equal(entry.blob, `blobs/${entry.sha256}.blob`);
  }
  const clone = path.join(f.dir, 'restoration-clone');
  // Apply the fixture's byte-preserving policy before clone checks files out.
  // Setting it only afterward leaves CRLF worktree bytes beside an LF index on Windows.
  await git(f.dir, '-c', 'core.autocrlf=false', 'clone', '--no-hardlinks', f.root, clone);
  await git(clone, 'config', 'core.autocrlf', 'false');
  await git(clone, 'apply', '--index', '--binary', path.join(f.dest, 'staged.patch'));
  await git(clone, 'apply', '--binary', path.join(f.dest, 'unstaged.patch'));
  for (const entry of manifest.untracked) {
    const target = path.join(clone, entry.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(f.dest, entry.blob), target);
    await fs.chmod(target, entry.mode);
  }
  assert.equal((await inspectWorktree(clone)).dirtyFingerprint, sourceBefore.dirtyFingerprint);
  assert.equal((await inspectWorktree(f.root)).dirtyFingerprint, sourceBefore.dirtyFingerprint);
  assert.deepEqual(await fs.readFile(path.join(f.root, 'binary.dat')), Buffer.from([0, 88, 2, 255, 77, 0]));
});

test('an untracked symlink exports its link text and never follows the external target', async t => {
  const f = await fixture(t);
  const external = path.join(f.dir, 'outside-auth.json');
  await fs.writeFile(external, 'outside-secret-must-never-be-copied');
  try { await fs.symlink(external, path.join(f.root, 'outside-link'), 'file'); }
  catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('Windows symlink privilege unavailable.');
    throw error;
  }
  const capture = await captureWorktree(f.root, f.dest);
  assert.equal(capture.backup.complete, true);
  const manifest = JSON.parse(await fs.readFile(capture.backup.manifestPath, 'utf8'));
  const entry = manifest.untracked.find(item => item.path === 'outside-link');
  assert.equal(entry.kind, 'symlink');
  assert.equal(Buffer.from(entry.targetBase64, 'base64').toString(), external);
  assert.equal(entry.blob, undefined);
  assert.deepEqual(await fs.readdir(path.join(f.dest, 'blobs')), []);
  assert.equal(await fs.readlink(path.join(f.root, 'outside-link')), external);
});

test('per-file and total limits are explicit incomplete evidence', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'too-large.bin'), Buffer.alloc(32, 7));
  const limited = await captureWorktree(f.root, f.dest, { maxFileBytes: 16 });
  assert.equal(limited.complete, false);
  assert.equal(limited.backup.stable, false);
  assert.ok(limited.errors.some(error => error.code === 'FILE_SIZE_LIMIT'));
  assert.equal((await fs.stat(path.join(f.root, 'too-large.bin'))).size, 32);
  const total = await inspectWorktree(f.root, { maxTotalBytes: 16 });
  assert.equal(total.complete, false);
  assert.ok(total.errors.some(error => error.code === 'TOTAL_SIZE_LIMIT'));
});

test('capture refuses existing output and paths inside the worktree or Git common directory', async t => {
  const f = await fixture(t);
  await assert.rejects(captureWorktree(f.root, path.join(f.root, 'backup')), { code: 'EXPORT_INSIDE_SOURCE' });
  await assert.rejects(captureWorktree(f.root, path.join(f.root, '.git', 'backup')), { code: 'EXPORT_INSIDE_SOURCE' });
  await fs.mkdir(f.dest);
  await fs.writeFile(path.join(f.dest, 'existing-evidence'), 'keep');
  await assert.rejects(captureWorktree(f.root, f.dest), { code: 'EXPORT_EXISTS' });
  assert.equal(await fs.readFile(path.join(f.dest, 'existing-evidence'), 'utf8'), 'keep');
  await assert.rejects(inspectWorktree(path.join(f.dir, 'missing')), { code: 'WORKTREE_UNAVAILABLE' });
});

test('detached HEAD and linked Git worktrees have distinct correct identities', async t => {
  const f = await fixture(t);
  const linked = path.join(f.dir, 'linked');
  await git(f.root, 'worktree', 'add', '--detach', linked, 'HEAD');
  const main = await inspectWorktree(f.root);
  const second = await inspectWorktree(linked);
  assert.equal(second.branch, null);
  assert.equal(main.gitCommonDir, second.gitCommonDir);
  assert.equal(main.head, second.head);
  assert.notEqual(main.canonicalPath, second.canonicalPath);
});

test('conflicted index is explicitly incomplete and its conflict stages remain untouched', async t => {
  const f = await fixture(t);
  await git(f.root, 'checkout', '-b', 'conflict-branch');
  await fs.writeFile(path.join(f.root, 'tracked.txt'), 'branch value\n');
  await git(f.root, 'commit', '-am', 'Branch edit');
  await git(f.root, 'checkout', 'main');
  await fs.writeFile(path.join(f.root, 'tracked.txt'), 'main value\n');
  await git(f.root, 'commit', '-am', 'Main edit');
  await git(f.root, 'merge', 'conflict-branch').catch(() => {});
  const before = await git(f.root, 'ls-files', '--unmerged', '-z');
  assert.ok(before.length > 0);
  const capture = await captureWorktree(f.root, f.dest);
  assert.equal(capture.backup.complete, false);
  assert.ok(capture.errors.some(error => error.code === 'UNMERGED_INDEX'));
  assert.deepEqual(await git(f.root, 'ls-files', '--unmerged', '-z'), before);
});

test('concurrent source writes mark a capture unstable and incomplete', async t => {
  const f = await fixture(t);
  const changing = path.join(f.root, 'changing.txt');
  await fs.writeFile(changing, '0');
  let n = 0, running = true;
  const writer = (async () => {
    while (running) {
      await fs.writeFile(changing, String(n++));
      await new Promise(resolve => setTimeout(resolve, 1));
    }
  })();
  let captured;
  try { captured = await captureWorktree(f.root, f.dest); }
  finally { running = false; await writer; }
  assert.equal(captured.backup.stable, false);
  assert.equal(captured.backup.complete, false);
  assert.ok(captured.errors.some(error => ['SOURCE_CHANGED_DURING_CAPTURE', 'SOURCE_STABILITY_UNPROVEN'].includes(error.code)));
});
