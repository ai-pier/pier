import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type UIEvent,
} from 'react';
import type { PierSidePaneContext } from '@ai-pier/core/plugin';
import {
  formatFileUri,
  type FileSearchMatch,
  type FileTreeEntry,
  type FilesContextResponse,
  type FilesReadResponse,
  type FilesSearchResponse,
  type FilesTreeResponse,
  type FilesWriteResponse,
} from '../model.ts';
import { CodeViewer, MarkdownViewer, type LineRange } from './CodeViewer.tsx';
import { resolveDeviceBadgeState } from './device-badge.ts';

type ViewMode = 'preview' | 'rendered' | 'edit';
type MobileStage = 'tree' | 'file';

interface ErrorBannerState {
  code?: string;
  status?: number;
  message: string;
}

interface UnsavedPromptState {
  targetRelPath: string;
  targetLine?: number;
}

function extractError(err: unknown): ErrorBannerState {
  if (err && typeof err === 'object') {
    const candidate = err as { code?: unknown; status?: unknown; message?: unknown };
    return {
      code: typeof candidate.code === 'string' ? candidate.code : undefined,
      status: typeof candidate.status === 'number' ? candidate.status : undefined,
      message:
        typeof candidate.message === 'string' && candidate.message
          ? candidate.message
          : String(err),
    };
  }
  return { message: String(err) };
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function buildQuoteMarkdown(
  file: FilesReadResponse,
  content: string,
  range: LineRange | null,
): string {
  if (!range || file.isBinary) {
    return `[${file.name}](${formatFileUri(file.absolutePath)})`;
  }
  const lines = content.split(/\r?\n/);
  const start = Math.max(1, Math.min(range.start, lines.length));
  const end = Math.max(start, Math.min(range.end, lines.length));
  const slice = lines.slice(start - 1, end).join('\n');
  const uri = formatFileUri(file.absolutePath, start, end);
  // Choose a backtick fence strictly longer than any backtick run inside the quoted slice.
  let maxRun = 2;
  const matches = slice.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) maxRun = run.length;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  const lang = file.language && file.language !== 'plaintext' ? file.language : '';
  return `[${file.name}](${uri})\n${fence}${lang}\n${slice}\n${fence}`;
}

function baseNameOf(pathValue: string): string {
  const cleaned = pathValue.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned || '/';
}

function filterTreeEntries(
  entries: readonly FileTreeEntry[],
  dirCache: ReadonlyMap<string, readonly FileTreeEntry[]>,
  needle: string,
): FileTreeEntry[] {
  const out: FileTreeEntry[] = [];
  for (const entry of entries) {
    const nameHit =
      entry.name.toLowerCase().includes(needle) || entry.relPath.toLowerCase().includes(needle);
    if (entry.kind === 'directory') {
      const loadedChildren = dirCache.get(entry.relPath) ?? entry.children ?? [];
      const matchingChildren = filterTreeEntries(loadedChildren, dirCache, needle);
      if (nameHit || matchingChildren.length > 0) {
        out.push({ ...entry, children: matchingChildren });
      }
    } else if (nameHit) {
      out.push(entry);
    }
  }
  return out;
}

function fileDotClass(name: string): string {
  const lower = name.toLowerCase();
  if (/\.(?:tsx?|mts|cts)$/.test(lower)) return 'is-ts';
  if (/\.(?:jsx?|mjs|cjs)$/.test(lower)) return 'is-js';
  if (/\.(?:md|markdown|mdx)$/.test(lower)) return 'is-md';
  if (/\.(?:json|jsonc|ya?ml|toml)$/.test(lower)) return 'is-cfg';
  if (/\.(?:css|scss|less|html?)$/.test(lower)) return 'is-web';
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|pdf|zip|gz|wasm)$/.test(lower)) return 'is-bin';
  return 'is-txt';
}

function IconFolder({ open }: { open: boolean }) {
  return (
    <svg
      className="pf-icon-folder"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {open ? (
        <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
      ) : (
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
      )}
    </svg>
  );
}

function IconFile() {
  return (
    <svg
      className="pf-icon-file"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </svg>
  );
}

function IconRefresh({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      className={spinning ? 'pf-spin' : undefined}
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
      <path d="M21 3v6h-6" />
    </svg>
  );
}

function IconQuote() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      <path d="M8 9h8M8 13h5" />
    </svg>
  );
}

