import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { PierError } from '@ai-pier/core';
import type { DispatchMode } from './model.ts';

export interface WorktreeInfo {
  managed: boolean;
  path?: string;
  branch?: string;
  repoRoot?: string;
  baseBranch?: string;
  baseCommit?: string;
  warning?: string;
}

export function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', '--no-replace-objects', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      LC_ALL: 'C',
      GIT_DIR: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
    },
  });
  if (result.status === 0) return result.stdout.replace(/\r?\n$/, '');
  if (args[0] === 'merge-base' && result.status === 1) {
    throw new PierError('worktree_unmerged', '工作副本分支尚未合入目标分支。', 409);
  }
  if (
    result.stderr?.startsWith('fatal: not a git repository (') ||
    result.stderr?.startsWith('fatal: this operation must be run in a work tree')
  ) {
    throw new PierError('not_a_git_repo', '新建工作副本需要本地 Git 工作目录。');
  }
  throw new PierError('worktree_git_failed', `无法在 ${cwd} 执行 git ${args[0]}。`, 409);
}

export function gitCommonDir(dir: string): string {
  return realpathSync(resolve(dir, git(dir, 'rev-parse', '--git-common-dir')));
}

function assertSafeGitRef(name: string) {
  if (!name || name.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(name)) {
    throw new PierError('invalid_branch', '分支或引用名称格式无效。');
  }
}

function worktrees(root: string) {
  // Use standard --porcelain (Git >= 2.7) with core.quotePath=false for Git 2.20 compatibility.
  return git(root, 'worktree', 'list', '--porcelain')
    .split(/\r?\n\r?\n/)
    .filter(Boolean)
    .map((entry) => {
      const lines = entry.split(/\r?\n/).filter(Boolean);
      const pathLine = lines.find((line) => line.startsWith('worktree '));
      return {
        path: pathLine ? pathLine.slice('worktree '.length) : '',
        branch: lines.find((line) => line.startsWith('branch '))?.slice('branch '.length),
      };
    })
    .filter((entry) => entry.path);
}

function resolveBranch(root: string, name: string) {
  assertSafeGitRef(name);
  const ref = git(root, 'rev-parse', '--verify', '--symbolic-full-name', name);
  if (!/^refs\/(heads|remotes)\//.test(ref)) {
    throw new PierError('invalid_branch', '请指定本地分支或远程跟踪分支。');
  }
  return ref;
}

