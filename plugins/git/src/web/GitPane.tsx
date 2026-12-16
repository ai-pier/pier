import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PierSidePaneContext } from '@ai-pier/core/plugin';
import {
  formatGitReviewMarkdown,
  parseUnifiedDiff,
  type GitChangeStatus,
  type GitCommitResult,
  type GitCommitSummary,
  type GitDiffResult,
  type GitFileChange,
  type GitLogResult,
  type GitStageResult,
  type GitStatusResult,
  type ParsedDiffHunk,
  type ParsedDiffLine,
} from '../model.ts';

type ActiveTab = 'changes' | 'history';
type MobileView = 'list' | 'diff';

interface SelectedTarget {
  kind: 'file';
  file: GitFileChange;
}

interface SelectedCommitTarget {
  kind: 'commit';
  commit: GitCommitSummary;
}

type DiffSelection = SelectedTarget | SelectedCommitTarget | null;

interface ReviewDraftTarget {
  mode: 'file' | 'line';
  relPath: string;
  absPath: string;
  lineNumber: number | null;
  hunkIndex?: number;
  lineIndex?: number;
  hunkHeader?: string;
  diffSnippet: string;
}

function splitFilePath(relPath: string): { name: string; dir: string } {
  const slash = relPath.lastIndexOf('/');
  if (slash === -1) return { name: relPath, dir: '' };
  return { name: relPath.slice(slash + 1), dir: relPath.slice(0, slash) };
}

function statusBadgeLabel(status: GitChangeStatus): string {
  return status;
}

function statusToneClass(status: GitChangeStatus): string {
  switch (status) {
    case 'A':
    case '?':
      return 'is-add';
    case 'D':
      return 'is-del';
    case 'R':
    case 'C':
      return 'is-rename';
    case 'U':
      return 'is-conflict';
    default:
      return 'is-mod';
  }
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg) return msg;
  }
  return fallback;
}

function formatCommitDate(iso: string, isEn: boolean): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso.slice(0, 10);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return isEn ? 'just now' : '刚刚';
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return isEn ? `${mins}m ago` : `${mins} 分钟前`;
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return isEn ? `${hrs}h ago` : `${hrs} 小时前`;
  }
  const d = new Date(ts);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

function extractHunkWindow(hunk: ParsedDiffHunk, centerIndex: number): string {
  if (hunk.lines.length <= 28) {
    return hunk.lines.map((line) => line.raw).join('\n');
  }
  const start = Math.max(0, centerIndex - 8);
  const end = Math.min(hunk.lines.length, centerIndex + 9);
  return hunk.lines
    .slice(start, end)
    .map((line) => line.raw)
    .join('\n');
}

function pickInitialSelection(status: GitStatusResult, prev: DiffSelection): DiffSelection {
  if (prev?.kind === 'file') {
    const pool = prev.file.staged ? status.staged : status.unstaged;
    const exact = pool.find((item) => item.path === prev.file.path);
    if (exact) return { kind: 'file', file: exact };
    const otherPool = prev.file.staged ? status.unstaged : status.staged;
    const moved = otherPool.find((item) => item.path === prev.file.path);
    if (moved) return { kind: 'file', file: moved };
  }
  if (status.unstaged.length > 0) return { kind: 'file', file: status.unstaged[0] };
  if (status.staged.length > 0) return { kind: 'file', file: status.staged[0] };
  return null;
}

function BranchIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="6" y1="3" x2="6" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <polyline points="21 3 21 9 15 9" />
    </svg>
  );
}

function CommentCueIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}

