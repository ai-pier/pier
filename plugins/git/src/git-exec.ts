import { execFile } from 'node:child_process';
import { lstat, open, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PierError } from '@ai-pier/core';
import {
  gitLimits,
  type GitChangeStatus,
  type GitCommitResult,
  type GitCommitSummary,
  type GitDiffResult,
  type GitFileChange,
  type GitLogResult,
  type GitNodeCommitParams,
  type GitNodeDiffParams,
  type GitNodeLogParams,
  type GitNodeStageParams,
  type GitNodeStatusParams,
  type GitStageResult,
  type GitStatusResult,
} from './model.ts';

const COMMIT_HASH_PATTERN = /^[0-9a-f]{4,64}$/i;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024; // 16 MiB safety cap for execFile stdout/stderr

interface ExecGitResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  maxBufferExceeded: boolean;
}

function isErrnoError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

/**
 * Execute `git` exclusively via `execFile('git', [...args])` — never via a shell.
 * Prepends `-c core.quotepath=false` so UTF-8 file paths stay unescaped.
 */
function execGit(
  cwd: string,
  args: readonly string[],
  options: { signal?: AbortSignal; maxBuffer?: number } = {},
): Promise<ExecGitResult> {
  const fullArgs = ['-c', 'core.quotepath=false', ...args];
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      fullArgs,
      {
        cwd,
        encoding: 'buffer',
        maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
        signal: options.signal,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
        const errText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
        if (!error) {
          resolvePromise({ code: 0, stdout: outBuf, stderr: errText, maxBufferExceeded: false });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & { code?: number | string };
        if (errObj.code === 'ENOENT') {
          rejectPromise(new PierError('git_unavailable', '目标设备未找到 git 可执行文件。', 501));
          return;
        }
        if (errObj.name === 'AbortError' || errObj.code === 'ABORT_ERR') {
          rejectPromise(new PierError('git_aborted', 'Git 操作已取消。', 499));
          return;
        }
        if (errObj.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolvePromise({ code: 0, stdout: outBuf, stderr: errText, maxBufferExceeded: true });
          return;
        }
        const exitCode = typeof errObj.code === 'number' ? errObj.code : 1;
        resolvePromise({
          code: exitCode,
          stdout: outBuf,
          stderr: errText,
          maxBufferExceeded: false,
        });
      },
    );
  });
}

function isInsideDir(target: string, root: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target.startsWith(prefix);
}

async function resolveDirectory(rawCwd: string): Promise<string> {
  if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0')) {
    throw new PierError('invalid_cwd', '会话工作目录路径无效。', 400);
  }
  const trimmed = rawCwd.trim();
  let realCwd: string;
  try {
    realCwd = await realpath(trimmed);
  } catch {
    throw new PierError('invalid_cwd', `工作目录不存在或无法访问：${trimmed}`, 400);
  }
  try {
    const info = await stat(realCwd);
    if (!info.isDirectory()) {
      throw new PierError('invalid_cwd', `目标路径不是目录：${trimmed}`, 400);
    }
  } catch (err) {
    if (err instanceof PierError) throw err;
    throw new PierError('invalid_cwd', `无法读取工作目录信息：${trimmed}`, 400);
  }
  return realCwd;
}

async function resolveRepoRoot(
  rawCwd: string,
  signal?: AbortSignal,
): Promise<{ isGitRepo: true; cwd: string; repoRoot: string } | { isGitRepo: false; cwd: string }> {
  const realCwd = await resolveDirectory(rawCwd);
  const res = await execGit(realCwd, ['rev-parse', '--show-toplevel'], { signal });
  if (res.code !== 0) {
    return { isGitRepo: false, cwd: realCwd };
  }
  const rawTop = res.stdout.toString('utf8').trim();
  if (!rawTop) {
    return { isGitRepo: false, cwd: realCwd };
  }
  let repoRoot: string;
  try {
    repoRoot = await realpath(rawTop);
  } catch {
    repoRoot = resolve(rawTop);
  }
  return { isGitRepo: true, cwd: realCwd, repoRoot };
}

async function requireRepoRoot(
  rawCwd: string,
  signal?: AbortSignal,
): Promise<{ cwd: string; repoRoot: string }> {
  const info = await resolveRepoRoot(rawCwd, signal);
  if (!info.isGitRepo) {
    throw new PierError('not_a_git_repo', '当前会话目录不是 Git 仓库。', 400);
  }
  return { cwd: info.cwd, repoRoot: info.repoRoot };
}

