import { execFile } from 'node:child_process';

export const SWITCH_GIT_TIMEOUT_MS = 2_000;
const GIT_MAX_BUFFER_BYTES = 128 * 1024;
const MAX_STATUS_LINES = 30;
const MAX_STATUS_CHARS = 1_000;
const MAX_DIFF_STAT_LINES = 30;
const MAX_DIFF_STAT_CHARS = 1_000;
const MAX_COMMIT_CHARS = 200;

export interface SwitchGitBreakpoint {
  latestCommit?: string;
  statusShort?: string;
  diffStat?: string;
}

export type SwitchGitRunner = (
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<string>;

export interface CollectSwitchGitBreakpointOptions {
  timeoutMs?: number;
  runGit?: SwitchGitRunner;
  onSkip?: (reason: string) => void;
}

function defaultRunGit(cwd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['--no-optional-locks', '-C', cwd, ...args],
      {
        timeout: Math.max(1, Math.floor(timeoutMs)),
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function truncateBoundedText(raw: string, maxLines: number, maxChars: number): string | undefined {
  const normalized = raw.replace(/\r\n/g, '\n').trimEnd();
  if (!normalized.trim()) return undefined;
  const lines = normalized.split('\n');
  let truncated = false;
  let selected = lines;
  if (lines.length > maxLines) {
    selected = lines.slice(0, maxLines);
    truncated = true;
  }
  let joined = selected.join('\n');
  if (joined.length > maxChars) {
    joined = joined.slice(0, maxChars).trimEnd();
    truncated = true;
  }
  return truncated ? `${joined}\n...(已截断)` : joined;
}

function truncateSingleLine(raw: string, maxChars: number): string | undefined {
  const line = raw.replace(/\r\n/g, '\n').split('\n')[0]?.trim();
  if (!line) return undefined;
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars - 3)}...`;
}

function classifyGitSkipReason(error: unknown): string {
  if (error && typeof error === 'object') {
    const rec = error as { killed?: unknown; signal?: unknown; code?: unknown };
    if (rec.killed === true || rec.signal === 'SIGTERM' || rec.code === 'ETIMEDOUT') {
      return 'timeout';
    }
    if (rec.code === 'ENOENT') return 'git_unavailable';
  }
  return 'not_git_repo';
}

/**
 * Collect a strictly read-only, bounded, timeout-protected Git workspace
 * breakpoint (`status --short`, `diff --stat`, latest commit SHA/title) for a
 * cross-runtime fork/switch. Returns `undefined` without throwing for non-Git
 * directories, missing binaries, or timeouts.
 */
export async function collectSwitchGitBreakpoint(
  cwd: string | undefined,
  options: CollectSwitchGitBreakpointOptions = {},
): Promise<SwitchGitBreakpoint | undefined> {
  const targetCwd = cwd?.trim();
  if (!targetCwd) return undefined;

  const budgetMs = Math.max(
    50,
    Math.min(SWITCH_GIT_TIMEOUT_MS, options.timeoutMs ?? SWITCH_GIT_TIMEOUT_MS),
  );
  const deadline = Date.now() + budgetMs;
  const runGit = options.runGit ?? defaultRunGit;
  const remainingMs = () => deadline - Date.now();

  try {
    const inside = await runGit(targetCwd, ['rev-parse', '--is-inside-work-tree'], remainingMs());
    if (inside.trim() !== 'true') {
      options.onSkip?.('not_git_worktree');
      return undefined;
    }
  } catch (error) {
    options.onSkip?.(classifyGitSkipReason(error));
    return undefined;
  }

  const timeLeft = remainingMs();
  if (timeLeft <= 20) {
    options.onSkip?.('timeout');
    return undefined;
  }

  const runOptional = async (args: readonly string[]): Promise<string | undefined> => {
    const left = remainingMs();
    if (left <= 10) return undefined;
    try {
      return await runGit(targetCwd, args, left);
    } catch (error) {
      options.onSkip?.(`${args[0] ?? 'git'}:${classifyGitSkipReason(error)}`);
      return undefined;
    }
  };

  const [statusRaw, diffHeadRaw, logRaw] = await Promise.all([
    runOptional(['status', '--short']),
    runOptional(['diff', '--stat', 'HEAD']),
    runOptional(['log', '-n', '1', '--format=%h %s']),
  ]);

  let diffRaw = diffHeadRaw;
  if (diffRaw === undefined && remainingMs() > 30) {
    // Fallback for repositories with an unborn HEAD (zero commits yet).
    diffRaw = await runOptional(['diff', '--stat']);
  }

  const latestCommit = logRaw ? truncateSingleLine(logRaw, MAX_COMMIT_CHARS) : undefined;
  const statusShort = statusRaw
    ? truncateBoundedText(statusRaw, MAX_STATUS_LINES, MAX_STATUS_CHARS)
    : undefined;
  const diffStat = diffRaw
    ? truncateBoundedText(diffRaw, MAX_DIFF_STAT_LINES, MAX_DIFF_STAT_CHARS)
    : undefined;

  if (!latestCommit && !statusShort && !diffStat) return undefined;
  return {
    ...(latestCommit && { latestCommit }),
    ...(statusShort && { statusShort }),
    ...(diffStat && { diffStat }),
  };
}

export function formatSwitchGitBreakpoint(
  breakpoint: SwitchGitBreakpoint | undefined,
): string | undefined {
  if (!breakpoint) return undefined;
  const sections: string[] = [];
  if (breakpoint.latestCommit) {
    sections.push(`- 最近提交：${breakpoint.latestCommit}`);
  }
  if (breakpoint.statusShort) {
    sections.push(`- 未提交状态（git status --short）：\n${breakpoint.statusShort}`);
  }
  if (breakpoint.diffStat) {
    sections.push(`- 变更统计（git diff --stat）：\n${breakpoint.diffStat}`);
  }
  if (sections.length === 0) return undefined;
  return `工作区 Git 断点：\n${sections.join('\n')}`;
}