export function GitPane({
  ctx,
  onRepoStatus,
}: {
  ctx: PierSidePaneContext;
  onRepoStatus?: (info: { deviceId?: string; cwd?: string; isGitRepo: boolean }) => void;
}) {
  const isEn = ctx.locale === 'en';
  const sessionId = ctx.sessionId;

  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(max-width: 640px)').matches;
  });
  const [activeTab, setActiveTab] = useState<ActiveTab>('changes');
  const [mobileView, setMobileView] = useState<MobileView>('list');

  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState('');

  const [selection, setSelection] = useState<DiffSelection>(null);
  const [diffResult, setDiffResult] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [expandFullDiff, setExpandFullDiff] = useState(false);

  const [commits, setCommits] = useState<GitCommitSummary[]>([]);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState('');

  const [mutating, setMutating] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [commitError, setCommitError] = useState('');

  const [reviewTarget, setReviewTarget] = useState<ReviewDraftTarget | null>(null);
  const [reviewComment, setReviewComment] = useState('');
  const [reviewSubmitting, setReviewSubmitting] = useState(false);

  const [toast, setToast] = useState<string>('');
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusAbortRef = useRef<AbortController | null>(null);
  const diffAbortRef = useRef<AbortController | null>(null);
  const logAbortRef = useRef<AbortController | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement | null>(null);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const onRepoStatusRef = useRef(onRepoStatus);
  onRepoStatusRef.current = onRepoStatus;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast('');
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      statusAbortRef.current?.abort();
      diffAbortRef.current?.abort();
      logAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mql = window.matchMedia('(max-width: 640px)');
    const onChange = () => setIsMobile(mql.matches);
    onChange();
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  const loadLog = useCallback(
    async (targetSessionId: string) => {
      logAbortRef.current?.abort();
      const ctrl = new AbortController();
      logAbortRef.current = ctrl;
      setLogLoading(true);
      setLogError('');
      try {
        const qs = new URLSearchParams({ sessionId: targetSessionId, limit: '25' });
        const data = await ctxRef.current.client.request<GitLogResult>(
          `/api/plugins/git/log?${qs.toString()}`,
          { signal: ctrl.signal },
        );
        if (!ctrl.signal.aborted) {
          setCommits(data.commits);
        }
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setLogError(
            extractErrorMessage(err, isEn ? 'Failed to load commit log' : '读取提交历史失败'),
          );
        }
      } finally {
        if (!ctrl.signal.aborted) setLogLoading(false);
      }
    },
    [isEn],
  );

  const loadStatus = useCallback(
    async (targetSessionId: string, opts: { preserveCommitSelection?: boolean } = {}) => {
      statusAbortRef.current?.abort();
      const ctrl = new AbortController();
      statusAbortRef.current = ctrl;
      setStatusLoading(true);
      setStatusError('');
      try {
        const qs = new URLSearchParams({ sessionId: targetSessionId });
        const data = await ctxRef.current.client.request<GitStatusResult>(
          `/api/plugins/git/status?${qs.toString()}`,
          { signal: ctrl.signal },
        );
        if (ctrl.signal.aborted) return;
        setStatus(data);
        onRepoStatusRef.current?.({
          deviceId: ctxRef.current.deviceId,
          cwd: ctxRef.current.cwd ?? data.cwd,
          isGitRepo: Boolean(data.isGitRepo),
        });
        setSelection((prev) => {
          if (opts.preserveCommitSelection && prev?.kind === 'commit') return prev;
          return pickInitialSelection(data, prev);
        });
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setStatusError(
            extractErrorMessage(err, isEn ? 'Failed to load Git status' : '读取 Git 状态失败'),
          );
        }
      } finally {
        if (!ctrl.signal.aborted) setStatusLoading(false);
      }
    },
    [isEn],
  );

  // Reset and reload when active session changes.
  useEffect(() => {
    setSelection(null);
    setDiffResult(null);
    setDiffError('');
    setExpandFullDiff(false);
    setReviewTarget(null);
    setReviewComment('');
    setCommitError('');
    setCommits([]);
    setMobileView('list');
    if (!sessionId) {
      setStatus(null);
      return;
    }
    void loadStatus(sessionId);
  }, [sessionId, loadStatus]);

  const refreshRef = useRef<() => Promise<void>>(async () => {});
  refreshRef.current = async () => {
    if (!sessionId) return;
    await loadStatus(sessionId, { preserveCommitSelection: activeTab === 'history' });
    if (activeTab === 'history') await loadLog(sessionId);
  };

  // Register pane-scoped refresh command (never depend on mutable ctx object identity).
  useEffect(() => {
    if (!sessionId) return;
    return ctxRef.current.registerCommand({
      id: 'refresh-git-status',
      title: isEn ? 'Refresh Git Diff' : '刷新 Git 状态与 Diff',
      group: 'Git',
      run: () => refreshRef.current(),
    });
  }, [sessionId, isEn]);

  // Load commit log when switching to History tab.
  useEffect(() => {
    if (!sessionId || activeTab !== 'history' || !status?.isGitRepo) return;
    void loadLog(sessionId);
  }, [sessionId, activeTab, status?.isGitRepo, loadLog]);

  // Load diff whenever selection or expandFullDiff changes.
  useEffect(() => {
    diffAbortRef.current?.abort();
    setReviewTarget(null);
    setReviewComment('');
    if (!sessionId || !selection) {
      setDiffResult(null);
      setDiffError('');
      setDiffLoading(false);
      return;
    }
    const ctrl = new AbortController();
    diffAbortRef.current = ctrl;
    setDiffLoading(true);
    setDiffError('');
    const qs = new URLSearchParams({ sessionId });
    if (selection.kind === 'file') {
      qs.set('file', selection.file.path);
      if (selection.file.staged) qs.set('staged', '1');
    } else {
      qs.set('commit', selection.commit.hash);
    }
    if (expandFullDiff) qs.set('full', '1');

    void ctxRef.current.client
      .request<GitDiffResult>(`/api/plugins/git/diff?${qs.toString()}`, { signal: ctrl.signal })
      .then((data) => {
        if (!ctrl.signal.aborted) {
          setDiffResult(data);
        }
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setDiffError(extractErrorMessage(err, isEn ? 'Failed to load diff' : '读取 Diff 失败'));
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setDiffLoading(false);
      });

    return () => ctrl.abort();
  }, [sessionId, selection, expandFullDiff, isEn]);

  useEffect(() => {
    if (reviewTarget && commentInputRef.current) {
      commentInputRef.current.focus();
    }
  }, [reviewTarget]);

  const parsedFiles = useMemo(
    () => (diffResult?.diff ? parseUnifiedDiff(diffResult.diff) : []),
    [diffResult?.diff],
  );

  const canWrite = status?.canWrite !== false;

  const handleRefresh = async () => {
    if (!sessionId) return;
    await loadStatus(sessionId, { preserveCommitSelection: activeTab === 'history' });
    if (activeTab === 'history') {
      await loadLog(sessionId);
    }
  };

  const handleSelectFile = (file: GitFileChange) => {
    setExpandFullDiff(false);
    setSelection({ kind: 'file', file });
    if (isMobile) setMobileView('diff');
  };

  const handleSelectCommit = (commit: GitCommitSummary) => {
    setExpandFullDiff(false);
    setSelection({ kind: 'commit', commit });
    if (isMobile) setMobileView('diff');
  };

  const handleStage = async (paths?: string[], all?: boolean) => {
    if (!sessionId || mutating || !canWrite) return;
    setMutating(true);
    setCommitError('');
    try {
      const res = await ctx.client.request<GitStageResult>('/api/plugins/git/stage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          ...(paths ? { paths } : {}),
          ...(all ? { all: true } : {}),
        }),
      });
      setStatus(res.status);
      setSelection((prev) => pickInitialSelection(res.status, prev));
    } catch (err) {
      setCommitError(extractErrorMessage(err, isEn ? 'Failed to stage files' : '暂存失败'));
    } finally {
      setMutating(false);
    }
  };

  const handleUnstage = async (paths?: string[], all?: boolean) => {
    if (!sessionId || mutating || !canWrite) return;
    setMutating(true);
    setCommitError('');
    try {
      const res = await ctx.client.request<GitStageResult>('/api/plugins/git/unstage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          ...(paths ? { paths } : {}),
          ...(all ? { all: true } : {}),
        }),
      });
      setStatus(res.status);
      setSelection((prev) => pickInitialSelection(res.status, prev));
    } catch (err) {
      setCommitError(extractErrorMessage(err, isEn ? 'Failed to unstage files' : '取消暂存失败'));
    } finally {
      setMutating(false);
    }
  };

  const handleCommit = async () => {
    if (!sessionId || mutating || !canWrite) return;
    const message = commitMessage.trim();
    if (!message || !status || status.staged.length === 0) return;
    setMutating(true);
    setCommitError('');
    try {
      const res = await ctx.client.request<GitCommitResult>('/api/plugins/git/commit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, message }),
      });
      setCommitMessage('');
      setStatus(res.status);
      setSelection((prev) => pickInitialSelection(res.status, prev));
      setCommits((prev) => [res.commit, ...prev.filter((c) => c.hash !== res.commit.hash)]);
      showToast(
        isEn ? `Committed ${res.commit.shortHash} locally` : `已本地提交 ${res.commit.shortHash}`,
      );
    } catch (err) {
      setCommitError(extractErrorMessage(err, isEn ? 'Commit failed' : '提交失败'));
    } finally {
      setMutating(false);
    }
  };

  const openFileReviewBox = () => {
    if (!diffResult) return;
    const relPath =
      selection?.kind === 'file'
        ? selection.file.path
        : parsedFiles[0]?.newPath || parsedFiles[0]?.oldPath || diffResult.commit || 'diff';
    const absPath =
      selection?.kind === 'file'
        ? selection.file.absPath
        : diffResult.absPath || `${diffResult.repoRoot}/${relPath}`;
    const firstHunk = parsedFiles[0]?.hunks[0];
    setReviewTarget({
      mode: 'file',
      relPath,
      absPath,
      lineNumber: firstHunk?.newStart ?? null,
      hunkHeader: firstHunk?.header,
      diffSnippet: diffResult.diff,
    });
    setReviewComment('');
  };

  const openLineReviewBox = (
    filePath: string,
    hunk: ParsedDiffHunk,
    hunkIndex: number,
    line: ParsedDiffLine,
    lineIndex: number,
  ) => {
    if (!diffResult) return;
    const relPath =
      selection?.kind === 'file' ? selection.file.path : filePath || diffResult.file || 'diff';
    const absPath =
      selection?.kind === 'file'
        ? selection.file.absPath
        : diffResult.absPath || `${diffResult.repoRoot}/${relPath}`;
    const lineNumber = line.newLine ?? line.oldLine ?? hunk.newStart ?? null;
    setReviewTarget({
      mode: 'line',
      relPath,
      absPath,
      lineNumber,
      hunkIndex,
      lineIndex,
      hunkHeader: hunk.header,
      diffSnippet: extractHunkWindow(hunk, lineIndex),
    });
    setReviewComment('');
  };

  const submitReviewToComposer = async () => {
    if (!reviewTarget || reviewSubmitting) return;
    setReviewSubmitting(true);
    try {
      const comment =
        reviewComment.trim() ||
        (isEn
          ? 'Please review this change and check for potential issues or improvements.'
          : '请帮我评审这处改动，检查是否存在潜在问题或可优化点。');
      const markdown = formatGitReviewMarkdown({
        relPath: reviewTarget.relPath,
        absPath: reviewTarget.absPath,
        comment,
        lineNumber: reviewTarget.lineNumber,
        hunkHeader: reviewTarget.hunkHeader,
        diffSnippet: reviewTarget.diffSnippet,
        locale: ctx.locale,
      });
      await ctx.appendComposerContext({
        markdown,
        focus: true,
        ...(sessionId && { sessionId }),
      });
      setReviewTarget(null);
      setReviewComment('');
      showToast(
        isEn
          ? 'Added review note to Composer draft (not sent)'
          : '已回填评审批注到草稿框（未自动发送）',
      );
    } catch (err) {
      setDiffError(
        extractErrorMessage(err, isEn ? 'Failed to add note to Composer' : '回填草稿失败'),
      );
    } finally {
      setReviewSubmitting(false);
    }
  };

  const renderCommentBox = () => {
    if (!reviewTarget) return null;
    const refLabel = reviewTarget.lineNumber
      ? `${reviewTarget.relPath}#L${reviewTarget.lineNumber}`
      : reviewTarget.relPath;
    return (
      <div className="pier-git-comment-box" data-testid="git-comment-box">
        <div className="pier-git-comment-head">
          <span className="pier-git-comment-ref" title={reviewTarget.absPath}>
            {refLabel}
          </span>
          <span className="pier-git-comment-hint">
            {isEn ? 'Draft only · never auto-sends' : '仅回填草稿 · 绝不自动发送'}
          </span>
        </div>
        <textarea
          ref={commentInputRef}
          className="pier-git-comment-input"
          data-testid="git-comment-input"
          rows={2}
          value={reviewComment}
          onChange={(e) => setReviewComment(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void submitReviewToComposer();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setReviewTarget(null);
            }
          }}
          placeholder={
            isEn
              ? 'Write a review note or question for the Agent…'
              : '写一句评审意见或向 Agent 提问…'
          }
        />
        <div className="pier-git-comment-actions">
          <button
            type="button"
            className="pier-git-btn"
            data-testid="git-comment-cancel"
            onClick={() => setReviewTarget(null)}
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            className="pier-git-btn is-primary"
            data-testid="git-comment-submit"
            disabled={reviewSubmitting}
            onClick={() => void submitReviewToComposer()}
          >
            {isEn ? 'Insert into Composer' : '回填到草稿'}
          </button>
        </div>
      </div>
    );
  };

  const renderFileRow = (file: GitFileChange) => {
    const { name, dir } = splitFilePath(file.path);
    const selected =
      selection?.kind === 'file' &&
      selection.file.path === file.path &&
      selection.file.staged === file.staged;
    return (
      <div
        key={`${file.staged ? 's' : 'u'}:${file.path}`}
        className={`pier-git-file-row${selected ? ' is-selected' : ''}`}
        data-testid="git-file-row"
        data-file-path={file.path}
        data-staged={file.staged ? 'true' : 'false'}
        role="button"
        tabIndex={0}
        onClick={() => handleSelectFile(file)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleSelectFile(file);
          }
        }}
      >
        <span className={`pier-git-status-badge ${statusToneClass(file.status)}`}>
          {statusBadgeLabel(file.status)}
        </span>
        <span
          className="pier-git-file-names"
          title={file.origPath ? `${file.origPath} → ${file.path}` : file.path}
        >
          <span className="pier-git-file-name">{name}</span>
          {dir && <span className="pier-git-file-dir">{dir}</span>}
        </span>
        <span className="pier-git-file-stats">
          {file.binary ? (
            <span className="pier-git-stat-bin">BIN</span>
          ) : (
            <>
              {file.additions > 0 && <span className="pier-git-stat-add">+{file.additions}</span>}
              {file.deletions > 0 && <span className="pier-git-stat-del">−{file.deletions}</span>}
            </>
          )}
        </span>
        {canWrite && (
          <button
            type="button"
            className="pier-git-row-action"
            data-testid={file.staged ? 'git-file-unstage-btn' : 'git-file-stage-btn'}
            title={
              file.staged
                ? isEn
                  ? 'Unstage file'
                  : '取消暂存'
                : isEn
                  ? 'Stage file'
                  : '暂存此文件'
            }
            aria-label={
              file.staged
                ? `${isEn ? 'Unstage' : '取消暂存'} ${file.path}`
                : `${isEn ? 'Stage' : '暂存'} ${file.path}`
            }
            disabled={mutating}
            onClick={(e) => {
              e.stopPropagation();
              if (file.staged) void handleUnstage([file.path]);
              else void handleStage([file.path]);
            }}
          >
            {file.staged ? '−' : '+'}
          </button>
        )}
      </div>
    );
  };

  const renderDiffViewer = () => {
    const headerTitle =
      selection?.kind === 'file'
        ? selection.file.path
        : selection?.kind === 'commit'
          ? `${selection.commit.shortHash} · ${selection.commit.subject}`
          : '';
    const canAskAgent = Boolean(
      diffResult && (selection?.kind === 'file' || selection?.kind === 'commit'),
    );

    return (
      <div className="pier-git-diff-pane" data-testid="git-diff-viewer">
        <div className="pier-git-diff-bar">
          <div className="pier-git-diff-title-group">
            {isMobile && (
              <button
                type="button"
                className="pier-git-btn pier-git-mobile-back"
                data-testid="git-mobile-back-btn"
                onClick={() => setMobileView('list')}
              >
                ← {isEn ? 'Files' : '列表'}
              </button>
            )}
            <span className="pier-git-diff-path" title={headerTitle}>
              {headerTitle || (isEn ? 'Select a file to inspect diff' : '选择文件查看 Diff')}
            </span>
            {selection?.kind === 'file' && (
              <span className={`pier-git-scope-pill${selection.file.staged ? ' is-staged' : ''}`}>
                {selection.file.staged
                  ? isEn
                    ? 'Staged'
                    : '已暂存'
                  : selection.file.status === '?'
                    ? isEn
                      ? 'Untracked'
                      : '新文件'
                    : isEn
                      ? 'Unstaged'
                      : '未暂存'}
              </span>
            )}
          </div>
          {canAskAgent && (
            <button
              type="button"
              className="pier-git-btn is-review"
              data-testid="git-review-file-btn"
              onClick={openFileReviewBox}
            >
              {isEn ? 'Ask Agent' : '问 Agent'}
            </button>
          )}
        </div>

        {reviewTarget?.mode === 'file' && (
          <div className="pier-git-file-comment-wrap">{renderCommentBox()}</div>
        )}

        {diffResult?.truncated && (
          <div className="pier-git-trunc-banner">
            <span className="pier-git-trunc-text">
              {diffResult.truncatedReason ||
                (isEn
                  ? 'Diff exceeded 256 KiB and was truncated for responsiveness.'
                  : 'Diff 超过 256 KiB，已截断以保障流畅渲染。')}
            </span>
            {diffResult.canExpand && (
              <button
                type="button"
                className="pier-git-btn"
                data-testid="git-expand-diff-btn"
                onClick={() => setExpandFullDiff(true)}
              >
                {isEn ? 'Load full diff' : '展开完整 Diff'}
              </button>
            )}
          </div>
        )}

        {diffError && <div className="pier-git-error-banner">{diffError}</div>}

        <div className="pier-git-diff-scroll">
          {diffLoading ? (
            <div className="pier-git-empty-inline">{isEn ? 'Loading diff…' : '正在加载 Diff…'}</div>
          ) : !selection ? (
            <div className="pier-git-empty-inline">
              {isEn
                ? 'Select a changed file to inspect its unified diff.'
                : '点击上方变更文件查看 Unified Diff，点击任意代码行可添加评审批注。'}
            </div>
          ) : diffResult?.binary ? (
            <div className="pier-git-empty-inline">
              {isEn
                ? 'Binary file changed — inline text diff unavailable.'
                : '二进制文件变更，暂不支持文本行级 Diff。'}
            </div>
          ) : parsedFiles.length === 0 ? (
            <div className="pier-git-empty-inline">
              {isEn ? 'No textual differences.' : '暂无文本内容差异。'}
            </div>
          ) : (
            <div className="pier-git-diff-files">
              {parsedFiles.map((fileBlock, fileIdx) => {
                const blockPath = fileBlock.newPath || fileBlock.oldPath || diffResult?.file || '';
                return (
                  <div key={`${blockPath}:${fileIdx}`} className="pier-git-diff-file">
                    {parsedFiles.length > 1 && (
                      <div className="pier-git-diff-subfile-head">
                        <span>{blockPath}</span>
                        <span className="pier-git-file-stats">
                          {fileBlock.additions > 0 && (
                            <span className="pier-git-stat-add">+{fileBlock.additions}</span>
                          )}
                          {fileBlock.deletions > 0 && (
                            <span className="pier-git-stat-del">−{fileBlock.deletions}</span>
                          )}
                        </span>
                      </div>
                    )}
                    {fileBlock.binary ? (
                      <div className="pier-git-empty-inline">
                        {isEn ? 'Binary file diff omitted.' : '二进制文件差异已省略。'}
                      </div>
                    ) : (
                      fileBlock.hunks.map((hunk, hunkIdx) => (
                        <div key={`${hunkIdx}:${hunk.header}`} className="pier-git-hunk">
                          <div className="pier-git-hunk-head">{hunk.header}</div>
                          {hunk.lines.map((line, lineIdx) => {
                            const isCommentAnchor =
                              reviewTarget?.mode === 'line' &&
                              reviewTarget.hunkIndex === hunkIdx &&
                              reviewTarget.lineIndex === lineIdx &&
                              (selection.kind === 'file' || reviewTarget.relPath === blockPath);
                            const sign =
                              line.kind === 'add'
                                ? '+'
                                : line.kind === 'del'
                                  ? '−'
                                  : line.kind === 'meta'
                                    ? '\\'
                                    : ' ';
                            return (
                              <div key={lineIdx} className="pier-git-line-group">
                                <div
                                  className={`pier-git-diff-line is-${line.kind}${isCommentAnchor ? ' is-commenting' : ''}`}
                                  data-testid="git-diff-line"
                                  data-line-kind={line.kind}
                                  data-old-line={line.oldLine ?? ''}
                                  data-new-line={line.newLine ?? ''}
                                  role="button"
                                  tabIndex={0}
                                  title={
                                    isEn
                                      ? 'Click to add review comment to Composer draft'
                                      : '点击此行写评审批注并回填草稿'
                                  }
                                  onClick={() =>
                                    openLineReviewBox(blockPath, hunk, hunkIdx, line, lineIdx)
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault();
                                      openLineReviewBox(blockPath, hunk, hunkIdx, line, lineIdx);
                                    }
                                  }}
                                >
                                  <span className="pier-git-ln is-old">{line.oldLine ?? ''}</span>
                                  <span className="pier-git-ln is-new">{line.newLine ?? ''}</span>
                                  <span className="pier-git-ln-cue" aria-hidden="true">
                                    <CommentCueIcon />
                                  </span>
                                  <span className="pier-git-code">
                                    <span className="pier-git-sign">{sign}</span>
                                    {line.content}
                                  </span>
                                </div>
                                {isCommentAnchor && (
                                  <div className="pier-git-inline-comment-wrap">
                                    {renderCommentBox()}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ))
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  };

  const branchLabel = status?.detached
    ? `detached@${status.headOid?.slice(0, 7) ?? 'HEAD'}`
    : status?.branch || (status?.unborn ? 'HEAD (unborn)' : '—');
  const stagedCount = status?.totals.stagedFiles ?? 0;
  const unstagedCount = status?.totals.unstagedFiles ?? 0;
  const hasAnyChanges = stagedCount > 0 || unstagedCount > 0;

  return (
    <div className="pier-git" data-pier-theme={ctx.theme} data-testid="git-pane">
      {/* Top Repository Bar */}
      <div className="pier-git-header">
        <div className="pier-git-repo-meta">
          <span
            className="pier-git-branch"
            data-testid="git-branch-badge"
            title={status?.repoRoot || ctx.cwd || ''}
          >
            <BranchIcon />
            <span className="pier-git-branch-name">{branchLabel}</span>
          </span>
          {status?.isGitRepo && (status.ahead > 0 || status.behind > 0) && (
            <span className="pier-git-ab" title={status.upstream || ''}>
              {status.ahead > 0 && `↑${status.ahead}`}
              {status.ahead > 0 && status.behind > 0 ? ' ' : ''}
              {status.behind > 0 && `↓${status.behind}`}
            </span>
          )}
          {status?.isGitRepo && (
            <span className="pier-git-counts">
              {isEn
                ? `${stagedCount} staged · ${unstagedCount} changes`
                : `暂存 ${stagedCount} · 变更 ${unstagedCount}`}
            </span>
          )}
          {status?.isGitRepo && !canWrite && (
            <span className="pier-git-ro-pill">{isEn ? 'Read-only' : '只读'}</span>
          )}
        </div>
        <div className="pier-git-header-actions">
          <div className="pier-git-seg" role="tablist" aria-label="Git views">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'changes'}
              className={activeTab === 'changes' ? 'is-active' : undefined}
              data-testid="git-tab-changes"
              onClick={() => {
                setActiveTab('changes');
                if (isMobile) setMobileView('list');
                if (status && selection?.kind === 'commit') {
                  setSelection(pickInitialSelection(status, null));
                }
              }}
            >
              {isEn ? 'Changes' : '变更'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'history'}
              className={activeTab === 'history' ? 'is-active' : undefined}
              data-testid="git-tab-history"
              onClick={() => {
                setActiveTab('history');
                if (isMobile) setMobileView('list');
              }}
            >
              {isEn ? 'History' : '历史'}
            </button>
          </div>
          <button
            type="button"
            className="pier-git-icon-btn"
            data-testid="git-refresh-btn"
            title={isEn ? 'Refresh' : '刷新'}
            aria-label={isEn ? 'Refresh Git status' : '刷新 Git 状态'}
            disabled={statusLoading || !sessionId}
            onClick={() => void handleRefresh()}
          >
            <RefreshIcon />
          </button>
        </div>
      </div>

      {toast && (
        <div className="pier-git-toast" role="status" data-testid="git-toast">
          {toast}
        </div>
      )}

      {statusError && <div className="pier-git-error-banner">{statusError}</div>}

      {/* Main Content */}
      {!sessionId ? (
        <div className="pier-git-empty-state">
          {isEn ? 'Select a session to inspect Git changes.' : '请选择一个会话以查看 Git 变更。'}
        </div>
      ) : statusLoading && !status ? (
        <div className="pier-git-empty-state">
          {isEn ? 'Inspecting repository…' : '正在读取仓库状态…'}
        </div>
      ) : status && !status.isGitRepo ? (
        <div className="pier-git-empty-state">
          <div className="pier-git-empty-title">
            {isEn ? 'Not a Git repository' : '当前目录不是 Git 仓库'}
          </div>
          <div className="pier-git-empty-sub">{status.cwd}</div>
        </div>
      ) : activeTab === 'changes' ? (
        <div className={`pier-git-body${isMobile ? ' is-mobile' : ''}`}>
          {!hasAnyChanges ? (
            <div className="pier-git-empty-state" data-testid="git-clean-state">
              <div className="pier-git-empty-title">
                {isEn ? 'Working tree clean' : '工作区干净，暂无未提交变更'}
              </div>
              <button
                type="button"
                className="pier-git-btn"
                onClick={() => setActiveTab('history')}
              >
                {isEn ? 'View Commit History' : '查看提交历史'}
              </button>
            </div>
          ) : (
            <>
              {(!isMobile || mobileView === 'list') && (
                <div className="pier-git-file-list" data-testid="git-file-list">
                  {status && status.staged.length > 0 && (
                    <div className="pier-git-group">
                      <div className="pier-git-group-head">
                        <span>
                          {isEn ? 'Staged' : '已暂存'} ({status.staged.length})
                        </span>
                        {canWrite && (
                          <button
                            type="button"
                            className="pier-git-link-btn"
                            data-testid="git-unstage-all-btn"
                            disabled={mutating}
                            onClick={() => void handleUnstage(undefined, true)}
                          >
                            {isEn ? 'Unstage all' : '全部取消'}
                          </button>
                        )}
                      </div>
                      {status.staged.map(renderFileRow)}
                    </div>
                  )}

                  {status && status.unstaged.length > 0 && (
                    <div className="pier-git-group">
                      <div className="pier-git-group-head">
                        <span>
                          {isEn ? 'Changes' : '未暂存'} ({status.unstaged.length})
                        </span>
                        {canWrite && (
                          <button
                            type="button"
                            className="pier-git-link-btn"
                            data-testid="git-stage-all-btn"
                            disabled={mutating}
                            onClick={() => void handleStage(undefined, true)}
                          >
                            {isEn ? 'Stage all' : '全部暂存'}
                          </button>
                        )}
                      </div>
                      {status.unstaged.map(renderFileRow)}
                    </div>
                  )}
                </div>
              )}

              {(!isMobile || mobileView === 'diff') && renderDiffViewer()}
            </>
          )}

          {/* Compact Local Commit Bar (staged index only, never auto-pushes) */}
          {(!isMobile || mobileView === 'list') && (
            <div className="pier-git-commit-bar">
              {commitError && <div className="pier-git-commit-error">{commitError}</div>}
              <div className="pier-git-commit-row">
                <input
                  type="text"
                  className="pier-git-commit-input"
                  data-testid="git-commit-input"
                  value={commitMessage}
                  disabled={!canWrite || mutating}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleCommit();
                    }
                  }}
                  placeholder={
                    !canWrite
                      ? isEn
                        ? 'Read-only access (commit disabled)'
                        : '当前仅只读权限，无法提交'
                      : isEn
                        ? 'Commit message (staged only, local commit)…'
                        : '输入提交说明（仅本地提交暂存区，不自动 push）…'
                  }
                />
                <button
                  type="button"
                  className="pier-git-commit-btn"
                  data-testid="git-commit-btn"
                  disabled={!canWrite || mutating || stagedCount === 0 || !commitMessage.trim()}
                  title={
                    isEn
                      ? 'Commit staged changes locally (never pushes)'
                      : '仅提交已暂存更改到本地仓库（绝不自动 git push）'
                  }
                  onClick={() => void handleCommit()}
                >
                  {mutating
                    ? isEn
                      ? 'Working…'
                      : '处理中…'
                    : stagedCount > 0
                      ? isEn
                        ? `Commit (${stagedCount})`
                        : `提交 (${stagedCount})`
                      : isEn
                        ? 'Commit'
                        : '提交'}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className={`pier-git-body${isMobile ? ' is-mobile' : ''}`}>
          {(!isMobile || mobileView === 'list') && (
            <div
              className={`pier-git-history-list${selection?.kind === 'commit' ? '' : ' is-full'}`}
              data-testid="git-history-list"
            >
              {logError && <div className="pier-git-error-banner">{logError}</div>}
              {logLoading && commits.length === 0 ? (
                <div className="pier-git-empty-inline">
                  {isEn ? 'Loading history…' : '正在读取提交记录…'}
                </div>
              ) : commits.length === 0 ? (
                <div className="pier-git-empty-inline">
                  {isEn ? 'No commits yet.' : '暂无提交记录。'}
                </div>
              ) : (
                commits.map((commit) => {
                  const active =
                    selection?.kind === 'commit' && selection.commit.hash === commit.hash;
                  return (
                    <div
                      key={commit.hash}
                      className={`pier-git-commit-item${active ? ' is-selected' : ''}`}
                      data-testid="git-commit-row"
                      data-commit-hash={commit.hash}
                      role="button"
                      tabIndex={0}
                      onClick={() => handleSelectCommit(commit)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleSelectCommit(commit);
                        }
                      }}
                    >
                      <div className="pier-git-commit-top">
                        <span className="pier-git-commit-sha">{commit.shortHash}</span>
                        <span className="pier-git-commit-subject" title={commit.subject}>
                          {commit.subject}
                        </span>
                      </div>
                      <div className="pier-git-commit-meta">
                        <span>{commit.authorName}</span>
                        <span>·</span>
                        <span>{formatCommitDate(commit.date, isEn)}</span>
                        {commit.refs.slice(0, 2).map((ref) => (
                          <span key={ref} className="pier-git-ref-pill">
                            {ref}
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
          {(!isMobile || mobileView === 'diff') &&
            selection?.kind === 'commit' &&
            renderDiffViewer()}
        </div>
      )}
    </div>
  );
}