async function assertNoSymlinkEscape(repoRoot: string, candidateAbs: string): Promise<void> {
  // Check the closest existing ancestor (or the path itself when it is not a broken symlink).
  let current = candidateAbs;
  while (true) {
    try {
      const entryStat = await lstat(current);
      if (entryStat.isSymbolicLink()) {
        // For a symlink file itself, allow git operations on tracked/untracked symlinks inside repo
        // as long as its parent directory is strictly inside repoRoot; never follow external dirs.
        if (current === candidateAbs) {
          const parentReal = await realpath(dirname(current));
          if (!isInsideDir(parentReal, repoRoot)) {
            throw new PierError('path_outside_repo', '文件路径超出仓库根目录范围。', 403);
          }
          return;
        }
      }
      const canonical = await realpath(current);
      if (!isInsideDir(canonical, repoRoot)) {
        throw new PierError('path_outside_repo', '符号链接指向仓库根目录之外，已拦截。', 403);
      }
      return;
    } catch (err) {
      if (err instanceof PierError) throw err;
      if (isErrnoError(err) && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const parent = dirname(current);
        if (parent === current) {
          throw new PierError('path_outside_repo', '文件路径超出仓库根目录范围。', 403);
        }
        current = parent;
        continue;
      }
      throw new PierError('invalid_path', '无法校验文件路径安全性。', 400);
    }
  }
}

/**
 * Validate and normalize a repository-relative path, rejecting absolute paths,
 * `..` traversal, NUL/control chars, `.git` internals, and symlink escapes.
 * Literal filenames starting with `-` (e.g. `--option.txt`) are permitted safely
 * because every Git invocation strictly places `--` before all pathspecs.
 */
export async function normalizeRepoRelativePath(
  repoRoot: string,
  rawPath: string,
): Promise<{ relPath: string; absPath: string }> {
  if (typeof rawPath !== 'string') {
    throw new PierError('invalid_path', '文件路径必须为字符串。', 400);
  }
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\r') || rawPath.includes('\n')) {
    throw new PierError('invalid_path', '文件路径包含非法控制字符。', 400);
  }
  const unixified = rawPath.replace(/\\/g, '/');
  if (unixified.startsWith('/') || /^[A-Za-z]:/.test(unixified)) {
    throw new PierError('path_outside_repo', '文件路径必须为仓库内相对路径。', 403);
  }
  const rawSegments = unixified.split('/');
  const cleanedSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      throw new PierError('path_outside_repo', '文件路径不允许包含 .. 越界跳转。', 403);
    }
    cleanedSegments.push(seg);
  }
  if (cleanedSegments.length === 0) {
    throw new PierError('invalid_path', '文件路径不能为空。', 400);
  }
  if (cleanedSegments[0] === '.git') {
    throw new PierError('path_forbidden', '不允许直接访问 .git 内部元数据目录。', 403);
  }
  const relPath = cleanedSegments.join('/');
  const absPath = resolve(repoRoot, ...cleanedSegments);
  const relCheck = relative(repoRoot, absPath);
  if (
    !relCheck ||
    relCheck === '.' ||
    relCheck === '..' ||
    relCheck.startsWith('..' + sep) ||
    isAbsolute(relCheck)
  ) {
    throw new PierError('path_outside_repo', '文件路径超出仓库根目录范围。', 403);
  }
  await assertNoSymlinkEscape(repoRoot, absPath);
  return { relPath, absPath };
}

function splitFirstNSpaces(line: string, count: number): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < count; i++) {
    const idx = line.indexOf(' ', start);
    if (idx === -1) {
      parts.push(line.slice(start));
      return parts;
    }
    parts.push(line.slice(start, idx));
    start = idx + 1;
  }
  parts.push(line.slice(start));
  return parts;
}

function mapPorcelainStatusChar(ch: string): GitChangeStatus {
  switch (ch) {
    case 'A':
      return 'A';
    case 'D':
      return 'D';
    case 'R':
      return 'R';
    case 'C':
      return 'C';
    case 'U':
      return 'U';
    case '?':
      return '?';
    default:
      return 'M';
  }
}