function existingAncestor(target: string) {
  let current = resolve(target);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

export function prepareWorktree(input: {
  cwd: string;
  mode: DispatchMode;
  worktree: 'auto' | 'create' | 'none';
  baseBranch?: string;
  worktreeBase?: string;
  readOnly: boolean;
  remote: boolean;
  authorizeDirectory?: (dir: string) => void;
}): { cwd: string; worktree: WorktreeInfo } {
  const { cwd, mode, worktree, readOnly, remote, authorizeDirectory } = input;
  const unchanged = { cwd, worktree: { managed: false } };
  if (worktree === 'none' || (worktree === 'auto' && (mode !== 'work' || readOnly || remote))) {
    return unchanged;
  }
  if (remote) throw new PierError('worktree_remote', '暂不支持在远程设备新建工作副本。');
  authorizeDirectory?.(cwd);
  let root: string;
  try {
    root = git(cwd, 'rev-parse', '--show-toplevel');
  } catch (error) {
    if (worktree === 'auto' && error instanceof PierError && error.code === 'not_a_git_repo')
      return {
        cwd,
        worktree: {
          managed: false,
          warning:
            '目标目录不是 Git 仓库，未能自动创建隔离工作树；执行子会话将直接在原目录工作。如需隔离修改代码，请指定具体子仓库 cwd（跨多仓改动请按仓库分别派发）。',
        },
      };
    throw error;
  }
  authorizeDirectory?.(root);
  const registered = worktrees(root);
  const current = registered.find((entry) => entry.path === root);
  if (!current) {
    throw new PierError('worktree_unregistered', '当前目录未在 Git 工作树中登记。', 409);
  }
  const repoRoot = registered[0].path;
  authorizeDirectory?.(repoRoot);
  if (worktree === 'auto' && root !== repoRoot) return unchanged;

  const source = input.baseBranch ?? 'HEAD';
  assertSafeGitRef(source);
  const baseCommit = git(root, 'rev-parse', '--verify', `${source}^{commit}`);
  const baseBranch = source === 'HEAD' ? current.branch : resolveBranch(root, source);
  const dirty = git(root, 'status', '--porcelain', '--untracked-files=normal');
  const parent = resolve(
    input.worktreeBase ?? join(homedir(), '.pier-worktrees'),
    basename(repoRoot),
  );
  authorizeDirectory?.(existingAncestor(parent));
  mkdirSync(parent, { recursive: true });
  const realParent = realpathSync(parent);
  authorizeDirectory?.(realParent);
  const realCwd = realpathSync(cwd);
  const relCwd = relative(realpathSync(root), realCwd);
  // Don't leak the user's prompt into Git refs or directory names.
  const slug = randomUUID().slice(0, 12);
  const branch = `pier/${slug}`;
  const path = join(realParent, slug);
  git(root, 'worktree', 'add', '-b', branch, path, baseCommit);
  const targetCwd =
    relCwd && !relCwd.startsWith('..') && existsSync(join(path, relCwd))
      ? join(path, relCwd)
      : path;
  return {
    cwd: targetCwd,
    worktree: {
      managed: true,
      path,
      branch,
      repoRoot,
      baseBranch,
      baseCommit,
      ...(dirty && {
        warning: '工作副本基于已提交的代码创建，原目录中的未提交改动未带入。',
      }),
    },
  };
}

export function cleanupWorktree(
  info: WorktreeInfo,
  options: { cancel?: boolean; targetBranch?: string },
): boolean {
  const { path, branch, repoRoot, baseCommit } = info;
  try {
    if (!info.managed || !path || !repoRoot || !branch?.startsWith('pier/') || !baseCommit) {
      throw new PierError('worktree_unmanaged', '该工作副本不属于当前托管单。', 409);
    }
    const branchRef = `refs/heads/${branch}`;
    const registered = worktrees(repoRoot);
    if (
      !registered.slice(1).some((entry) => entry.path === path && entry.branch === branchRef) ||
      registered.some((entry) => entry.path !== path && entry.branch === branchRef) ||
      git(path, 'rev-parse', '--show-toplevel') !== path ||
      gitCommonDir(path) !== gitCommonDir(repoRoot) ||
      git(path, 'symbolic-ref', 'HEAD') !== branchRef
    ) {
      throw new PierError('worktree_unmanaged', '该工作副本不属于当前托管单。', 409);
    }
    if (
      git(
        path,
        'status',
        '--porcelain',
        '--untracked-files=normal',
        '--ignored',
        '--ignore-submodules=none',
      )
    ) {
      throw new PierError('worktree_dirty', '工作副本存在未提交文件，已保留。', 409);
    }
    const head = git(path, 'rev-parse', 'HEAD');
    if (options.cancel) {
      if (head !== baseCommit) return false;
    } else {
      const target = options.targetBranch ?? info.baseBranch;
      if (!target) throw new PierError('invalid_branch', '请指定合入目标分支。');
      const ref = resolveBranch(repoRoot, target);
      if (ref === branchRef)
        throw new PierError('worktree_unmerged', '合入目标不能是工作副本自身分支。', 409);
      git(repoRoot, 'merge-base', '--is-ancestor', head, ref);
    }
    git(repoRoot, 'worktree', 'remove', '--', path);
    // Delete only the verified tip. Never force-delete an unexpectedly advanced ref.
    git(repoRoot, 'update-ref', '-d', branchRef, head);
    return true;
  } catch (error) {
    if (options.cancel) return false;
    throw error;
  }
}
