export const gitLimits = {
  /** Default single-file or aggregate diff byte ceiling before returning a safe truncated preview. */
  defaultMaxDiffBytes: 256 * 1024,
  /** Hard byte ceiling even when a user explicitly requests full diff expansion. */
  maxFullDiffBytes: 2 * 1024 * 1024,
  /** Safe preview cap returned when a diff exceeds `defaultMaxDiffBytes`. */
  truncatedPreviewBytes: 24 * 1024,
  /** Maximum preview lines shown when a diff is truncated. */
  truncatedPreviewLines: 220,
  /** Maximum untracked file bytes read to synthesize a unified diff preview. */
  maxUntrackedDiffBytes: 512 * 1024,
  /** Maximum commit message length in characters. */
  maxCommitMessageChars: 16_384,
  /** Maximum number of file paths allowed in a single stage/unstage request. */
  maxPathsPerRequest: 500,
  /** Default commit history entry count for REST API / UI. */
  defaultLogLimit: 20,
  /** Default commit history entry count for CLI (`pier git log`). */
  defaultCliLogLimit: 10,
  /** Maximum commit history entries per query. */
  maxLogLimit: 100,
  /** Maximum characters of diff hunk included when formatting a Composer review comment. */
  maxReviewSnippetChars: 8_000,
} as const;

export type GitChangeStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '?';