interface NumstatEntry {
  additions: number;
  deletions: number;
  binary: boolean;
}

function parseNumstatZ(buf: Buffer): Map<string, NumstatEntry> {
  const map = new Map<string, NumstatEntry>();
  if (buf.length === 0) return map;
  const tokens = buf.toString('utf8').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const tab1 = token.indexOf('\t');
    if (tab1 === -1) continue;
    const tab2 = token.indexOf('\t', tab1 + 1);
    if (tab2 === -1) continue;
    const addRaw = token.slice(0, tab1);
    const delRaw = token.slice(tab1 + 1, tab2);
    let path = token.slice(tab2 + 1);
    if (path === '') {
      // Rename/copy under `git diff --numstat -z`: empty path followed by origPath\0newPath\0
      i += 2;
      path = tokens[i] ?? '';
    }
    if (!path) continue;
    const binary = addRaw === '-' && delRaw === '-';
    map.set(path, {
      additions: binary ? 0 : Math.max(0, Number.parseInt(addRaw, 10) || 0),
      deletions: binary ? 0 : Math.max(0, Number.parseInt(delRaw, 10) || 0),
      binary,
    });
  }
  return map;
}

async function inspectUntrackedFileStats(
  absPath: string,
): Promise<{ additions: number; binary: boolean }> {
  try {
    const st = await lstat(absPath);
    if (st.isSymbolicLink()) return { additions: 1, binary: false };
    if (!st.isFile()) return { additions: 0, binary: false };
    if (st.size === 0) return { additions: 0, binary: false };
    const readSize = Math.min(st.size, gitLimits.maxUntrackedDiffBytes);
    const fh = await open(absPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await fh.read(buf, 0, readSize, 0);
      const slice = buf.subarray(0, bytesRead);
      const sampleEnd = Math.min(bytesRead, 8192);
      if (slice.subarray(0, sampleEnd).includes(0)) {
        return { additions: 0, binary: true };
      }
      let lines = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (slice[i] === 0x0a) lines++;
      }
      if (bytesRead > 0 && slice[bytesRead - 1] !== 0x0a) lines++;
      return { additions: lines, binary: false };
    } finally {
      await fh.close();
    }
  } catch {
    return { additions: 0, binary: false };
  }
}

