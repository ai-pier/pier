import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { PierError } from '@ai-pier/core';
import {
  cleanupWorktree,
  prepareWorktree,
  type WorktreeGitFailureDetails,
} from '../src/worktree.ts';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd, timeout: 15_000, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } },
  );
  return stdout.trim();
}

async function initRepo(root: string, branch = 'main') {
  await mkdir(root, { recursive: true });
  await git(root, 'init');
  await git(root, 'checkout', '-b', branch);
  await writeFile(join(root, 'README.md'), 'baseline\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'initial commit');
}

test('prepareWorktree create + --base-branch main + cleanup works across Git 2.20+ including non-ASCII and space paths', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pier-wt-compat-')));
  t.after(() => rm(base, { recursive: true, force: true }));

  const repo = join(base, 'repo 中文 space');
  const worktreeBase = join(base, 'worktrees');
  await initRepo(repo, 'main');

  const requestId = randomUUID();
  const prepared = await prepareWorktree({
    requestId,
    hasOperation: false,
    cwd: repo,
    mode: 'work',
    worktree: 'create',
    baseBranch: 'main',
    worktreeBase,
    readOnly: false,
    remote: false,
  });

  assert.equal(prepared.created, true);
  assert.equal(prepared.worktree.managed, true);
  assert.equal(prepared.worktree.repoRoot, repo);
  assert.equal(prepared.worktree.baseBranch, 'refs/heads/main');
  assert.equal(prepared.worktree.branch, 'pier/' + requestId.slice(0, 12).toLowerCase());
  assert.ok(prepared.worktree.path);
  assert.equal(prepared.cwd, prepared.worktree.path);

  // Idempotent retry reuses the same managed worktree without re-creating.
  const replayed = await prepareWorktree({
    requestId,
    hasOperation: true,
    cwd: repo,
    mode: 'work',
    worktree: 'create',
    baseBranch: 'main',
    worktreeBase,
    readOnly: false,
    remote: false,
  });
  assert.equal(replayed.created, false);
  assert.equal(replayed.cwd, prepared.cwd);
  assert.equal(replayed.worktree.path, prepared.worktree.path);

  // Cancel rollback removes the clean managed checkout and its pier/* branch.
  const cleaned = await cleanupWorktree(prepared.worktree, { cancel: true });
  assert.equal(cleaned, true);
  assert.deepEqual(await readdir(join(worktreeBase, 'repo 中文 space')), []);
  assert.equal(await git(repo, 'branch', '--list', 'pier/*'), '');
});

test('worktree_git_failed surfaces sanitized diagnostic details instead of swallowing stderr', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pier-wt-diag-')));
  t.after(() => rm(base, { recursive: true, force: true }));

  const repo = join(base, 'repo');
  const worktreeBase = join(base, 'worktrees');
  await initRepo(repo, 'main');

  // 1. Pre-create a conflicting branch name so `git worktree add -b pier/<slug>` fails deterministically.
  const requestId = randomUUID();
  const conflictingBranch = 'pier/' + requestId.slice(0, 12).toLowerCase();
  await git(repo, 'branch', conflictingBranch);

  let caught: unknown;
  try {
    await prepareWorktree({
      requestId,
      hasOperation: false,
      cwd: repo,
      mode: 'work',
      worktree: 'create',
      baseBranch: 'main',
      worktreeBase,
      readOnly: false,
      remote: false,
    });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof PierError, 'expected PierError');
  assert.equal(caught.code, 'worktree_git_failed');
  assert.equal(caught.status, 409);
  assert.match(caught.message, /git worktree add/);
  assert.match(caught.message, /already exists/i);
  const details = caught.details as WorktreeGitFailureDetails | undefined;
  assert.ok(details, 'worktree_git_failed must carry structured details');
  assert.equal(details.command, 'worktree');
  assert.equal(details.subcommand, 'add');
  assert.equal(typeof details.exitCode, 'number');
  assert.notEqual(details.exitCode, 0);
  assert.ok(details.stderr && /already exists/i.test(details.stderr));
  const home = homedir();
  if (home && home.length > 3 && home !== '/') {
    assert.equal(details.stderr.includes(home), false, 'stderr must not leak user home path');
  }

  // 2. Non-existent baseBranch fails in `git rev-parse` with observable stderr details.
  let missingBranchErr: unknown;
  try {
    await prepareWorktree({
      requestId: randomUUID(),
      hasOperation: false,
      cwd: repo,
      mode: 'work',
      worktree: 'create',
      baseBranch: 'does-not-exist-branch',
      worktreeBase,
      readOnly: false,
      remote: false,
    });
  } catch (error) {
    missingBranchErr = error;
  }
  assert.ok(missingBranchErr instanceof PierError);
  assert.equal(missingBranchErr.code, 'worktree_git_failed');
  assert.equal(missingBranchErr.status, 409);
  const missingDetails = missingBranchErr.details as WorktreeGitFailureDetails | undefined;
  assert.equal(missingDetails?.command, 'rev-parse');
  assert.ok(missingDetails?.stderr && missingDetails.stderr.length > 0);
});