export function FilesPane({ ctx }: { ctx: PierSidePaneContext }) {
  const isEn = ctx.locale === 'en';
  const rootRef = useRef<HTMLDivElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Guards stale file-read responses: each open bumps the sequence and aborts
  // the previous request so a slow read cannot overwrite the newly opened file.
  const openSeqRef = useRef(0);
  const openAbortRef = useRef<AbortController | null>(null);

  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 640 : false,
  );
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [mobileStage, setMobileStage] = useState<MobileStage>('tree');

  const [workspaceCtx, setWorkspaceCtx] = useState<FilesContextResponse | null>(null);
  const [dirEntries, setDirEntries] = useState<Map<string, readonly FileTreeEntry[]>>(
    () => new Map(),
  );
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<ErrorBannerState | null>(null);
  // Root-load outcome only: subdirectory expansion failures must not flip the device badge.
  const [rootError, setRootError] = useState(false);

  const [filterText, setFilterText] = useState('');
  const [searchResults, setSearchResults] = useState<FileSearchMatch[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);

  const [activeRelPath, setActiveRelPath] = useState<string>('');
  const [activeFile, setActiveFile] = useState<FilesReadResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<ErrorBannerState | null>(null);

  const [viewMode, setViewMode] = useState<ViewMode>('preview');
  const [draftContent, setDraftContent] = useState<string>('');
  const [selectedRange, setSelectedRange] = useState<LineRange | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveToast, setSaveToast] = useState<'saved' | 'quoted' | null>(null);
  const [conflictBanner, setConflictBanner] = useState(false);
  const [unsavedPrompt, setUnsavedPrompt] = useState<UnsavedPromptState | null>(null);

  const sessionKey = `${ctx.sessionId ?? ''}|${ctx.deviceId ?? ''}|${ctx.cwd ?? ''}`;
  const isDirty = Boolean(
    activeFile &&
    !activeFile.isBinary &&
    activeFile.content !== null &&
    draftContent !== activeFile.content,
  );
  const canWrite = workspaceCtx?.canWrite ?? false;
  const deviceBadge = resolveDeviceBadgeState({
    workspaceCtx,
    treeLoading,
    rootError,
    hasTarget: Boolean(ctx.sessionId || ctx.cwd),
  });
  const deviceBadgeLabel =
    deviceBadge.kind === 'ready'
      ? deviceBadge.local
        ? isEn
          ? 'Local'
          : '本机'
        : deviceBadge.deviceName
      : deviceBadge.kind === 'error'
        ? isEn
          ? 'Load failed'
          : '加载失败'
        : deviceBadge.kind === 'idle'
          ? isEn
            ? 'Idle'
            : '空闲'
          : isEn
            ? 'Loading'
            : '加载中';

  // Observe container width to seamlessly switch between desktop split and mobile single-column nav.
  const prevNarrowRef = useRef(isNarrow);
  useEffect(() => {
    const el = rootRef.current;
    const updateWidth = () => {
      const rect = el?.getBoundingClientRect();
      const viewportNarrow = typeof window !== 'undefined' && window.innerWidth <= 640;
      const nextNarrow =
        viewportNarrow || (rect !== undefined && rect.width > 0 && rect.width < 510);
      setIsNarrow(nextNarrow);
    };
    updateWidth();
    const ro =
      el && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateWidth) : undefined;
    if (el && ro) ro.observe(el);
    window.addEventListener('resize', updateWidth);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', updateWidth);
    };
  }, []);

  useEffect(() => {
    if (!prevNarrowRef.current && isNarrow && activeRelPath) {
      setMobileStage('file');
    }
    prevNarrowRef.current = isNarrow;
  }, [isNarrow, activeRelPath]);

  const buildTargetQuery = useCallback(
    (extra: Record<string, string | number | undefined> = {}) => {
      const params = new URLSearchParams();
      if (ctx.sessionId) {
        params.set('sessionId', ctx.sessionId);
      } else {
        if (ctx.deviceId) params.set('deviceId', ctx.deviceId);
        if (ctx.cwd) params.set('root', ctx.cwd);
      }
      for (const [key, value] of Object.entries(extra)) {
        if (value !== undefined && String(value).length > 0) {
          params.set(key, String(value));
        }
      }
      return params.toString();
    },
    [ctx.sessionId, ctx.deviceId, ctx.cwd],
  );

  const loadDirectory = useCallback(
    async (relPath: string, signal?: AbortSignal) => {
      setLoadingDirs((prev) => new Set(prev).add(relPath));
      try {
        const query = buildTargetQuery({ path: relPath || undefined, depth: 1 });
        const res = await ctx.client.request<FilesTreeResponse>(
          `/api/plugins/files/tree?${query}`,
          { signal },
        );
        setDirEntries((prev) => {
          const next = new Map(prev);
          next.set(relPath, res.entries);
          return next;
        });
        setTreeError(null);
        return res;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return undefined;
        setTreeError(extractError(err));
        return undefined;
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(relPath);
          return next;
        });
      }
    },
    [buildTargetQuery, ctx.client],
  );

  const loadWorkspaceRoot = useCallback(
    async (signal?: AbortSignal) => {
      if (!ctx.sessionId && !ctx.cwd) return;
      setTreeLoading(true);
      setTreeError(null);
      setRootError(false);
      try {
        // Context and root tree are independent facts: /context degrades to the declared root
        // when stat fails, while /tree is what reports a missing workdir. Settling them together
        // used to discard the context whenever the tree 404'd, freezing the badge on "loading".
        const [contextOutcome, treeOutcome] = await Promise.allSettled([
          ctx.client.request<FilesContextResponse>(
            `/api/plugins/files/context?${buildTargetQuery()}`,
            { signal },
          ),
          ctx.client.request<FilesTreeResponse>(
            `/api/plugins/files/tree?${buildTargetQuery({ depth: 1 })}`,
            { signal },
          ),
        ]);
        if (signal?.aborted) return;
        if (contextOutcome.status === 'fulfilled') {
          setWorkspaceCtx(contextOutcome.value);
        }
        if (treeOutcome.status === 'fulfilled') {
          setDirEntries(new Map([['', treeOutcome.value.entries]]));
          setTreeError(null);
        } else {
          if ((treeOutcome.reason as { name?: string } | undefined)?.name === 'AbortError') return;
          setTreeError(extractError(treeOutcome.reason));
          setRootError(true);
        }
        if (contextOutcome.status === 'rejected') {
          if ((contextOutcome.reason as { name?: string } | undefined)?.name === 'AbortError')
            return;
          setRootError(true);
          // The tree already surfaced its own root error; context failure owns the banner only when tree succeeded.
          if (treeOutcome.status === 'fulfilled') setTreeError(extractError(contextOutcome.reason));
        }
      } finally {
        if (!signal?.aborted) setTreeLoading(false);
      }
    },
    [buildTargetQuery, ctx.client, ctx.cwd, ctx.sessionId],
  );

  // Reload tree when active session/cwd changes.
  useEffect(() => {
    const controller = new AbortController();
    // Invalidate any in-flight file read from the previous target.
    openSeqRef.current += 1;
    openAbortRef.current?.abort();
    openAbortRef.current = null;
    setWorkspaceCtx(null);
    setDirEntries(new Map());
    setExpandedDirs(new Set());
    setFilterText('');
    setSearchResults(null);
    setActiveRelPath('');
    setActiveFile(null);
    setDraftContent('');
    setSelectedRange(null);
    setFileError(null);
    setFileLoading(false);
    setConflictBanner(false);
    setUnsavedPrompt(null);
    setRootError(false);
    setViewMode('preview');
    setMobileStage('tree');
    void loadWorkspaceRoot(controller.signal);
    return () => {
      controller.abort();
      openAbortRef.current?.abort();
      openAbortRef.current = null;
      openSeqRef.current += 1;
    };
  }, [sessionKey, loadWorkspaceRoot]);

  // Debounced server-side workspace search when filterText is entered.
  useEffect(() => {
    const trimmed = filterText.trim();
    if (!trimmed) {
      setSearchResults(null);
      setSearchLoading(false);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setSearchLoading(true);
      try {
        const query = buildTargetQuery({ query: trimmed, mode: 'all', limit: 60 });
        const res = await ctx.client.request<FilesSearchResponse>(
          `/api/plugins/files/search?${query}`,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setSearchResults(res.results);
        }
      } catch {
        if (!controller.signal.aborted) {
          setSearchResults(null);
        }
      } finally {
        if (!controller.signal.aborted) setSearchLoading(false);
      }
    }, 240);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [filterText, buildTargetQuery, ctx.client]);

  const openFileNow = useCallback(
    async (relPath: string, highlightLine?: number) => {
      const seq = ++openSeqRef.current;
      openAbortRef.current?.abort();
      const controller = new AbortController();
      openAbortRef.current = controller;
      setUnsavedPrompt(null);
      setActiveRelPath(relPath);
      setFileLoading(true);
      setFileError(null);
      setConflictBanner(false);
      if (isNarrow) setMobileStage('file');

      try {
        const query = buildTargetQuery({ path: relPath });
        const res = await ctx.client.request<FilesReadResponse>(
          `/api/plugins/files/read?${query}`,
          { signal: controller.signal },
        );
        if (seq !== openSeqRef.current || controller.signal.aborted) return;
        setActiveFile(res);
        setDraftContent(res.content ?? '');
        setSelectedRange(
          highlightLine && highlightLine >= 1 ? { start: highlightLine, end: highlightLine } : null,
        );
        setViewMode(res.language === 'markdown' && !highlightLine ? 'rendered' : 'preview');
      } catch (err) {
        if (seq !== openSeqRef.current || controller.signal.aborted) return;
        setActiveFile(null);
        setDraftContent('');
        setSelectedRange(null);
        setFileError(extractError(err));
      } finally {
        if (seq === openSeqRef.current) setFileLoading(false);
      }
    },
    [buildTargetQuery, ctx.client, isNarrow],
  );

  const requestOpenFile = useCallback(
    (relPath: string, highlightLine?: number) => {
      if (isDirty && relPath !== activeRelPath) {
        setUnsavedPrompt({ targetRelPath: relPath, targetLine: highlightLine });
        return;
      }
      void openFileNow(relPath, highlightLine);
    },
    [isDirty, activeRelPath, openFileNow],
  );

  const toggleDirectory = useCallback(
    async (relPath: string) => {
      const nextExpanded = new Set(expandedDirs);
      if (nextExpanded.has(relPath)) {
        nextExpanded.delete(relPath);
        setExpandedDirs(nextExpanded);
        return;
      }
      nextExpanded.add(relPath);
      setExpandedDirs(nextExpanded);
      if (!dirEntries.has(relPath)) {
        await loadDirectory(relPath);
      }
    },
    [dirEntries, expandedDirs, loadDirectory],
  );

  const handleRefresh = useCallback(async () => {
    await loadWorkspaceRoot();
    for (const dir of expandedDirs) {
      await loadDirectory(dir);
    }
    if (activeRelPath && !isDirty) {
      await openFileNow(activeRelPath, selectedRange?.start);
    }
  }, [
    activeRelPath,
    expandedDirs,
    isDirty,
    loadDirectory,
    loadWorkspaceRoot,
    openFileNow,
    selectedRange?.start,
  ]);

  const handleSave = useCallback(
    async (forceOverwrite = false): Promise<boolean> => {
      if (!activeFile || activeFile.isBinary || !canWrite || saving) return false;
      setSaving(true);
      setFileError(null);
      setConflictBanner(false);
      try {
        const res = await ctx.client.request<FilesWriteResponse>('/api/plugins/files/write', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(ctx.sessionId
              ? { sessionId: ctx.sessionId }
              : {
                  ...(ctx.deviceId && { deviceId: ctx.deviceId }),
                  ...(ctx.cwd && { root: ctx.cwd }),
                }),
            path: activeFile.relPath,
            content: draftContent,
            ...(!forceOverwrite && { expectedMtimeMs: activeFile.mtimeMs }),
          }),
        });
        setActiveFile((prev) =>
          prev
            ? {
                ...prev,
                content: draftContent,
                size: res.size,
                mtimeMs: res.mtimeMs,
                updatedAt: res.updatedAt,
                lineCount: res.lineCount,
              }
            : prev,
        );
        setSaveToast('saved');
        window.setTimeout(() => setSaveToast((cur) => (cur === 'saved' ? null : cur)), 1800);
        return true;
      } catch (err) {
        const info = extractError(err);
        if (info.status === 409 || info.code === 'conflict') {
          setConflictBanner(true);
        } else {
          setFileError(info);
        }
        return false;
      } finally {
        setSaving(false);
      }
    },
    [activeFile, canWrite, ctx.client, ctx.cwd, ctx.deviceId, ctx.sessionId, draftContent, saving],
  );

  // Cmd/Ctrl+S shortcut inside the files pane when editing.
  const handlePaneKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        if (viewMode === 'edit' && activeFile && !activeFile.isBinary && canWrite) {
          event.preventDefault();
          void handleSave(false);
        }
      }
    },
    [activeFile, canWrite, handleSave, viewMode],
  );

  const handleEditorKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void handleSave(false);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        const el = event.currentTarget;
        const start = el.selectionStart;
        const end = el.selectionEnd;
        const next = draftContent.slice(0, start) + '  ' + draftContent.slice(end);
        setDraftContent(next);
        requestAnimationFrame(() => {
          el.selectionStart = el.selectionEnd = start + 2;
        });
      }
    },
    [draftContent, handleSave],
  );

  const handleEditorScroll = useCallback((event: UIEvent<HTMLTextAreaElement>) => {
    if (gutterRef.current) {
      gutterRef.current.scrollTop = event.currentTarget.scrollTop;
    }
  }, []);

  const handleQuoteToComposer = useCallback(async () => {
    if (!activeFile) return;
    const sourceText = viewMode === 'edit' ? draftContent : (activeFile.content ?? '');
    const markdown = buildQuoteMarkdown(activeFile, sourceText, selectedRange);
    try {
      await ctx.appendComposerContext({
        markdown,
        focus: true,
        ...(ctx.sessionId && { sessionId: ctx.sessionId }),
      });
      setSaveToast('quoted');
      window.setTimeout(() => setSaveToast((cur) => (cur === 'quoted' ? null : cur)), 1800);
    } catch (err) {
      setFileError(extractError(err));
    }
  }, [activeFile, ctx, draftContent, selectedRange, viewMode]);

  const rootEntries = dirEntries.get('') ?? [];
  const trimmedFilter = filterText.trim().toLowerCase();
  const visibleTree = useMemo(
    () => (trimmedFilter ? filterTreeEntries(rootEntries, dirEntries, trimmedFilter) : rootEntries),
    [dirEntries, rootEntries, trimmedFilter],
  );

  const breadcrumbs = useMemo(() => {
    const rootName = baseNameOf(workspaceCtx?.root || ctx.cwd || '/');
    const parts = activeRelPath ? activeRelPath.split('/').filter(Boolean) : [];
    return { rootName, parts };
  }, [activeRelPath, ctx.cwd, workspaceCtx?.root]);

  const editorLineNumbers = useMemo(() => {
    const count = Math.max(1, draftContent.split(/\r?\n/).length);
    return Array.from({ length: count }, (_, idx) => idx + 1);
  }, [draftContent]);

  const quoteLabel = useMemo(() => {
    if (saveToast === 'quoted') return isEn ? 'Quoted ✓' : '已引用 ✓';
    if (selectedRange) {
      const rangeText =
        selectedRange.start === selectedRange.end
          ? `L${selectedRange.start}`
          : `L${selectedRange.start}-L${selectedRange.end}`;
      return isEn ? `Quote ${rangeText}` : `引用 ${rangeText}`;
    }
    return isEn ? 'Quote to Chat' : '引用到对话';
  }, [isEn, saveToast, selectedRange]);

  const renderTreeNodes = (entries: readonly FileTreeEntry[], depth: number) =>
    entries.map((entry) => {
      const isDir = entry.kind === 'directory';
      const isExpanded = expandedDirs.has(entry.relPath) || Boolean(trimmedFilter);
      const isLoadingDir = loadingDirs.has(entry.relPath);
      const isSelected = activeRelPath === entry.relPath;
      const children = trimmedFilter
        ? (entry.children ?? [])
        : (dirEntries.get(entry.relPath) ?? entry.children ?? []);

      return (
        <div key={entry.relPath} className="pf-tree-node">
          <button
            type="button"
            className={`pf-tree-row${isSelected ? ' is-active' : ''}${entry.escaped ? ' is-escaped' : ''}`}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            data-testid={
              isDir ? `files-tree-dir-${entry.relPath}` : `files-tree-file-${entry.relPath}`
            }
            data-rel-path={entry.relPath}
            data-kind={entry.kind}
            title={entry.relPath}
            onClick={() => {
              if (isDir) {
                void toggleDirectory(entry.relPath);
              } else {
                requestOpenFile(entry.relPath);
              }
            }}
          >
            <span className="pf-tree-caret" aria-hidden="true">
              {isDir ? (isLoadingDir ? '…' : isExpanded ? '▾' : '▸') : ''}
            </span>
            {isDir ? (
              <IconFolder open={isExpanded} />
            ) : (
              <span className={`pf-file-dot ${fileDotClass(entry.name)}`} aria-hidden="true" />
            )}
            <span className="pf-tree-name">{entry.name}</span>
            {entry.isSymlink && (
              <span className="pf-tree-tag" title={entry.escaped ? 'Outside root' : 'Symlink'}>
                {entry.escaped ? '!' : '→'}
              </span>
            )}
          </button>
          {isDir && isExpanded && (
            <div className="pf-tree-children">
              {children.length > 0 ? (
                renderTreeNodes(children, depth + 1)
              ) : !isLoadingDir ? (
                <div className="pf-tree-empty-dir" style={{ paddingLeft: `${28 + depth * 14}px` }}>
                  {isEn ? 'Empty folder' : '空目录'}
                </div>
              ) : null}
            </div>
          )}
        </div>
      );
    });

  const showTreeColumn = isNarrow ? mobileStage === 'tree' : !treeCollapsed;
  const showFileColumn = isNarrow ? mobileStage === 'file' : true;

  return (
    <div
      ref={rootRef}
      className={`pier-files${isNarrow ? ' is-narrow' : ''}`}
      data-pier-theme={ctx.theme}
      data-testid="files-pane"
      onKeyDown={handlePaneKeyDown}
    >
      {/* Top Header Bar: Device Badge + Breadcrumbs + Controls */}
      <header className="pf-header">
        <div className="pf-header-left">
          {isNarrow && mobileStage === 'file' && (
            <button
              type="button"
              className="pf-btn pf-back-btn"
              data-testid="files-mobile-back"
              onClick={() => setMobileStage('tree')}
            >
              ← {isEn ? 'Files' : '目录'}
            </button>
          )}
          {!isNarrow && (
            <button
              type="button"
              className="pf-icon-btn"
              data-testid="files-toggle-tree"
              title={
                treeCollapsed
                  ? isEn
                    ? 'Show file tree'
                    : '展开目录树'
                  : isEn
                    ? 'Hide file tree'
                    : '收起目录树'
              }
              aria-label={treeCollapsed ? 'Show file tree' : 'Hide file tree'}
              onClick={() => setTreeCollapsed((cur) => !cur)}
            >
              {treeCollapsed ? '»' : '«'}
            </button>
          )}
          <span
            className={`pf-device-badge${workspaceCtx?.local === false ? ' is-remote' : ''}${
              deviceBadge.kind === 'error' ? ' is-error' : ''
            }${deviceBadge.kind === 'loading' ? ' is-loading' : ''}`}
            data-testid="files-device-badge"
            data-badge-state={deviceBadge.kind}
            title={
              deviceBadge.kind === 'error'
                ? treeError?.message || ctx.cwd || ''
                : workspaceCtx?.root || ctx.cwd || ''
            }
          >
            <i aria-hidden="true" />
            <span>{deviceBadgeLabel}</span>
          </span>
          <nav
            className="pf-breadcrumbs"
            data-testid="files-breadcrumbs"
            aria-label={isEn ? 'Current path' : '当前路径'}
          >
            <button
              type="button"
              className="pf-crumb is-root"
              title={workspaceCtx?.root || ctx.cwd || ''}
              onClick={() => {
                if (isNarrow) setMobileStage('tree');
              }}
            >
              {breadcrumbs.rootName}
            </button>
            {breadcrumbs.parts.map((part, idx) => {
              const relUpTo = breadcrumbs.parts.slice(0, idx + 1).join('/');
              const isLast = idx === breadcrumbs.parts.length - 1;
              return (
                <span key={relUpTo} className="pf-crumb-wrap">
                  <span className="pf-crumb-sep" aria-hidden="true">
                    /
                  </span>
                  <button
                    type="button"
                    className={`pf-crumb${isLast ? ' is-current' : ''}`}
                    title={relUpTo}
                    onClick={() => {
                      if (!isLast) {
                        setExpandedDirs((prev) => new Set(prev).add(relUpTo));
                        if (!dirEntries.has(relUpTo)) void loadDirectory(relUpTo);
                        if (isNarrow) setMobileStage('tree');
                      }
                    }}
                  >
                    {part}
                  </button>
                </span>
              );
            })}
          </nav>
        </div>
        <div className="pf-header-right">
          {!canWrite && workspaceCtx && (
            <span className="pf-ro-pill" data-testid="files-readonly-badge">
              {isEn ? 'Read-only' : '只读'}
            </span>
          )}
          <button
            type="button"
            className="pf-icon-btn"
            data-testid="files-refresh"
            title={isEn ? 'Refresh' : '刷新'}
            aria-label={isEn ? 'Refresh' : '刷新'}
            onClick={() => void handleRefresh()}
          >
            <IconRefresh spinning={treeLoading || fileLoading} />
          </button>
        </div>
      </header>

      {/* Unsaved Changes Confirmation Banner */}
      {unsavedPrompt && (
        <div className="pf-banner is-warn" data-testid="files-unsaved-banner">
          <span>
            {isEn
              ? 'You have unsaved edits. Save or discard before switching files?'
              : '当前文件有未保存的修改，切换前请保存或放弃更改。'}
          </span>
          <div className="pf-banner-actions">
            <button
              type="button"
              className="pf-btn is-primary"
              onClick={async () => {
                // Never switch away when the save failed: the unsaved edits would
                // be dropped and the target file would replace the draft.
                const saved = await handleSave(false);
                if (saved) {
                  await openFileNow(unsavedPrompt.targetRelPath, unsavedPrompt.targetLine);
                }
              }}
            >
              {isEn ? 'Save & Switch' : '保存并切换'}
            </button>
            <button
              type="button"
              className="pf-btn"
              onClick={() =>
                void openFileNow(unsavedPrompt.targetRelPath, unsavedPrompt.targetLine)
              }
            >
              {isEn ? 'Discard' : '放弃修改'}
            </button>
            <button type="button" className="pf-btn" onClick={() => setUnsavedPrompt(null)}>
              {isEn ? 'Cancel' : '取消'}
            </button>
          </div>
        </div>
      )}

      {/* Main Split / Single-Column Body */}
      <div className="pf-body">
        {showTreeColumn && (
          <aside
            className="pf-sidebar"
            data-testid="files-sidebar"
            aria-label={isEn ? 'File explorer' : '文件目录树'}
          >
            <div className="pf-search-box">
              <input
                type="search"
                className="pf-search-input"
                data-testid="files-search-input"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder={isEn ? 'Filter or search files…' : '过滤文件名或搜索内容…'}
                aria-label={isEn ? 'Filter or search files' : '过滤或搜索文件'}
              />
              {filterText && (
                <button
                  type="button"
                  className="pf-search-clear"
                  aria-label={isEn ? 'Clear search' : '清空搜索'}
                  onClick={() => setFilterText('')}
                >
                  ×
                </button>
              )}
            </div>

            {treeError && (
              <div className="pf-tree-error" data-testid="files-tree-error">
                <span>{treeError.message}</span>
                <button type="button" className="pf-btn" onClick={() => void loadWorkspaceRoot()}>
                  {isEn ? 'Retry' : '重试'}
                </button>
              </div>
            )}

            <div className="pf-tree-scroll" data-testid="files-tree">
              {trimmedFilter && searchResults !== null ? (
                <div className="pf-search-results" data-testid="files-search-results">
                  <div className="pf-search-meta">
                    {searchLoading
                      ? isEn
                        ? 'Searching workspace…'
                        : '正在搜索工作区…'
                      : isEn
                        ? `${searchResults.length} match${searchResults.length === 1 ? '' : 'es'}`
                        : `找到 ${searchResults.length} 条匹配`}
                  </div>
                  {searchResults.length === 0 && !searchLoading ? (
                    <div className="pf-tree-empty">
                      {isEn ? 'No matching files or text.' : '未找到匹配的文件或内容。'}
                    </div>
                  ) : (
                    searchResults.map((match, idx) => (
                      <button
                        key={`${match.relPath}:${match.line ?? 0}:${idx}`}
                        type="button"
                        className={`pf-search-item${activeRelPath === match.relPath ? ' is-active' : ''}`}
                        data-testid={`files-search-hit-${idx}`}
                        onClick={() => {
                          if (match.kind === 'directory') {
                            setFilterText('');
                            setExpandedDirs((prev) => new Set(prev).add(match.relPath));
                            void loadDirectory(match.relPath);
                          } else {
                            requestOpenFile(match.relPath, match.line);
                          }
                        }}
                      >
                        <div className="pf-search-item-top">
                          <span className="pf-search-item-path">{match.relPath}</span>
                          <span className="pf-search-item-badge">
                            {match.matchType === 'content' && match.line
                              ? `L${match.line}`
                              : match.kind === 'directory'
                                ? 'dir'
                                : 'file'}
                          </span>
                        </div>
                        {match.preview && (
                          <div className="pf-search-item-preview">{match.preview}</div>
                        )}
                      </button>
                    ))
                  )}
                </div>
              ) : treeLoading && rootEntries.length === 0 ? (
                <div className="pf-tree-empty">{isEn ? 'Loading files…' : '加载文件树…'}</div>
              ) : visibleTree.length === 0 ? (
                <div className="pf-tree-empty">
                  {trimmedFilter
                    ? isEn
                      ? 'No matching entries.'
                      : '无匹配项。'
                    : isEn
                      ? 'Workspace directory is empty.'
                      : '当前工作目录为空。'}
                </div>
              ) : (
                renderTreeNodes(visibleTree, 0)
              )}
            </div>
          </aside>
        )}

        {showFileColumn && (
          <section className="pf-main" data-testid="files-viewer-pane">
            {activeFile && (
              <div className="pf-file-bar" data-testid="files-editor-bar">
                <div className="pf-file-ident">
                  <IconFile />
                  <span className="pf-file-title" title={activeFile.relPath}>
                    {activeFile.name}
                  </span>
                  {isDirty && (
                    <span
                      className="pf-dirty-dot"
                      data-testid="files-dirty-dot"
                      title={isEn ? 'Unsaved changes' : '有未保存修改'}
                    />
                  )}
                  <span className="pf-lang-pill">
                    {activeFile.isBinary ? activeFile.mimeType : activeFile.language}
                  </span>
                  {saveToast === 'saved' && (
                    <span className="pf-saved-tag" data-testid="files-saved-toast">
                      {isEn ? 'Saved ✓' : '已保存 ✓'}
                    </span>
                  )}
                </div>

                <div className="pf-file-actions">
                  <button
                    type="button"
                    className={`pf-btn pf-quote-btn${saveToast === 'quoted' ? ' is-done' : ''}`}
                    data-testid="files-quote-btn"
                    disabled={!ctx.sessionId}
                    title={
                      isEn
                        ? 'Append file or selected line snippet to chat composer (never auto-sends)'
                        : '将文件或选中行片段引用到对话草稿（不会自动发送）'
                    }
                    onClick={() => void handleQuoteToComposer()}
                  >
                    <IconQuote />
                    <span>{quoteLabel}</span>
                  </button>

                  {!activeFile.isBinary && (
                    <div
                      className="pf-seg"
                      role="group"
                      aria-label={isEn ? 'File mode' : '文件模式'}
                    >
                      {activeFile.language === 'markdown' && (
                        <button
                          type="button"
                          className={viewMode === 'rendered' ? 'is-active' : undefined}
                          data-testid="files-mode-rendered"
                          aria-pressed={viewMode === 'rendered'}
                          onClick={() => setViewMode('rendered')}
                        >
                          {isEn ? 'Render' : '渲染'}
                        </button>
                      )}
                      <button
                        type="button"
                        className={viewMode === 'preview' ? 'is-active' : undefined}
                        data-testid="files-mode-preview"
                        aria-pressed={viewMode === 'preview'}
                        onClick={() => setViewMode('preview')}
                      >
                        {activeFile.language === 'markdown'
                          ? isEn
                            ? 'Code'
                            : '源码'
                          : isEn
                            ? 'Preview'
                            : '预览'}
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          className={viewMode === 'edit' ? 'is-active' : undefined}
                          data-testid="files-mode-edit"
                          aria-pressed={viewMode === 'edit'}
                          onClick={() => {
                            setViewMode('edit');
                            requestAnimationFrame(() => textareaRef.current?.focus());
                          }}
                        >
                          {isEn ? 'Edit' : '编辑'}
                        </button>
                      )}
                    </div>
                  )}

                  {viewMode === 'edit' && canWrite && !activeFile.isBinary && (
                    <button
                      type="button"
                      className="pf-btn is-primary"
                      data-testid="files-save-btn"
                      disabled={!isDirty || saving}
                      title={isEn ? 'Save (Cmd/Ctrl+S)' : '保存（Cmd/Ctrl+S）'}
                      onClick={() => void handleSave(false)}
                    >
                      {saving ? (isEn ? 'Saving…' : '保存中…') : isEn ? 'Save' : '保存'}
                    </button>
                  )}
                </div>
              </div>
            )}

            {conflictBanner && activeFile && (
              <div className="pf-banner is-danger" data-testid="files-conflict-banner">
                <span>
                  {isEn
                    ? 'Conflict (409): this file changed on disk since you opened it.'
                    : '并发冲突（409）：该文件在打开后已被外部修改。'}
                </span>
                <div className="pf-banner-actions">
                  <button
                    type="button"
                    className="pf-btn"
                    data-testid="files-conflict-reload"
                    onClick={() => void openFileNow(activeFile.relPath)}
                  >
                    {isEn ? 'Reload Latest' : '重新加载'}
                  </button>
                  <button
                    type="button"
                    className="pf-btn is-danger"
                    data-testid="files-conflict-overwrite"
                    onClick={() => void handleSave(true)}
                  >
                    {isEn ? 'Overwrite' : '强制覆盖'}
                  </button>
                </div>
              </div>
            )}

            {fileError && (
              <div className="pf-state-card is-error" data-testid="files-error-card">
                <div className="pf-state-title">
                  {fileError.code === 'file_too_large'
                    ? isEn
                      ? 'File exceeds preview size limit'
                      : '文件超过预览大小上限'
                    : fileError.code === 'path_outside_root'
                      ? isEn
                        ? 'Access blocked outside workspace root'
                        : '已拦截工作区根目录外的路径访问'
                      : isEn
                        ? 'Unable to open file'
                        : '无法打开文件'}
                </div>
                <p className="pf-state-desc">{fileError.message}</p>
                {activeRelPath && (
                  <button
                    type="button"
                    className="pf-btn"
                    onClick={() => void openFileNow(activeRelPath)}
                  >
                    {isEn ? 'Retry' : '重试'}
                  </button>
                )}
              </div>
            )}

            {!fileError && fileLoading && !activeFile && (
              <div className="pf-state-card">
                <div className="pf-state-desc">{isEn ? 'Reading file…' : '正在读取文件…'}</div>
              </div>
            )}

            {!fileError && !fileLoading && !activeFile && (
              <div className="pf-state-card" data-testid="files-empty-state">
                <div className="pf-empty-icon" aria-hidden="true">
                  <IconFile />
                </div>
                <div className="pf-state-title">
                  {isEn ? 'Workspace File Explorer' : '工作区文件浏览器'}
                </div>
                <p className="pf-state-desc">
                  {isEn
                    ? 'Select a file from the tree to preview, quote lines into chat, or edit with Cmd/Ctrl+S.'
                    : '从左侧目录树选择文件即可查看代码、框选行号引用到对话，或切换编辑并按 Cmd/Ctrl+S 保存。'}
                </p>
                {workspaceCtx && (
                  <div className="pf-state-meta">
                    <code>{workspaceCtx.root}</code>
                  </div>
                )}
              </div>
            )}

            {!fileError && activeFile && activeFile.isBinary && (
              <div className="pf-state-card" data-testid="files-binary-card">
                <div className="pf-state-title">{activeFile.name}</div>
                <p className="pf-state-desc">
                  {activeFile.previewHint ||
                    (isEn
                      ? 'Binary files cannot be opened in the text editor.'
                      : '二进制文件不支持纯文本编辑。')}
                </p>
                <dl className="pf-meta-grid">
                  <div>
                    <dt>MIME</dt>
                    <dd>{activeFile.mimeType}</dd>
                  </div>
                  <div>
                    <dt>{isEn ? 'Size' : '大小'}</dt>
                    <dd>{formatByteSize(activeFile.size)}</dd>
                  </div>
                  <div>
                    <dt>{isEn ? 'Path' : '路径'}</dt>
                    <dd>{activeFile.relPath}</dd>
                  </div>
                </dl>
              </div>
            )}

            {!fileError && activeFile && !activeFile.isBinary && (
              <div className="pf-viewer-stage">
                {viewMode === 'rendered' && activeFile.language === 'markdown' ? (
                  <MarkdownViewer content={activeFile.content ?? ''} />
                ) : viewMode === 'edit' && canWrite ? (
                  <div className="pf-editor-wrap" data-testid="files-editor-wrap">
                    <div ref={gutterRef} className="pf-editor-gutter" aria-hidden="true">
                      {editorLineNumbers.map((num) => (
                        <div key={num} className="pf-editor-gutter-line">
                          {num}
                        </div>
                      ))}
                    </div>
                    <textarea
                      ref={textareaRef}
                      className="pf-editor-textarea"
                      data-testid="files-editor-textarea"
                      value={draftContent}
                      onChange={(e) => setDraftContent(e.target.value)}
                      onKeyDown={handleEditorKeyDown}
                      onScroll={handleEditorScroll}
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                      aria-label={isEn ? `Edit ${activeFile.name}` : `编辑 ${activeFile.name}`}
                    />
                  </div>
                ) : (
                  <CodeViewer
                    content={activeFile.content ?? ''}
                    language={activeFile.language}
                    selectedRange={selectedRange}
                    onSelectRange={setSelectedRange}
                    locale={ctx.locale}
                  />
                )}
              </div>
            )}

            {activeFile && !fileError && (
              <footer className="pf-status-bar">
                <span className="pf-status-left">
                  {activeFile.relPath}
                  {selectedRange
                    ? ` · ${
                        selectedRange.start === selectedRange.end
                          ? `L${selectedRange.start}`
                          : `L${selectedRange.start}-L${selectedRange.end}`
                      }`
                    : ''}
                </span>
                <span className="pf-status-right">
                  {!activeFile.isBinary && (
                    <>
                      <span>
                        {viewMode === 'edit' ? editorLineNumbers.length : activeFile.lineCount}{' '}
                        {isEn ? 'lines' : '行'}
                      </span>
                      <span aria-hidden="true">·</span>
                    </>
                  )}
                  <span>{formatByteSize(activeFile.size)}</span>
                </span>
              </footer>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