export async function runGitStatus(
  deviceId: string,
  params: GitNodeStatusParams,
  signal?: AbortSignal,
): Promise<GitStatusResult> {
  const repoInfo = await resolveRepoRoot(params.cwd, signal);
  if (!repoInfo.isGitRepo) {
    return {
      isGitRepo: false,
      deviceId,
      cwd: repoInfo.cwd,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totals: {
        stagedFiles: 0,
        unstagedFiles: 0,
        stagedAdditions: 0,
        stagedDeletions: 0,
        unstagedAdditions: 0,
        unstagedDeletions: 0,
      },
    };
  }

  const { cwd, repoRoot } = repoInfo;
  const [statusRes, stagedStatRes, unstagedStatRes] = await Promise.all([
    execGit(repoRoot, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], {
      signal,
    }),
    execGit(repoRoot, ['diff', '--cached', '--numstat', '-z'], { signal }),
    execGit(repoRoot, ['diff', '--numstat', '-z'], { signal }),
  ]);

  if (statusRes.code !== 0) {
    throw new PierError(
      'git_status_failed',
      statusRes.stderr.trim() || '执行 git status 失败。',
      500,
    );
  }

  const stagedStats = parseNumstatZ(stagedStatRes.stdout);
  const unstagedStats = parseNumstatZ(unstagedStatRes.stdout);

  let branch: string | undefined;
  let headOid: string | undefined;
  let detached = false;
  let unborn = false;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;

  const staged: GitFileChange[] = [];
  const unstaged: GitFileChange[] = [];

  const tokens = statusRes.stdout.toString('utf8').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;

    if (entry.startsWith('# ')) {
      if (entry.startsWith('# branch.oid ')) {
        const oid = entry.slice('# branch.oid '.length).trim();
        if (oid === '(initial)') unborn = true;
        else if (oid) headOid = oid;
      } else if (entry.startsWith('# branch.head ')) {
        const head = entry.slice('# branch.head '.length).trim();
        if (head === '(detached)') detached = true;
        else if (head) branch = head;
      } else if (entry.startsWith('# branch.upstream ')) {
        upstream = entry.slice('# branch.upstream '.length).trim() || undefined;
      } else if (entry.startsWith('# branch.ab ')) {
        const match = /^\+(\d+)\s+-(\d+)$/.exec(entry.slice('# branch.ab '.length).trim());
        if (match) {
          ahead = Number.parseInt(match[1], 10);
          behind = Number.parseInt(match[2], 10);
        }
      }
      continue;
    }

    if (entry.startsWith('1 ')) {
      const fields = splitFirstNSpaces(entry, 8);
      const xy = fields[1] ?? '..';
      const relPath = fields[8];
      if (!relPath) continue;
      const absPath = join(repoRoot, relPath);
      const x = xy[0] ?? '.';
      const y = xy[1] ?? '.';
      if (x !== '.') {
        const statItem = stagedStats.get(relPath);
        staged.push({
          path: relPath,
          absPath,
          status: mapPorcelainStatusChar(x),
          staged: true,
          additions: statItem?.additions ?? 0,
          deletions: statItem?.deletions ?? 0,
          binary: statItem?.binary ?? false,
        });
      }
      if (y !== '.') {
        const statItem = unstagedStats.get(relPath);
        unstaged.push({
          path: relPath,
          absPath,
          status: mapPorcelainStatusChar(y),
          staged: false,
          additions: statItem?.additions ?? 0,
          deletions: statItem?.deletions ?? 0,
          binary: statItem?.binary ?? false,
        });
      }
      continue;
    }

    if (entry.startsWith('2 ')) {
      const fields = splitFirstNSpaces(entry, 9);
      const xy = fields[1] ?? '..';
      const relPath = fields[9];
      const origPath = tokens[++i];
      if (!relPath) continue;
      const absPath = join(repoRoot, relPath);
      const x = xy[0] ?? '.';
      const y = xy[1] ?? '.';
      if (x !== '.') {
        const statItem = stagedStats.get(relPath);
        staged.push({
          path: relPath,
          absPath,
          ...(origPath && { origPath }),
          status: mapPorcelainStatusChar(x),
          staged: true,
          additions: statItem?.additions ?? 0,
          deletions: statItem?.deletions ?? 0,
          binary: statItem?.binary ?? false,
        });
      }
      if (y !== '.') {
        const statItem = unstagedStats.get(relPath);
        unstaged.push({
          path: relPath,
          absPath,
          ...(origPath && { origPath }),
          status: mapPorcelainStatusChar(y),
          staged: false,
          additions: statItem?.additions ?? 0,
          deletions: statItem?.deletions ?? 0,
          binary: statItem?.binary ?? false,
        });
      }
      continue;
    }

    if (entry.startsWith('u ')) {
      const fields = splitFirstNSpaces(entry, 10);
      const relPath = fields[10];
      if (!relPath) continue;
      const absPath = join(repoRoot, relPath);
      const statItem = unstagedStats.get(relPath);
      unstaged.push({
        path: relPath,
        absPath,
        status: 'U',
        staged: false,
        additions: statItem?.additions ?? 0,
        deletions: statItem?.deletions ?? 0,
        binary: statItem?.binary ?? false,
      });
      continue;
    }

    if (entry.startsWith('? ')) {
      const relPath = entry.slice(2);
      if (!relPath) continue;
      const absPath = join(repoRoot, relPath);
      unstaged.push({
        path: relPath,
        absPath,
        status: '?',
        staged: false,
        additions: 0,
        deletions: 0,
        binary: false,
      });
    }
  }

  // Enrich untracked files with line counts (capped cleanly so large repos stay fast).
  const untrackedEntries = unstaged.filter((item) => item.status === '?').slice(0, 64);
  await Promise.all(
    untrackedEntries.map(async (item) => {
      const stats = await inspectUntrackedFileStats(item.absPath);
      item.additions = stats.additions;
      item.binary = stats.binary;
    }),
  );

  staged.sort((a, b) => a.path.localeCompare(b.path));
  unstaged.sort((a, b) => a.path.localeCompare(b.path));

  let stagedAdditions = 0;
  let stagedDeletions = 0;
  for (const item of staged) {
    stagedAdditions += item.additions;
    stagedDeletions += item.deletions;
  }
  let unstagedAdditions = 0;
  let unstagedDeletions = 0;
  for (const item of unstaged) {
    unstagedAdditions += item.additions;
    unstagedDeletions += item.deletions;
  }

  return {
    isGitRepo: true,
    deviceId,
    cwd,
    repoRoot,
    ...(branch && { branch }),
    ...(headOid && { headOid }),
    detached,
    unborn,
    ...(upstream && { upstream }),
    ahead,
    behind,
    staged,
    unstaged,
    totals: {
      stagedFiles: staged.length,
      unstagedFiles: unstaged.length,
      stagedAdditions,
      stagedDeletions,
      unstagedAdditions,
      unstagedDeletions,
    },
  };
}

