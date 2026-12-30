import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { PierError } from '@ai-pier/core';
import { isExecutionMode, type DispatchMode, type WorktreePolicy } from './model.ts';

type Authorize = (dir: string) => void;

const LEGACY_PIER_BRANCH = /^pier\/[0-9a-f]{8}-[0-9a-f]{3}$/;

interface WorktreeMarker {
  requestId?: string;
  cwd?: string;
  branch?: string;
  baseBranch?: string;
  baseCommit?: string;
}

interface WorktreeCandidate {
  branch: string;
  dirName: string;
}

function isValidBranchSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    !segment.startsWith('-') &&
    !segment.startsWith('.') &&
    !segment.endsWith('.') &&
    !segment.endsWith('.lock') &&
    !segment.includes('..') &&
    /^[a-z0-9][a-z0-9._-]*$/.test(segment)
  );
}

/**
 * Normalize a caller-supplied semantic worktree branch name (without the `pier/` prefix).
 * Accepts 1-3 Git-safe lowercase segments such as `feat/table-batch-import` or `fix/doorgod-500`,
 * stripping a single leading `pier/` prefix if already present.
 */
export function normalizeWorktreeBranch(raw: string): string {
  const invalid = new PierError(
    'invalid_branch',
    '工作副本分支名仅支持 1-3 段小写字母、数字、点、下划线或连字符（如 feat/table-batch-import）。',
    400,
  );
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) throw invalid;
  const lower = trimmed.replace(/^pier\//i, '').toLowerCase();
  if (!lower || lower.length > 64) throw invalid;
  const segments = lower.split('/');
  if (segments.length < 1 || segments.length > 3 || !segments.every(isValidBranchSegment))
    throw invalid;
  return segments.join('/');
}

/** Validate that a full local branch name is a Pier-managed `pier/...` branch. */
export function isManagedPierBranch(branch: string): boolean {
  if (!branch.startsWith('pier/')) return false;
  const rel = branch.slice('pier/'.length);
  if (!rel || rel.length > 80) return false;
  const segments = rel.split('/');
  return segments.length >= 1 && segments.length <= 3 && segments.every(isValidBranchSegment);
}

function requestHash(requestId: string, length: number): string {
  return createHash('sha256').update(requestId.toLowerCase()).digest('hex').slice(0, length);
}

function goalSlug(goal?: string): string {
  if (!goal) return '';
  const words = goal.toLowerCase().match(/[a-z0-9]+/g);
  if (!words?.length) return '';
  const parts: string[] = [];
  let len = 0;
  for (const word of words) {
    const nextLen = len ? len + 1 + word.length : word.length;
    if (nextLen > 36) break;
    parts.push(word);
    len = nextLen;
    if (parts.length >= 5) break;
  }
  const slug = parts.join('-');
  if (slug.length < 3 || !/[a-z]/.test(slug)) return '';
  return slug;
}

function buildWorktreeCandidates(input: {
  requestId: string;
  branch?: string;
  goal?: string;
}): WorktreeCandidate[] {
  if (input.branch !== undefined) {
    const normalized = normalizeWorktreeBranch(input.branch);
    const flat = normalized.replace(/\//g, '-');
    const hash6 = requestHash(input.requestId, 6);
    const candidates: WorktreeCandidate[] = [
      { branch: 'pier/' + normalized, dirName: flat },
      { branch: 'pier/' + normalized + '-' + hash6, dirName: flat + '-' + hash6 },
    ];
    if (normalized.includes('/')) {
      candidates.push({ branch: 'pier/' + flat + '-' + hash6, dirName: flat + '-' + hash6 });
    }
    return candidates;
  }
  const slug = goalSlug(input.goal);
  if (slug) {
    const name = slug + '-' + requestHash(input.requestId, 8);
    return [{ branch: 'pier/' + name, dirName: name }];
  }
  const hash10 = requestHash(input.requestId, 10);
  return [{ branch: 'pier/' + hash10, dirName: hash10 }];
}

function parseWorktreeMarker(raw?: string): WorktreeMarker | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as WorktreeMarker) : { requestId: raw };
  } catch {
    return { requestId: raw };
  }
}