export interface GitFileChange {
  /** Repository-relative POSIX path. */
  path: string;
  /** Canonical absolute path on the device hosting the repository. */
  absPath: string;
  /** Previous repository-relative path for renames or copies. */
  origPath?: string;
  /** Git status code: Modified, Added, Deleted, Renamed, Copied, Unmerged, or Untracked (`?`). */
  status: GitChangeStatus;
  /** Whether this entry belongs to the staged index (`true`) or working tree (`false`). */
  staged: boolean;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface GitStatusTotals {
  stagedFiles: number;
  unstagedFiles: number;
  stagedAdditions: number;
  stagedDeletions: number;
  unstagedAdditions: number;
  unstagedDeletions: number;
}

export interface GitStatusResult {
  isGitRepo: boolean;
  deviceId: string;
  cwd: string;
  repoRoot?: string;
  branch?: string;
  headOid?: string;
  detached?: boolean;
  unborn?: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  totals: GitStatusTotals;
  /** Populated by the Hub REST route according to the caller's session `reply` permission. */
  canWrite?: boolean;
}

export interface GitDiffResult {
  deviceId: string;
  cwd: string;
  repoRoot: string;
  file?: string;
  absPath?: string;
  staged: boolean;
  commit?: string;
  untracked?: boolean;
  binary: boolean;
  diff: string;
  totalBytes: number;
  totalLines: number;
  additions: number;
  deletions: number;
  truncated: boolean;
  truncatedReason?: string;
  canExpand: boolean;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  authorName: string;
  authorEmail: string;
  date: string;
  subject: string;
  refs: string[];
}

export interface GitLogResult {
  deviceId: string;
  cwd: string;
  repoRoot: string;
  commits: GitCommitSummary[];
}

export interface GitStageResult {
  deviceId: string;
  repoRoot: string;
  paths: string[];
  all: boolean;
  status: GitStatusResult;
}

export interface GitCommitResult {
  deviceId: string;
  repoRoot: string;
  commit: GitCommitSummary;
  status: GitStatusResult;
}

export interface GitNodeStatusParams {
  cwd: string;
}

export interface GitNodeDiffParams {
  cwd: string;
  file?: string;
  staged?: boolean;
  commit?: string;
  full?: boolean;
  maxBytes?: number;
}

export interface GitNodeStageParams {
  cwd: string;
  paths?: string[];
  all?: boolean;
}

export interface GitNodeCommitParams {
  cwd: string;
  message: string;
}

export interface GitNodeLogParams {
  cwd: string;
  limit?: number;
}

export interface GitStageRequestBody {
  sessionId: string;
  paths?: string[];
  all?: boolean;
}

export interface GitCommitRequestBody {
  sessionId: string;
  message: string;
}

export interface GitPluginOptions {
  /** Default single-file diff byte threshold before truncation (default 256 KiB). */
  maxDiffBytes?: number;
  /** RPC timeout in milliseconds when calling local or remote device Git methods (default 30_000). */
  rpcTimeoutMs?: number;
}

export type ParsedDiffLineKind = 'context' | 'add' | 'del' | 'meta';

export interface ParsedDiffLine {
  kind: ParsedDiffLineKind;
  content: string;
  raw: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface ParsedDiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: ParsedDiffLine[];
}

export interface ParsedDiffFile {
  header: string;
  oldPath: string;
  newPath: string;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: ParsedDiffHunk[];
}

const hunkHeaderPattern = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

/** Parse standard Git unified diff output into structured files, hunks, and dual-numbered lines. */
export function parseUnifiedDiff(raw: string): ParsedDiffFile[] {
  if (!raw || !raw.trim()) return [];
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const files: ParsedDiffFile[] = [];
  let currentFile: ParsedDiffFile | null = null;
  let currentHunk: ParsedDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const ensureFile = (header = '') => {
    if (!currentFile) {
      currentFile = {
        header,
        oldPath: '',
        newPath: '',
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      currentHunk = null;
      currentFile = {
        header: line,
        oldPath: '',
        newPath: '',
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (match) {
        currentFile.oldPath = match[1];
        currentFile.newPath = match[2];
      }
      files.push(currentFile);
      continue;
    }

    if (line.startsWith('--- ')) {
      const file = ensureFile();
      const target = line.slice(4).trim();
      file.oldPath = target.startsWith('a/') ? target.slice(2) : target;
      continue;
    }

    if (line.startsWith('+++ ')) {
      const file = ensureFile();
      const target = line.slice(4).trim();
      file.newPath = target.startsWith('b/') ? target.slice(2) : target;
      continue;
    }

    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      const file = ensureFile();
      file.binary = true;
      continue;
    }

    const hunkMatch = hunkHeaderPattern.exec(line);
    if (hunkMatch) {
      const file = ensureFile();
      oldLine = Number.parseInt(hunkMatch[1], 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      newLine = Number.parseInt(hunkMatch[3], 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      currentHunk = {
        header: line,
        oldStart: oldLine,
        oldCount,
        newStart: newLine,
        newCount,
        lines: [],
      };
      file.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) continue;

    if (line.startsWith('+')) {
      currentHunk.lines.push({
        kind: 'add',
        content: line.slice(1),
        raw: line,
        oldLine: null,
        newLine: newLine++,
      });
      if (currentFile) currentFile.additions++;
    } else if (line.startsWith('-')) {
      currentHunk.lines.push({
        kind: 'del',
        content: line.slice(1),
        raw: line,
        oldLine: oldLine++,
        newLine: null,
      });
      if (currentFile) currentFile.deletions++;
    } else if (line.startsWith('\\')) {
      currentHunk.lines.push({
        kind: 'meta',
        content: line,
        raw: line,
        oldLine: null,
        newLine: null,
      });
    } else {
      currentHunk.lines.push({
        kind: 'context',
        content: line.startsWith(' ') ? line.slice(1) : line,
        raw: line.startsWith(' ') ? line : ' ' + line,
        oldLine: oldLine++,
        newLine: newLine++,
      });
    }
  }

  return files;
}

/** Build a standards-compliant `file://` URI with optional `#L<start>` / `#L<start>-L<end>` anchor. */
export function buildFileUri(
  absPath: string,
  startLine?: number | null,
  endLine?: number | null,
): string {
  const normalized = absPath.replace(/\\/g, '/');
  let encodedPath: string;
  if (/^[A-Za-z]:\//.test(normalized)) {
    const drive = normalized.slice(0, 2);
    const rest = normalized
      .slice(3)
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    encodedPath = `/${drive}/${rest}`;
  } else {
    const leadingSlash = normalized.startsWith('/');
    const segments = normalized
      .split('/')
      .filter((seg, idx) => !(idx === 0 && seg === ''))
      .map((seg) => encodeURIComponent(seg));
    encodedPath = (leadingSlash ? '/' : '/') + segments.join('/');
  }
  let anchor = '';
  if (typeof startLine === 'number' && Number.isInteger(startLine) && startLine > 0) {
    anchor =
      typeof endLine === 'number' && Number.isInteger(endLine) && endLine > startLine
        ? `#L${startLine}-L${endLine}`
        : `#L${startLine}`;
  }
  return `file://${encodedPath}${anchor}`;
}

function clampSnippet(text: string, maxChars = gitLimits.maxReviewSnippetChars): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars).replace(/\n[^\n]*$/, '') + '\n... (diff truncated for draft)';
}

export interface ReviewCommentFormatInput {
  relPath: string;
  absPath: string;
  comment: string;
  lineNumber?: number | null;
  endLineNumber?: number | null;
  hunkHeader?: string;
  diffSnippet?: string;
  locale?: 'zh' | 'en';
}

/** Format a line-level or file-level Git review note as Markdown for Composer draft insertion. */
export function formatGitReviewMarkdown(input: ReviewCommentFormatInput): string {
  const isEn = input.locale === 'en';
  const lineSuffix =
    typeof input.lineNumber === 'number' && input.lineNumber > 0
      ? typeof input.endLineNumber === 'number' && input.endLineNumber > input.lineNumber
        ? `#L${input.lineNumber}-L${input.endLineNumber}`
        : `#L${input.lineNumber}`
      : '';
  const linkLabel = `${input.relPath}${lineSuffix}`;
  const linkUri = buildFileUri(input.absPath, input.lineNumber, input.endLineNumber);
  const trimmedComment = input.comment.trim();
  const heading = isEn
    ? `Git review note for [${linkLabel}](${linkUri}):`
    : `关于 [${linkLabel}](${linkUri}) 的评审意见：`;

  const parts: string[] = [heading];
  if (trimmedComment) {
    parts.push(
      trimmedComment
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n'),
    );
  }

  const snippetLines: string[] = [];
  if (input.hunkHeader?.trim()) snippetLines.push(input.hunkHeader.trim());
  if (input.diffSnippet?.trim()) snippetLines.push(input.diffSnippet.trimEnd());
  if (snippetLines.length > 0) {
    const fenced = clampSnippet(snippetLines.join('\n'));
    parts.push(['```diff', fenced, '```'].join('\n'));
  }

  return parts.join('\n\n');
}