function summarizeRawDiff(rawDiff: string): {
  totalBytes: number;
  totalLines: number;
  additions: number;
  deletions: number;
  binary: boolean;
} {
  const totalBytes = Buffer.byteLength(rawDiff, 'utf8');
  if (!rawDiff) {
    return { totalBytes: 0, totalLines: 0, additions: 0, deletions: 0, binary: false };
  }
  const lines = rawDiff.split('\n');
  let additions = 0;
  let deletions = 0;
  let binary = false;
  for (const line of lines) {
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      binary = true;
    } else if (line.startsWith('+') && !line.startsWith('+++ ')) {
      additions++;
    } else if (line.startsWith('-') && !line.startsWith('--- ')) {
      deletions++;
    }
  }
  return {
    totalBytes,
    totalLines: lines.length,
    additions,
    deletions,
    binary,
  };
}

function buildTruncatedPreview(rawDiff: string): string {
  const lines = rawDiff.split('\n');
  const out: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    if (out.length >= gitLimits.truncatedPreviewLines) break;
    const nextBytes = bytes + Buffer.byteLength(line, 'utf8') + 1;
    if (nextBytes > gitLimits.truncatedPreviewBytes && out.length > 0) break;
    out.push(line);
    bytes = nextBytes;
  }
  return out.join('\n') + (out.length > 0 ? '\n' : '');
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