async function readWorktreeMarkerFast(worktreePath: string): Promise<WorktreeMarker | undefined> {
  const gitFile = await readFile(join(worktreePath, '.git'), 'utf8').catch(() => undefined);
  const match = gitFile?.match(/^gitdir:\s*(.+?)\s*$/m);
  if (!match) return undefined;
  const gitDir = resolve(worktreePath, match[1]);
  const raw = await readFile(join(gitDir, 'pier-request-id'), 'utf8').catch(() => undefined);
  return parseWorktreeMarker(raw);
}

function hasRefConflict(existingRefs: ReadonlySet<string>, candidateRef: string): boolean {
  const lower = candidateRef.toLowerCase();
  for (const ref of existingRefs) {
    const existing = ref.toLowerCase();
    if (
      existing === lower ||
      existing.startsWith(lower + '/') ||
      lower.startsWith(existing + '/')
    ) {
      return true;
    }
  }
  return false;
}

async function pathExists(targetPath: string): Promise<boolean> {
  return stat(targetPath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
}

export interface WorktreeInfo {
  managed: boolean;
  path?: string;
  branch?: string;
  repoRoot?: string;
  baseBranch?: string;
  baseCommit?: string;
  warning?: string;
}

export interface GitBaseline {
  status: 'git' | 'not-git' | 'remote' | 'error';
  cwd: string;
  repoRoot?: string;
  branch?: string;
  head?: string;
  headSubject?: string;
  changes?: string[];
  totalChanges?: number;
}

const execute = promisify(execFile);

export interface WorktreeGitFailureDetails {
  command: string;
  subcommand?: string;
  exitCode?: number;
  signal?: string;
  errno?: string;
  stderr?: string;
}

const MAX_GIT_STDERR_CHARS = 240;
const MAX_GIT_STDERR_SCAN_CHARS = 8_192;

export function sanitizeGitStderr(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const bounded =
    raw.length > MAX_GIT_STDERR_SCAN_CHARS ? raw.slice(0, MAX_GIT_STDERR_SCAN_CHARS) : raw;
  let text = bounded
    .replace(/\r?\n+/g, ' | ')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  const home = homedir();
  if (home && home.length > 3 && home !== '/') {
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escaped, 'g'), '~');
  }
  text = text
    .replace(/\/data\d+\/home\/[^/\s'"`\\,;:)}\]]+/g, '~')
    .replace(/\/home\/[^/\s'"`\\,;:)}\]]+/g, '~')
    .replace(/\/Users\/[^/\s'"`\\,;:)}\]]+/g, '~')
    .replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/]+@/gi, '$1<redacted>@')
    .replace(/(authorization\s*[:=]\s*digest\s+)[^|]+?(?=\s*(?:\||$))/gi, '$1<redacted>')
    .replace(/(authorization\s*[:=]\s*(?:(?:bearer|basic|token|digest)\s+)?)\S+/gi, '$1<redacted>')
    .replace(/(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<redacted>')
    .replace(/((?:token|password|passwd|secret|api[_-]?key)\s*[:=]\s*)\S+/gi, '$1<redacted>');
  if (text.length > MAX_GIT_STDERR_CHARS) {
    let cut = MAX_GIT_STDERR_CHARS - 1;
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    text = text.slice(0, cut) + '…';
  }
  return text;
}

export function buildWorktreeGitFailure(
  args: readonly string[],
  error: unknown,
): { message: string; details: WorktreeGitFailureDetails } {
  const rec = (error && typeof error === 'object' ? error : {}) as {
    stderr?: unknown;
    code?: unknown;
    signal?: unknown;
  };
  const command = args[0] ?? 'git';
  const rawSub = args[1];
  const subcommand = rawSub && /^[a-z][a-z0-9-]*$/i.test(rawSub) ? rawSub : undefined;
  const exitCode = typeof rec.code === 'number' ? rec.code : undefined;
  const errno = typeof rec.code === 'string' ? rec.code : undefined;
  const signal = typeof rec.signal === 'string' ? rec.signal : undefined;
  const stderr = sanitizeGitStderr(rec.stderr);
  const details: WorktreeGitFailureDetails = {
    command,
    ...(subcommand && { subcommand }),
    ...(exitCode !== undefined && { exitCode }),
    ...(signal && { signal }),
    ...(errno && { errno }),
    ...(stderr && { stderr }),
  };
  const label = subcommand ? `git ${command} ${subcommand}` : `git ${command}`;
  const reason =
    stderr ??
    (errno
      ? `errno=${errno}`
      : signal
        ? `signal=${signal}`
        : exitCode !== undefined
          ? `exit=${exitCode}`
          : undefined);
  const message = reason ? `无法执行 ${label}：${reason}` : `无法执行 ${label}。`;
  return { message, details };
}

async function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
  );
  try {
    const { stdout } = await execute(
      'git',
      ['--no-replace-objects', '--no-optional-locks', '-c', 'core.quotePath=false', ...args],
      {
        cwd,
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
      },
    );
    return stdout.replace(/\r?\n$/, '');
  } catch (error) {
    const { stderr, code } = error as { stderr?: string; code?: number };
    if (args[0] === 'merge-base' && code === 1)
      throw new PierError('worktree_unmerged', '工作副本分支尚未合入目标分支。', 409);
    if (
      stderr?.startsWith('fatal: not a git repository') ||
      stderr?.startsWith('fatal: this operation must be run in a work tree')
    )
      throw new PierError('not_a_git_repo', '新建工作副本需要本地 Git 工作目录。');
    const failure = buildWorktreeGitFailure(args, error);
    throw new PierError('worktree_git_failed', failure.message, 409, undefined, failure.details);
  }
}

async function repository(cwd: string, authorize?: Authorize) {
  authorize?.(cwd);
  const root = await git(cwd, 'rev-parse', '--show-toplevel');
  authorize?.(root);
  return root;
}

export async function collectGitBaseline(cwd: string, authorize?: Authorize): Promise<GitBaseline> {
  try {
    const repoRoot = await repository(cwd, authorize);
    const status = await git(
      repoRoot,
      'status',
      '--porcelain=v2',
      '--branch',
      '--untracked-files=normal',
    );
    const oid = status.match(/^# branch\.oid (.+)$/m)?.[1];
    const branch = status.match(/^# branch\.head (.+)$/m)?.[1];
    const changes = status.split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
    const head = oid === '(initial)' ? undefined : oid;
    return {
      status: 'git',
      cwd,
      repoRoot,
      head,
      branch: branch === '(detached)' ? undefined : branch,
      headSubject:
        head && (await git(repoRoot, 'log', '-1', '--format=%s', head, '--')).slice(0, 500),
      changes: changes.slice(0, 30),
      totalChanges: changes.length,
    };
  } catch (error) {
    if (!(error instanceof PierError)) throw error;
    return { cwd, status: error.code === 'not_a_git_repo' ? 'not-git' : 'error' };
  }
}

export async function collectDiffFromCommit(
  cwd: string,
  baseCommit: string,
  authorize?: Authorize,
) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) return;
  try {
    const root = await repository(cwd, authorize);
    const diff = await git(root, 'diff', '--no-ext-diff', '--name-status', baseCommit, '--');
    const files = diff.split(/\r?\n/).filter(Boolean);
    return { files: files.slice(0, 30), total: files.length };
  } catch (error) {
    if (!(error instanceof PierError)) throw error;
    return undefined;
  }
}

export function parseWorktreeListPorcelain(
  list: string,
): Array<{ path: string; branch?: string; head?: string }> {
  return list
    .split(/(?:\r?\n){2,}/)
    .filter(Boolean)
    .flatMap((entry) => {
      const lines = entry.split(/\r?\n/).filter(Boolean);
      const value = (prefix: string) =>
        lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
      const path = value('worktree ');
      return path ? [{ path, branch: value('branch '), head: value('HEAD ') }] : [];
    });
}

async function worktrees(root: string) {
  // Standard `--porcelain` (Git >= 2.7) paired with `core.quotePath=false` works across
  // Git 2.20+ (whereas `worktree list -z` requires Git >= 2.36).
  return parseWorktreeListPorcelain(await git(root, 'worktree', 'list', '--porcelain'));
}

async function resolveBranch(root: string, name: string) {
  const invalid = new PierError('invalid_branch', '请指定本地分支或远程跟踪分支。');
  if (!name || name.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(name)) throw invalid;
  const ref = await git(root, 'rev-parse', '--verify', '--symbolic-full-name', name);
  if (!/^refs\/(heads|remotes)\//.test(ref)) throw invalid;
  return ref;
}

async function prepareParent(parent: string, authorize?: Authorize) {
  let existing = parent;
  while (
    !(await stat(existing).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    }))
  )
    existing = dirname(existing);
  authorize?.(await realpath(existing));
  await mkdir(parent, { recursive: true });
  const dir = await realpath(parent);
  authorize?.(dir);
  return dir;
}

async function listPierRefs(repoRoot: string): Promise<Set<string>> {
  const raw = await git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/heads/pier');
  return new Set(raw ? raw.split(/\r?\n/).filter(Boolean) : []);
}

export async function prepareWorktree(input: {
  requestId: string;
  hasOperation: boolean;
  cwd: string;
  mode: DispatchMode;
  worktree: WorktreePolicy;
  branch?: string;
  goal?: string;
  baseBranch?: string;
  worktreeBase?: string;
  readOnly: boolean;
  remote: boolean;
  authorizeDirectory?: Authorize;
}): Promise<{ cwd: string; worktree: WorktreeInfo; created?: boolean }> {
  const { cwd, mode, worktree, remote, readOnly, authorizeDirectory: authorize } = input;
  const normalizedBranch =
    input.branch !== undefined ? normalizeWorktreeBranch(input.branch) : undefined;
  const unchanged = { cwd, worktree: { managed: false } };
  if (worktree !== 'create' && (remote || readOnly || !isExecutionMode(mode))) return unchanged;
  if (remote) throw new PierError('worktree_remote', '暂不支持在远程设备新建工作副本。');
  let root: string;
  try {
    root = await repository(cwd, authorize);
  } catch (error) {
    if (!(error instanceof PierError)) throw error;
    if (worktree === 'none') return unchanged;
    if (worktree === 'auto' && error.code === 'not_a_git_repo')
      return {
        cwd,
        worktree: {
          managed: false,
          warning: '目标目录不是 Git 仓库，将在原目录工作。请指定具体子仓库 cwd 以隔离修改。',
        },
      };
    throw error;
  }
  // Reusing a checkout does not require enumerating the repository's other worktrees.
  if (worktree === 'none') {
    try {
      const [baseCommit, ref] = (
        await git(root, 'rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD')
      ).split('\n');
      return {
        cwd,
        worktree: {
          managed: false,
          repoRoot: root,
          baseCommit,
          baseBranch: ref === 'HEAD' ? undefined : ref,
        },
      };
    } catch (error) {
      if (!(error instanceof PierError)) throw error;
      return unchanged; // An unborn branch has no baseline yet.
    }
  }
  const registered = await worktrees(root);
  const current = registered.find((entry) => entry.path === root);
  const repoRoot = registered[0]?.path;
  if (!current || !repoRoot)
    throw new PierError('worktree_unregistered', '当前目录未在 Git 工作树中登记。', 409);
  const dirty = await git(root, 'status', '--porcelain', '--untracked-files=normal');
  if (worktree === 'auto' && root !== repoRoot) {
    return {
      cwd,
      worktree: {
        managed: false,
        repoRoot: root,
        baseBranch: current.branch,
        ...(dirty && { warning: '复用现有工作副本，目录中有未提交改动。' }),
        baseCommit: current.head && !/^0+$/.test(current.head) ? current.head : undefined,
      },
    };
  }
  authorize?.(repoRoot);
  const baseBranch =
    input.baseBranch && input.baseBranch !== 'HEAD'
      ? await resolveBranch(root, input.baseBranch)
      : current.branch;
  const baseCommit = await git(root, 'rev-parse', '--verify', (baseBranch ?? 'HEAD') + '^{commit}');
  const parent = await prepareParent(
    resolve(input.worktreeBase ?? join(homedir(), '.pier-worktrees'), basename(repoRoot)),
    authorize,
  );
  const subdir = relative(root, await realpath(cwd));
  const candidates = buildWorktreeCandidates({
    requestId: input.requestId,
    branch: normalizedBranch,
    goal: input.goal,
  });
  const candidatePaths = new Set(candidates.map((c) => join(parent, c.dirName)));
  const registeredByPath = new Map(
    registered.flatMap((entry) => (entry.path ? [[entry.path, entry] as const] : [])),
  );
  const dirtyWarning = dirty
    ? { warning: '工作副本基于已提交的代码创建，原目录中的未提交改动未带入。' }
    : {};

  // Locate an existing worktree owned by this requestId (O(1) across candidates first).
  let existing: { path: string; branch?: string; head?: string } | undefined;
  for (const candidatePath of candidatePaths) {
    const entry = registeredByPath.get(candidatePath);
    if (!entry?.path) continue;
    const markerData = await readWorktreeMarkerFast(entry.path);
    if (markerData?.requestId === input.requestId) {
      existing = { path: entry.path, branch: entry.branch, head: entry.head };
      break;
    }
  }
  if (!existing && input.hasOperation) {
    for (const entry of registered) {
      if (
        !entry.path ||
        entry.path === repoRoot ||
        dirname(entry.path) !== parent ||
        candidatePaths.has(entry.path)
      )
        continue;
      const markerData = await readWorktreeMarkerFast(entry.path);
      if (markerData?.requestId === input.requestId) {
        existing = { path: entry.path, branch: entry.branch, head: entry.head };
        break;
      }
    }
  }
  if (existing) {
    const path = existing.path;
    authorize?.(path);
    // The private per-worktree Git directory records its full owner and original dispatch facts,
    // and disappears with `git worktree remove`.
    const rawMarker = await readFile(
      join(await git(path, 'rev-parse', '--absolute-git-dir'), 'pier-request-id'),
      'utf8',
    ).catch(() => undefined);
    const saved = parseWorktreeMarker(rawMarker);
    const effectiveBranch =
      saved?.branch ??
      (existing.branch?.startsWith('refs/heads/')
        ? existing.branch.slice('refs/heads/'.length)
        : undefined);
    const effectiveBaseCommit = saved?.baseCommit ?? baseCommit;
    if (
      !effectiveBranch ||
      !isManagedPierBranch(effectiveBranch) ||
      existing.branch !== 'refs/heads/' + effectiveBranch ||
      (!input.hasOperation && existing.head !== effectiveBaseCommit) ||
      (await realpath(path)) !== path ||
      (await commonDir(path)) !== (await commonDir(root)) ||
      saved?.requestId !== input.requestId
    )
      throw new PierError('worktree_conflict', '同名工作副本不属于本次派发或基线已变化。', 409);
    const savedCwd =
      saved.cwd && (saved.cwd === path || saved.cwd.startsWith(path + sep))
        ? saved.cwd
        : (() => {
            const target = join(path, subdir);
            return subdir && target.startsWith(path + sep) ? target : path;
          })();
    return {
      created: false,
      cwd: savedCwd,
      worktree: {
        managed: true,
        path,
        branch: effectiveBranch,
        repoRoot,
        baseBranch: saved.baseBranch ?? baseBranch,
        baseCommit: effectiveBaseCommit,
        ...dirtyWarning,
      },
    };
  }
  if (input.hasOperation)
    throw new PierError('worktree_unavailable', '该请求已有操作记录，原工作副本不可用。', 409);

  const existingRefs = await listPierRefs(repoRoot);
  let createdCandidate: { branch: string; path: string } | undefined;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    const candidatePath = join(parent, candidate.dirName);
    const candidateRef = 'refs/heads/' + candidate.branch;
    if (
      hasRefConflict(existingRefs, candidateRef) ||
      registeredByPath.has(candidatePath) ||
      (await pathExists(candidatePath))
    )
      continue;
    try {
      await git(root, 'worktree', 'add', '-b', candidate.branch, candidatePath, baseCommit);
      createdCandidate = { branch: candidate.branch, path: candidatePath };
      break;
    } catch (error) {
      if (
        i + 1 < candidates.length &&
        error instanceof PierError &&
        error.code === 'worktree_git_failed' &&
        (hasRefConflict(await listPierRefs(repoRoot), candidateRef) ||
          (await pathExists(candidatePath)))
      ) {
        continue;
      }
      throw error;
    }
  }
  if (!createdCandidate)
    throw new PierError('worktree_conflict', '同名工作副本不属于本次派发或基线已变化。', 409);

  const { branch, path } = createdCandidate;
  const info: WorktreeInfo = {
    managed: true,
    path,
    branch,
    repoRoot,
    baseBranch,
    baseCommit,
    ...dirtyWarning,
  };
  const target = join(path, subdir);
  const child = subdir && (await realpath(target).catch(() => undefined));
  const resolvedCwd = child && child.startsWith(path + sep) ? child : path;
  try {
    const gitDir = await git(path, 'rev-parse', '--absolute-git-dir');
    await writeFile(
      join(gitDir, 'pier-request-id'),
      JSON.stringify({
        requestId: input.requestId,
        cwd: resolvedCwd,
        branch,
        baseBranch,
        baseCommit,
      }),
      { flag: 'wx', mode: 0o600 },
    );
  } catch (error) {
    await git(repoRoot, 'worktree', 'remove', '--', path).catch(() => undefined);
    await git(repoRoot, 'update-ref', '-d', 'refs/heads/' + branch, baseCommit).catch(
      () => undefined,
    );
    throw error;
  }
  return {
    created: true,
    cwd: resolvedCwd,
    worktree: info,
  };
}

async function commonDir(dir: string) {
  return realpath(resolve(dir, await git(dir, 'rev-parse', '--git-common-dir')));
}

export async function cleanupWorktree(
  info: WorktreeInfo,
  options: {
    cancel?: boolean;
    targetBranch?: string;
    assertUnused?: () => Promise<void>;
    authorizeDirectory?: Authorize;
  } = {},
): Promise<boolean> {
  const { path, branch, repoRoot, baseCommit } = info;
  const unsafe = new PierError('worktree_unmanaged', '该工作副本不属于当前托管单。', 409);
  try {
    if (
      !info.managed ||
      !path ||
      !repoRoot ||
      !baseCommit ||
      !branch ||
      !isManagedPierBranch(branch)
    )
      throw unsafe;
    options.authorizeDirectory?.(repoRoot);
    options.authorizeDirectory?.(path);
    const ref = 'refs/heads/' + branch;
    const registered = await worktrees(repoRoot);
    if (
      registered[0]?.path !== repoRoot ||
      !registered.slice(1).some((entry) => entry.path === path && entry.branch === ref) ||
      registered.some((entry) => entry.path !== path && entry.branch === ref) ||
      (await git(path, 'rev-parse', '--show-toplevel')) !== path ||
      (await commonDir(path)) !== (await commonDir(repoRoot)) ||
      (await git(path, 'symbolic-ref', 'HEAD')) !== ref
    )
      throw unsafe;
    const rawMarker = await readFile(
      join(await git(path, 'rev-parse', '--absolute-git-dir'), 'pier-request-id'),
      'utf8',
    ).catch(() => undefined);
    const saved = parseWorktreeMarker(rawMarker);
    const legacyMatch = branch === 'pier/' + basename(path) && LEGACY_PIER_BRANCH.test(branch);
    const markerBranchMatch = typeof saved?.branch === 'string' && saved.branch === branch;
    if (!markerBranchMatch && !legacyMatch) throw unsafe;
    if (
      await git(
        path,
        'status',
        '--porcelain',
        '--untracked-files=normal',
        '--ignored',
        '--ignore-submodules=none',
      )
    )
      throw new PierError('worktree_dirty', '工作副本存在未提交文件，已保留。', 409);
    const head = await git(path, 'rev-parse', 'HEAD');
    if (options.cancel) {
      if (head !== baseCommit) return false;
    } else {
      const target = await resolveBranch(repoRoot, options.targetBranch ?? info.baseBranch ?? '');
      if (target === ref)
        throw new PierError('worktree_unmerged', '合入目标不能是工作副本自身分支。', 409);
      await git(repoRoot, 'merge-base', '--is-ancestor', head, target);
    }
    await options.assertUnused?.();
    await git(repoRoot, 'worktree', 'remove', '--', path);
    // Compare the old value so an advanced branch is never force-deleted.
    await git(repoRoot, 'update-ref', '-d', ref, head);
    return true;
  } catch (error) {
    if (options.cancel) return false;
    throw error;
  }
}
