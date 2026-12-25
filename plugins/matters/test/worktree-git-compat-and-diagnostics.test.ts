import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { promisify } from 'node:util';
import { PierError } from '@ai-pier/core';
import {
  buildWorktreeGitFailure,
  cleanupWorktree,
  parseWorktreeListPorcelain,
  prepareWorktree,
  sanitizeGitStderr,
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
  const expectedBranch =
    'pier/' + createHash('sha256').update(requestId.toLowerCase()).digest('hex').slice(0, 10);
  assert.equal(prepared.worktree.branch, expectedBranch);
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

  // 1. Place a regular file at `.git/worktrees` so `git worktree add` fails deterministically
  // across all Git versions (2.20 through 2.56+) without tripping ref pre-checks.
  const requestId = randomUUID();
  await writeFile(join(repo, '.git', 'worktrees'), 'not-a-directory\n');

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
  assert.match(caught.message, /worktrees|directory|not a directory|file exists/i);
  const details = caught.details as WorktreeGitFailureDetails | undefined;
  assert.ok(details, 'worktree_git_failed must carry structured details');
  assert.equal(details.command, 'worktree');
  assert.equal(details.subcommand, 'add');
  assert.equal(typeof details.exitCode, 'number');
  assert.notEqual(details.exitCode, 0);
  assert.ok(
    details.stderr && /worktrees|directory|not a directory|file exists/i.test(details.stderr),
  );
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
  assert.equal(missingDetails?.subcommand, undefined, 'flags like --verify are not subcommands');
  assert.ok(missingDetails?.stderr && missingDetails.stderr.length > 0);
});

test('sanitizeGitStderr redacts all credential forms, preserves UTF-16 surrogates, and buildWorktreeGitFailure ignores flag subcommands', () => {
  const headerSample = [
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret-jwt.sig',
    'Authorization: Basic dXNlcjpzZWNyZXRwYXNz',
    'authorization=Digest opaque-digest-secret',
    'header Bearer raw-bearer-token_123',
    'proxy Basic cHJveHk6cGFzcw==',
  ].join('\n');
  const urlSample = [
    'fatal: https://alice:p@ssw0rd@git.example.com/org/repo.git failed',
    'ssh://deploy:my@pass@host.example.org:2222/team/app.git',
    'git+https://bot:tok_secret@code.example.net/x.git',
  ].join('\n');

  const redactedHeaders = sanitizeGitStderr(headerSample);
  const redactedUrls = sanitizeGitStderr(urlSample);
  assert.ok(redactedHeaders && redactedUrls);
  const combined = `${redactedHeaders} | ${redactedUrls}`;
  for (const leaked of [
    'eyJhbGciOiJIUzI1NiJ9',
    'secret-jwt',
    'dXNlcjpzZWNyZXRwYXNz',
    'opaque-digest-secret',
    'raw-bearer-token_123',
    'cHJveHk6cGFzcw==',
    'p@ssw0rd',
    'my@pass',
    'tok_secret',
  ]) {
    assert.equal(combined.includes(leaked), false, `must redact ${leaked}: ${combined}`);
  }
  assert.match(redactedHeaders, /Authorization: Bearer <redacted>/);
  assert.match(redactedHeaders, /Authorization: Basic <redacted>/);
  assert.match(redactedHeaders, /authorization=Digest <redacted>/);
  assert.match(redactedHeaders, /header Bearer <redacted>/);
  assert.match(redactedHeaders, /proxy Basic <redacted>/);
  assert.match(redactedUrls, /https:\/\/<redacted>@git\.example\.com/);
  assert.match(redactedUrls, /ssh:\/\/<redacted>@host\.example\.org/);
  assert.match(redactedUrls, /git\+https:\/\/<redacted>@code\.example\.net/);

  const digestSample =
    'Authorization: Digest username="alice", realm="git", nonce="secret-nonce", response="deadbeef1234"\nfatal: auth failed';
  const redactedDigest = sanitizeGitStderr(digestSample);
  assert.ok(redactedDigest);
  assert.equal(redactedDigest.includes('secret-nonce'), false);
  assert.equal(redactedDigest.includes('deadbeef1234'), false);
  assert.match(redactedDigest, /Authorization: Digest <redacted> \| fatal: auth failed/);

  // ReDoS guard: 100k-char adversarial inputs must sanitize in linear time (well under 200ms).
  const startMs = performance.now();
  const hugeNoScheme = sanitizeGitStderr('a'.repeat(100_000) + '://user:pass@host/repo');
  const hugeNoAt = sanitizeGitStderr('https://' + 'a'.repeat(100_000));
  const elapsedMs = performance.now() - startMs;
  assert.ok(hugeNoScheme && hugeNoScheme.length <= 240);
  assert.ok(hugeNoAt && hugeNoAt.length <= 240);
  assert.ok(elapsedMs < 200, `sanitizeGitStderr took ${elapsedMs.toFixed(1)}ms on 100k input`);

  // Long string with an emoji (surrogate pair) straddling the 240-char truncation cut.
  const withSurrogateAtCut = 'a'.repeat(238) + '🚀' + 'z'.repeat(20);
  const truncated = sanitizeGitStderr(withSurrogateAtCut);
  assert.ok(truncated && truncated.endsWith('…'));
  assert.ok(truncated.length <= 240);
  const beforeEllipsis = truncated.charCodeAt(truncated.length - 2);
  assert.equal(
    beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff,
    false,
    'truncation must never leave a dangling UTF-16 high surrogate',
  );

  // Flags like --verify or -d must not be misclassified as subcommands.
  const flagFailure = buildWorktreeGitFailure(['rev-parse', '--verify', 'refs/heads/x'], {
    code: 128,
    stderr: 'fatal: Needed a single revision',
  });
  assert.equal(flagFailure.details.command, 'rev-parse');
  assert.equal(flagFailure.details.subcommand, undefined);
  const shortFlagFailure = buildWorktreeGitFailure(['branch', '-d', 'pier/demo'], {
    code: 1,
    stderr: 'error: branch not fully merged',
  });
  assert.equal(shortFlagFailure.details.subcommand, undefined);
});

test('parseWorktreeListPorcelain parses bare, detached, locked, prunable and CRLF blocks', () => {
  const porcelain = [
    'worktree /repos/bare.git',
    'HEAD 1111111111111111111111111111111111111111',
    'bare',
    '',
    'worktree /repos/wt detached',
    'HEAD 2222222222222222222222222222222222222222',
    'detached',
    'locked reason with spaces',
    '',
    'worktree /repos/wt-prunable',
    'HEAD 3333333333333333333333333333333333333333',
    'branch refs/heads/pier/abc123456789',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\r\n');

  assert.deepEqual(parseWorktreeListPorcelain(porcelain), [
    {
      path: '/repos/bare.git',
      branch: undefined,
      head: '1111111111111111111111111111111111111111',
    },
    {
      path: '/repos/wt detached',
      branch: undefined,
      head: '2222222222222222222222222222222222222222',
    },
    {
      path: '/repos/wt-prunable',
      branch: 'refs/heads/pier/abc123456789',
      head: '3333333333333333333333333333333333333333',
    },
  ]);
});