async function synthesizeUntrackedDiff(
  relPath: string,
  absPath: string,
  effectiveMaxBytes: number,
  full: boolean,
): Promise<{
  diff: string;
  binary: boolean;
  totalBytes: number;
  totalLines: number;
  additions: number;
  deletions: number;
  truncated: boolean;
  truncatedReason?: string;
  canExpand: boolean;
}> {
  const st = await lstat(absPath);
  if (st.isSymbolicLink()) {
    const linkTarget = await readlink(absPath);
    const diff = [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 120000',
      '--- /dev/null',
      `+++ b/${relPath}`,
      '@@ -0,0 +1 @@',
      `+${linkTarget}`,
      '',
    ].join('\n');
    return {
      diff,
      binary: false,
      totalBytes: Buffer.byteLength(diff, 'utf8'),
      totalLines: 6,
      additions: 1,
      deletions: 0,
      truncated: false,
      canExpand: false,
    };
  }
  if (!st.isFile()) {
    return {
      diff: '',
      binary: false,
      totalBytes: 0,
      totalLines: 0,
      additions: 0,
      deletions: 0,
      truncated: false,
      canExpand: false,
    };
  }

  const hardCap = full ? gitLimits.maxFullDiffBytes : effectiveMaxBytes;
  const readCap = Math.min(st.size, Math.max(hardCap, gitLimits.truncatedPreviewBytes) + 1);
  const fh = await open(absPath, 'r');
  let slice: Buffer;
  try {
    const buf = Buffer.allocUnsafe(readCap);
    const { bytesRead } = await fh.read(buf, 0, readCap, 0);
    slice = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }

  const probeEnd = Math.min(slice.length, 8192);
  if (slice.subarray(0, probeEnd).includes(0)) {
    const binDiff = `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`;
    return {
      diff: binDiff,
      binary: true,
      totalBytes: st.size,
      totalLines: 3,
      additions: 0,
      deletions: 0,
      truncated: false,
      canExpand: false,
    };
  }

  const isOversized = st.size > hardCap;
  const text = slice.toString('utf8');
  const rawLines = text.length === 0 ? [] : text.replace(/\r\n/g, '\n').split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const headerLines = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${Math.max(rawLines.length, 1)} @@`,
  ];
  const fullDiffText =
    headerLines.join('\n') +
    '\n' +
    rawLines.map((line) => '+' + line).join('\n') +
    (rawLines.length > 0 ? '\n' : '');

  if (isOversized) {
    const preview = buildTruncatedPreview(fullDiffText);
    return {
      diff: preview,
      binary: false,
      totalBytes: st.size,
      totalLines: rawLines.length,
      additions: rawLines.length,
      deletions: 0,
      truncated: true,
      truncatedReason: `未跟踪文件大小 ${formatByteSize(st.size)} 超过阈值 ${formatByteSize(hardCap)}，已截断预览。`,
      canExpand: !full && st.size <= gitLimits.maxFullDiffBytes,
    };
  }

  return {
    diff: fullDiffText,
    binary: false,
    totalBytes: Buffer.byteLength(fullDiffText, 'utf8'),
    totalLines: rawLines.length + headerLines.length,
    additions: rawLines.length,
    deletions: 0,
    truncated: false,
    canExpand: false,
  };
}

export async function runGitDiff(
  deviceId: string,
  params: GitNodeDiffParams,
  signal?: AbortSignal,
  defaultMaxBytes = gitLimits.defaultMaxDiffBytes,
): Promise<GitDiffResult> {
  const { cwd, repoRoot } = await requireRepoRoot(params.cwd, signal);
  const staged = params.staged === true;
  const full = params.full === true;
  const requestedLimit =
    typeof params.maxBytes === 'number' && Number.isFinite(params.maxBytes) && params.maxBytes > 0
      ? Math.min(Math.floor(params.maxBytes), gitLimits.maxFullDiffBytes)
      : defaultMaxBytes;
  const effectiveMaxBytes = full ? gitLimits.maxFullDiffBytes : requestedLimit;

  let normalizedFile: { relPath: string; absPath: string } | undefined;
  if (params.file !== undefined && params.file !== '') {
    normalizedFile = await normalizeRepoRelativePath(repoRoot, params.file);
  }

  let commitHash: string | undefined;
  if (params.commit !== undefined && params.commit !== '') {
    const trimmed = params.commit.trim();
    if (!COMMIT_HASH_PATTERN.test(trimmed)) {
      throw new PierError('invalid_commit', '提交哈希格式无效。', 400);
    }
    commitHash = trimmed;
  }

  let args: string[];
  if (commitHash) {
    args = ['show', '--format=', '--patch', '--no-ext-diff', '--no-color', '-U3', commitHash];
    if (normalizedFile) args.push('--', normalizedFile.relPath);
  } else {
    args = ['diff', '--no-ext-diff', '--no-color', '-U3'];
    if (staged) args.push('--cached');
    if (normalizedFile) args.push('--', normalizedFile.relPath);
  }

  const res = await execGit(repoRoot, args, {
    signal,
    maxBuffer: DEFAULT_MAX_BUFFER,
  });

  if (res.maxBufferExceeded) {
    const preview = buildTruncatedPreview(res.stdout.toString('utf8'));
    const stats = summarizeRawDiff(preview);
    return {
      deviceId,
      cwd,
      repoRoot,
      ...(normalizedFile && { file: normalizedFile.relPath, absPath: normalizedFile.absPath }),
      staged,
      ...(commitHash && { commit: commitHash }),
      binary: stats.binary,
      diff: preview,
      totalBytes: DEFAULT_MAX_BUFFER,
      totalLines: stats.totalLines,
      additions: stats.additions,
      deletions: stats.deletions,
      truncated: true,
      truncatedReason: `Diff 体积超过安全上限（${formatByteSize(DEFAULT_MAX_BUFFER)}），已截断预览。`,
      canExpand: false,
    };
  }

  if (res.code !== 0) {
    throw new PierError(
      'git_diff_failed',
      res.stderr.trim() || '读取 Git Diff 失败。',
      commitHash ? 404 : 400,
    );
  }

  const rawDiff = res.stdout.toString('utf8');

  // If inspecting a single unstaged file with empty tracked diff, check if it is an untracked file.
  if (!rawDiff && normalizedFile && !staged && !commitHash) {
    const lsRes = await execGit(
      repoRoot,
      ['ls-files', '--others', '--exclude-standard', '--', normalizedFile.relPath],
      { signal },
    );
    if (lsRes.code === 0 && lsRes.stdout.toString('utf8').trim() !== '') {
      const synthetic = await synthesizeUntrackedDiff(
        normalizedFile.relPath,
        normalizedFile.absPath,
        effectiveMaxBytes,
        full,
      );
      return {
        deviceId,
        cwd,
        repoRoot,
        file: normalizedFile.relPath,
        absPath: normalizedFile.absPath,
        staged: false,
        untracked: true,
        ...synthetic,
      };
    }
  }

  const stats = summarizeRawDiff(rawDiff);
  if (stats.totalBytes > effectiveMaxBytes) {
    const preview = buildTruncatedPreview(rawDiff);
    return {
      deviceId,
      cwd,
      repoRoot,
      ...(normalizedFile && { file: normalizedFile.relPath, absPath: normalizedFile.absPath }),
      staged,
      ...(commitHash && { commit: commitHash }),
      binary: stats.binary,
      diff: preview,
      totalBytes: stats.totalBytes,
      totalLines: stats.totalLines,
      additions: stats.additions,
      deletions: stats.deletions,
      truncated: true,
      truncatedReason: `Diff 体积 ${formatByteSize(stats.totalBytes)} 超过 ${formatByteSize(effectiveMaxBytes)}，已自动截断以保护渲染性能。`,
      canExpand: !full && stats.totalBytes <= gitLimits.maxFullDiffBytes,
    };
  }

  return {
    deviceId,
    cwd,
    repoRoot,
    ...(normalizedFile && { file: normalizedFile.relPath, absPath: normalizedFile.absPath }),
    staged,
    ...(commitHash && { commit: commitHash }),
    binary: stats.binary,
    diff: rawDiff,
    totalBytes: stats.totalBytes,
    totalLines: stats.totalLines,
    additions: stats.additions,
    deletions: stats.deletions,
    truncated: false,
    canExpand: false,
  };
}

async function normalizePathsList(
  repoRoot: string,
  paths: readonly string[] | undefined,
): Promise<string[]> {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new PierError('invalid_request', '必须至少提供一个文件路径或指定 all: true。', 400);
  }
  if (paths.length > gitLimits.maxPathsPerRequest) {
    throw new PierError(
      'invalid_request',
      `单次最多操作 ${gitLimits.maxPathsPerRequest} 个文件。`,
      400,
    );
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const { relPath } = await normalizeRepoRelativePath(repoRoot, raw);
    if (!seen.has(relPath)) {
      seen.add(relPath);
      normalized.push(relPath);
    }
  }
  return normalized;
}

export async function runGitStage(
  deviceId: string,
  params: GitNodeStageParams,
  signal?: AbortSignal,
): Promise<GitStageResult> {
  const { cwd, repoRoot } = await requireRepoRoot(params.cwd, signal);
  const all = params.all === true;
  let paths: string[] = [];
  let args: string[];
  if (all) {
    args = ['add', '-A'];
  } else {
    paths = await normalizePathsList(repoRoot, params.paths);
    args = ['add', '--', ...paths];
  }
  const res = await execGit(repoRoot, args, { signal });
  if (res.code !== 0) {
    throw new PierError('git_stage_failed', res.stderr.trim() || '暂存文件失败。', 400);
  }
  const status = await runGitStatus(deviceId, { cwd }, signal);
  return { deviceId, repoRoot, paths, all, status };
}

export async function runGitUnstage(
  deviceId: string,
  params: GitNodeStageParams,
  signal?: AbortSignal,
): Promise<GitStageResult> {
  const { cwd, repoRoot } = await requireRepoRoot(params.cwd, signal);
  const all = params.all === true;
  let paths: string[] = [];
  if (!all) {
    paths = await normalizePathsList(repoRoot, params.paths);
  }

  const headCheck = await execGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { signal });
  const hasHead = headCheck.code === 0;

  let args: string[];
  if (hasHead) {
    args = all ? ['reset', '-q', 'HEAD'] : ['reset', '-q', 'HEAD', '--', ...paths];
  } else {
    args = all
      ? ['rm', '-r', '--cached', '--ignore-unmatch', '--', '.']
      : ['rm', '--cached', '--ignore-unmatch', '--', ...paths];
  }

  const res = await execGit(repoRoot, args, { signal });
  if (res.code !== 0) {
    throw new PierError('git_unstage_failed', res.stderr.trim() || '取消暂存失败。', 400);
  }
  const status = await runGitStatus(deviceId, { cwd }, signal);
  return { deviceId, repoRoot, paths, all, status };
}

function parseLogOutput(stdout: string): GitCommitSummary[] {
  const commits: GitCommitSummary[] = [];
  const records = stdout.split('\x1e');
  for (const raw of records) {
    const trimmed = raw.replace(/^[\r\n]+|[\r\n]+$/g, '');
    if (!trimmed) continue;
    const fields = trimmed.split('\x1f');
    if (fields.length < 6) continue;
    const [hash, shortHash, authorName, authorEmail, date, subject, rawRefs = ''] = fields;
    if (!hash) continue;
    const refs = rawRefs
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    commits.push({
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      authorName: authorName || '',
      authorEmail: authorEmail || '',
      date: date || '',
      subject: subject || '',
      refs,
    });
  }
  return commits;
}

export async function runGitCommit(
  deviceId: string,
  params: GitNodeCommitParams,
  signal?: AbortSignal,
): Promise<GitCommitResult> {
  const { cwd, repoRoot } = await requireRepoRoot(params.cwd, signal);
  if (typeof params.message !== 'string' || params.message.includes('\0')) {
    throw new PierError('invalid_commit_message', '提交说明格式无效。', 400);
  }
  const message = params.message.trim();
  if (!message) {
    throw new PierError('invalid_commit_message', '提交说明不能为空。', 400);
  }
  if (message.length > gitLimits.maxCommitMessageChars) {
    throw new PierError(
      'invalid_commit_message',
      `提交说明不能超过 ${gitLimits.maxCommitMessageChars} 个字符。`,
      400,
    );
  }

  // Strictly commit ONLY staged changes; reject cleanly when the staging area is empty.
  const stagedCheck = await execGit(repoRoot, ['diff', '--cached', '--name-only'], { signal });
  if (stagedCheck.code !== 0 || stagedCheck.stdout.toString('utf8').trim() === '') {
    throw new PierError('git_nothing_to_commit', '暂存区为空，请先暂存需要提交的变更。', 400);
  }

  // Never auto-push and never use `-a` / `--amend`.
  const commitRes = await execGit(repoRoot, ['commit', '-m', message], { signal });
  if (commitRes.code !== 0) {
    const detail = commitRes.stderr.trim() || commitRes.stdout.toString('utf8').trim();
    throw new PierError('git_commit_failed', detail || '本地提交失败。', 400);
  }

  const headLogRes = await execGit(
    repoRoot,
    ['log', '-n', '1', '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D%x1e'],
    { signal },
  );
  const [commit] = parseLogOutput(headLogRes.stdout.toString('utf8'));
  if (!commit) {
    throw new PierError('git_commit_failed', '提交完成但读取最新提交信息失败。', 500);
  }

  const status = await runGitStatus(deviceId, { cwd }, signal);
  return { deviceId, repoRoot, commit, status };
}

export async function runGitLog(
  deviceId: string,
  params: GitNodeLogParams,
  signal?: AbortSignal,
): Promise<GitLogResult> {
  const { cwd, repoRoot } = await requireRepoRoot(params.cwd, signal);
  const rawLimit = params.limit ?? gitLimits.defaultLogLimit;
  const limit = Math.max(
    1,
    Math.min(
      gitLimits.maxLogLimit,
      Number.isFinite(rawLimit) ? Math.floor(rawLimit) : gitLimits.defaultLogLimit,
    ),
  );

  // Unborn branch (no commits yet) returns empty history gracefully.
  const headCheck = await execGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { signal });
  if (headCheck.code !== 0) {
    return { deviceId, cwd, repoRoot, commits: [] };
  }

  const res = await execGit(
    repoRoot,
    ['log', '-n', String(limit), '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D%x1e'],
    { signal },
  );
  if (res.code !== 0) {
    throw new PierError('git_log_failed', res.stderr.trim() || '读取提交历史失败。', 400);
  }
  return {
    deviceId,
    cwd,
    repoRoot,
    commits: parseLogOutput(res.stdout.toString('utf8')),
  };
}
