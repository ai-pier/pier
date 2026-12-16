import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PierSidePaneContext, PierWebPluginHost } from '@ai-pier/core/plugin';
import type {
  PreviewFrameResponse,
  PreviewInteractInput,
  PreviewSessionSummary,
  PreviewSnapshotResponse,
  PreviewTarget,
  PreviewTargetsResponse,
  PreviewViewportMode,
} from '../model.ts';

function isDocumentEnglish(): boolean {
  if (typeof document === 'undefined') return false;
  return /^en\b/i.test(document.documentElement.lang || '');
}

function getErrorInfo(err: unknown): { code?: string; status?: number; message: string } {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; status?: unknown; message?: unknown };
    return {
      code: typeof e.code === 'string' ? e.code : undefined,
      status: typeof e.status === 'number' ? e.status : undefined,
      message: typeof e.message === 'string' && e.message ? e.message : String(err),
    };
  }
  return { message: String(err) };
}

async function copyImageDataUrlToClipboard(dataUrl: string): Promise<'image' | 'text'> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const response = await fetch(dataUrl);
      const blob = await response.blob();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return 'image';
    } catch {
      /* fallback to clipboard text */
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(dataUrl);
  }
  return 'text';
}

function IconBack() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

function IconForward() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

function IconReload({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      className={spinning ? 'pv-spin' : undefined}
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

function IconDesktop() {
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
      <rect x="2" y="4" width="20" height="13" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  );
}

function IconMobile() {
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
      <rect x="6" y="2" width="12" height="20" rx="2.5" />
      <path d="M11 18h2" />
    </svg>
  );
}

function IconCamera() {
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
      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z" />
      <circle cx="12" cy="13" r="3.5" />
    </svg>
  );
}

function IconConsole() {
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
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v5M12 16h.01" />
    </svg>
  );
}

function IconGlobe() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M3 9h18M7 6.5h.01M10 6.5h.01" />
    </svg>
  );
}

function IconGo() {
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
      <path d="M5 12h14M13 5l7 7-7 7" />
    </svg>
  );
}

function IconClose() {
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
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

interface PreviewAppProps {
  ctx: PierSidePaneContext;
  onSessionChange(sessionId: string | null): void;
}

function PreviewWorkbench({ ctx, onSessionChange }: PreviewAppProps) {
  const isEn = ctx.locale === 'en';
  const request = ctx.client.request;

  const [targetsState, setTargetsState] = useState<PreviewTargetsResponse | null>(null);
  const [targetsLoading, setTargetsLoading] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [frame, setFrame] = useState<PreviewFrameResponse | null>(null);
  const [addressInput, setAddressInput] = useState('');
  const [viewport, setViewport] = useState<PreviewViewportMode>('desktop');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ code?: string; status?: number; message: string } | null>(
    null,
  );
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<PreviewSnapshotResponse | null>(null);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [feedback, setFeedback] = useState<string>('');
  const [clickPulse, setClickPulse] = useState<{ x: number; y: number; key: number } | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const inFlightRef = useRef(false);
  const wheelBufferRef = useRef<{
    dx: number;
    dy: number;
    x: number;
    y: number;
    timer: ReturnType<typeof setTimeout> | null;
  }>({ dx: 0, dy: 0, x: 0.5, y: 0.5, timer: null });
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showFeedback = useCallback((msg: string) => {
    setFeedback(msg);
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => setFeedback(''), 2400);
  }, []);

  useEffect(() => {
    onSessionChange(sessionId);
  }, [sessionId, onSessionChange]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      if (wheelBufferRef.current.timer) clearTimeout(wheelBufferRef.current.timer);
    };
  }, []);

  const refreshTargets = useCallback(async () => {
    setTargetsLoading(true);
    try {
      const data = await request<PreviewTargetsResponse>('/api/plugins/preview/targets');
      setTargetsState(data);
    } catch (err) {
      setError(getErrorInfo(err));
    } finally {
      setTargetsLoading(false);
    }
  }, [request]);

  useEffect(() => {
    void refreshTargets();
  }, [refreshTargets]);

  const fetchFrame = useCallback(
    async (id: string, silent = false) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      if (!silent) setBusy(true);
      try {
        const next = await request<PreviewFrameResponse>(
          `/api/plugins/preview/sessions/${encodeURIComponent(id)}/frame`,
        );
        setFrame(next);
        setViewport(next.viewport);
        setAddressInput((prev) =>
          document.activeElement?.getAttribute('data-testid') === 'preview-address-input'
            ? prev
            : next.url,
        );
        setError(null);
      } catch (err) {
        const info = getErrorInfo(err);
        if (info.status === 404) {
          setSessionId(null);
          setFrame(null);
        }
        setError(info);
      } finally {
        inFlightRef.current = false;
        if (!silent) setBusy(false);
      }
    },
    [request],
  );

  // Periodic live refresh when tab is active and in headless mode
  useEffect(() => {
    if (!sessionId || !ctx.isActive || frame?.mode === 'sandbox') return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchFrame(sessionId, true);
    }, 1500);
    return () => clearInterval(timer);
  }, [sessionId, ctx.isActive, frame?.mode, fetchFrame]);

  // Refresh once when tab becomes active again after being backgrounded
  const wasActiveRef = useRef(ctx.isActive);
  useEffect(() => {
    if (ctx.isActive && !wasActiveRef.current && sessionId) {
      void fetchFrame(sessionId, true);
    }
    wasActiveRef.current = ctx.isActive;
  }, [ctx.isActive, sessionId, fetchFrame]);

  const sendInteract = useCallback(
    async (payload: PreviewInteractInput, targetSessionId?: string) => {
      const id = targetSessionId ?? sessionId;
      if (!id) return;
      inFlightRef.current = true;
      setBusy(true);
      try {
        const next = await request<PreviewFrameResponse>(
          `/api/plugins/preview/sessions/${encodeURIComponent(id)}/interact`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
        );
        setFrame(next);
        setViewport(next.viewport);
        setAddressInput(next.url);
        setError(null);
      } catch (err) {
        setError(getErrorInfo(err));
      } finally {
        inFlightRef.current = false;
        setBusy(false);
      }
    },
    [request, sessionId],
  );

  const openTarget = useCallback(
    async (rawTarget: string, desiredViewport?: PreviewViewportMode) => {
      const trimmed = rawTarget.trim();
      if (!trimmed) return;
      const nextViewport = desiredViewport ?? viewport;
      setBusy(true);
      setError(null);
      try {
        if (sessionId) {
          await sendInteract({ type: 'navigate', url: trimmed }, sessionId);
          return;
        }
        const created = await request<PreviewSessionSummary>('/api/plugins/preview/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: trimmed, viewport: nextViewport }),
        });
        setSessionId(created.id);
        setViewport(created.viewport);
        setAddressInput(created.url);
        inFlightRef.current = false;
        await fetchFrame(created.id, false);
        void refreshTargets();
      } catch (err) {
        setError(getErrorInfo(err));
        setBusy(false);
      }
    },
    [viewport, sessionId, sendInteract, request, fetchFrame, refreshTargets],
  );

  const handleAddressSubmit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      void openTarget(addressInput);
    },
    [addressInput, openTarget],
  );

  const handleViewportChange = useCallback(
    (nextViewport: PreviewViewportMode) => {
      setViewport(nextViewport);
      if (sessionId) {
        void sendInteract({ type: 'viewport', viewport: nextViewport });
      }
    },
    [sessionId, sendInteract],
  );

  const handleCanvasClick = useCallback(
    (event: MouseEvent<HTMLImageElement>) => {
      if (!sessionId || frame?.mode !== 'headless') return;
      const img = imgRef.current;
      if (!img) return;
      const rect = img.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
      stageRef.current?.focus({ preventScroll: true });
      setClickPulse({ x, y, key: Date.now() });
      void sendInteract({
        type: 'click',
        x,
        y,
        button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
        clickCount: event.detail >= 2 ? 2 : 1,
      });
    },
    [sessionId, frame?.mode, sendInteract],
  );

  const handleCanvasWheel = useCallback(
    (event: WheelEvent<HTMLDivElement>) => {
      if (!sessionId || frame?.mode !== 'headless') return;
      const img = imgRef.current;
      if (!img) return;
      const rect = img.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
      const buf = wheelBufferRef.current;
      buf.dx += event.deltaX;
      buf.dy += event.deltaY;
      buf.x = x;
      buf.y = y;
      if (!buf.timer) {
        buf.timer = setTimeout(() => {
          const { dx, dy, x: wx, y: wy } = buf;
          buf.dx = 0;
          buf.dy = 0;
          buf.timer = null;
          void sendInteract({ type: 'wheel', x: wx, y: wy, deltaX: dx, deltaY: dy });
        }, 120);
      }
    },
    [sessionId, frame?.mode, sendInteract],
  );

  const handleCanvasKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!sessionId || frame?.mode !== 'headless') return;
      if (
        event.key === 'Shift' ||
        event.key === 'Control' ||
        event.key === 'Alt' ||
        event.key === 'Meta'
      ) {
        return;
      }
      event.stopPropagation();
      const modifiers: string[] = [];
      if (event.ctrlKey) modifiers.push('Control');
      if (event.metaKey) modifiers.push('Meta');
      if (event.altKey) modifiers.push('Alt');
      if (event.shiftKey && event.key.length > 1) modifiers.push('Shift');

      if (modifiers.length === 0 && event.key.length === 1) {
        event.preventDefault();
        void sendInteract({ type: 'type', text: event.key });
        return;
      }
      const keyName = event.key === ' ' ? 'Space' : event.key;
      const combo = modifiers.length ? `${modifiers.join('+')}+${keyName}` : keyName;
      event.preventDefault();
      void sendInteract({ type: 'key', key: combo });
    },
    [sessionId, frame?.mode, sendInteract],
  );

  const handleSnapshot = useCallback(async () => {
    if (!sessionId || snapshotBusy) return;
    setSnapshotBusy(true);
    try {
      const snap = await request<PreviewSnapshotResponse>(
        `/api/plugins/preview/sessions/${encodeURIComponent(sessionId)}/snapshot`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      setSnapshot(snap);
      showFeedback(isEn ? 'Snapshot captured' : '截图已捕获');
    } catch (err) {
      setError(getErrorInfo(err));
    } finally {
      setSnapshotBusy(false);
    }
  }, [sessionId, snapshotBusy, request, showFeedback, isEn]);

  const handleCopySnapshotImage = useCallback(async () => {
    if (!snapshot?.dataUrl) return;
    try {
      const kind = await copyImageDataUrlToClipboard(snapshot.dataUrl);
      showFeedback(
        kind === 'image'
          ? isEn
            ? 'PNG copied to clipboard'
            : 'PNG 截图已复制'
          : isEn
            ? 'Image Data URL copied'
            : '已复制图片 Data URL',
      );
    } catch {
      showFeedback(isEn ? 'Clipboard blocked' : '剪贴板不可用');
    }
  }, [snapshot, showFeedback, isEn]);

  const handleCopyContext = useCallback(async () => {
    if (!snapshot) return;
    try {
      await navigator.clipboard?.writeText(snapshot.contextSnippet);
      showFeedback(isEn ? 'Context copied for Agent' : '已复制页面上下文，可直接粘贴给 Agent');
    } catch {
      showFeedback(isEn ? 'Clipboard blocked' : '剪贴板不可用');
    }
  }, [snapshot, showFeedback, isEn]);

  const handleCloseSession = useCallback(async () => {
    const id = sessionId;
    setSessionId(null);
    setFrame(null);
    setSnapshot(null);
    setError(null);
    if (id) {
      await request(`/api/plugins/preview/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }).catch(() => {});
      void refreshTargets();
    }
  }, [sessionId, request, refreshTargets]);

  const detectedTargets = useMemo<PreviewTarget[]>(
    () => targetsState?.targets ?? [],
    [targetsState],
  );
  const selectedTargetUrl = useMemo(() => {
    if (!frame?.url) return '';
    try {
      const parsed = new URL(frame.url);
      const hit = detectedTargets.find((t) => String(t.port) === parsed.port);
      return hit?.url ?? '';
    } catch {
      return '';
    }
  }, [frame?.url, detectedTargets]);

  const consoleErrorCount = frame?.consoleErrorCount ?? 0;
  const consoleEntries = frame?.consoleErrors ?? [];
  const activeMode = frame?.mode ?? targetsState?.mode ?? 'headless';

  return (
    <div
      className="pv-root"
      data-testid="preview-workbench"
      data-preview-theme={ctx.theme}
      data-preview-mode={activeMode}
    >
      {/* Compact Two-Row Browser Chrome */}
      <header className="pv-toolbar">
        <div className="pv-row pv-row-nav">
          <div className="pv-nav-group" role="group" aria-label={isEn ? 'Navigation' : '导航'}>
            <button
              type="button"
              className="pv-icon-btn"
              data-testid="preview-back"
              disabled={!sessionId || !frame?.canGoBack || busy}
              title={isEn ? 'Back' : '后退'}
              aria-label={isEn ? 'Back' : '后退'}
              onClick={() => void sendInteract({ type: 'back' })}
            >
              <IconBack />
            </button>
            <button
              type="button"
              className="pv-icon-btn"
              data-testid="preview-forward"
              disabled={!sessionId || !frame?.canGoForward || busy}
              title={isEn ? 'Forward' : '前进'}
              aria-label={isEn ? 'Forward' : '前进'}
              onClick={() => void sendInteract({ type: 'forward' })}
            >
              <IconForward />
            </button>
            <button
              type="button"
              className="pv-icon-btn"
              data-testid="preview-reload"
              disabled={!sessionId || busy}
              title={isEn ? 'Reload' : '刷新'}
              aria-label={isEn ? 'Reload' : '刷新'}
              onClick={() => void sendInteract({ type: 'reload' })}
            >
              <IconReload spinning={busy} />
            </button>
          </div>

          <form className="pv-address-form" onSubmit={handleAddressSubmit}>
            <span
              className={
                'pv-status-dot' +
                (sessionId ? (activeMode === 'headless' ? ' is-live' : ' is-sandbox') : ' is-idle')
              }
              title={
                activeMode === 'headless'
                  ? isEn
                    ? 'Headless Chromium viewport'
                    : '无头浏览器远程视口'
                  : isEn
                    ? 'Isolated read-only sandbox'
                    : '隔离只读沙箱模式'
              }
            />
            <input
              type="text"
              className="pv-address-input"
              data-testid="preview-address-input"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              placeholder={isEn ? 'localhost:5173/path' : '输入 localhost:5173/路径'}
              aria-label={isEn ? 'Local dev server URL' : '本地预览地址'}
              spellCheck={false}
              autoComplete="off"
            />
            <button
              type="submit"
              className="pv-go-btn"
              data-testid="preview-go-btn"
              disabled={busy || !addressInput.trim()}
              title={isEn ? 'Open URL' : '打开地址'}
              aria-label={isEn ? 'Open URL' : '打开地址'}
            >
              <IconGo />
            </button>
          </form>
        </div>

        <div className="pv-row pv-row-controls">
          <div className="pv-target-picker">
            <select
              className="pv-target-select"
              data-testid="preview-target-select"
              aria-label={isEn ? 'Detected local dev servers' : '探测到的本地开发端口'}
              value={selectedTargetUrl}
              onChange={(e) => {
                const val = e.target.value;
                if (val) {
                  setAddressInput(val);
                  void openTarget(val);
                }
              }}
            >
              <option value="">
                {detectedTargets.length
                  ? isEn
                    ? `Ports (${detectedTargets.length})`
                    : `本地端口 (${detectedTargets.length})`
                  : isEn
                    ? 'No local ports'
                    : '未探测到端口'}
              </option>
              {detectedTargets.map((target) => (
                <option key={target.port} value={target.url}>
                  :{target.port} · {target.label.replace(` · :${target.port}`, '')}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="pv-icon-btn pv-icon-btn-sm"
              data-testid="preview-refresh-targets"
              disabled={targetsLoading}
              title={isEn ? 'Rescan localhost ports' : '重新探测本机端口'}
              aria-label={isEn ? 'Rescan localhost ports' : '重新探测本机端口'}
              onClick={() => void refreshTargets()}
            >
              <IconReload spinning={targetsLoading} />
            </button>
          </div>

          <div className="pv-controls-right">
            <div className="pv-seg" role="group" aria-label={isEn ? 'Viewport size' : '视口规格'}>
              <button
                type="button"
                className={viewport === 'desktop' ? 'is-active' : undefined}
                data-testid="preview-viewport-desktop"
                aria-pressed={viewport === 'desktop'}
                title={isEn ? 'Desktop (1280×800)' : '桌面视口 (1280×800)'}
                aria-label={isEn ? 'Desktop viewport' : '桌面视口'}
                onClick={() => handleViewportChange('desktop')}
              >
                <IconDesktop />
              </button>
              <button
                type="button"
                className={viewport === 'mobile' ? 'is-active' : undefined}
                data-testid="preview-viewport-mobile"
                aria-pressed={viewport === 'mobile'}
                title={isEn ? 'Mobile (390×844)' : '手机视口 (390×844)'}
                aria-label={isEn ? 'Mobile viewport' : '手机视口'}
                onClick={() => handleViewportChange('mobile')}
              >
                <IconMobile />
              </button>
            </div>

            <button
              type="button"
              className={
                'pv-pill-btn pv-console-pill' +
                (consoleErrorCount > 0 ? ' is-danger' : '') +
                (consoleOpen ? ' is-open' : '')
              }
              data-testid="preview-console-pill"
              aria-expanded={consoleOpen}
              title={isEn ? 'Toggle console diagnostics' : '展开控制台报错'}
              onClick={() => setConsoleOpen((prev) => !prev)}
            >
              <IconConsole />
              <span className="pv-num">{consoleErrorCount}</span>
            </button>

            <button
              type="button"
              className="pv-pill-btn pv-snapshot-btn"
              data-testid="preview-snapshot-btn"
              disabled={!sessionId || snapshotBusy}
              title={isEn ? 'Capture PNG snapshot' : '捕获当前视口截图'}
              onClick={() => void handleSnapshot()}
            >
              <IconCamera />
              <span className="pv-btn-label">{isEn ? 'Snap' : '截图'}</span>
            </button>
          </div>
        </div>

        {busy && <div className="pv-loading-bar" aria-hidden="true" />}
      </header>

      {/* Feedback Toast Strip */}
      {feedback && (
        <div className="pv-feedback" role="status" data-testid="preview-feedback">
          {feedback}
        </div>
      )}

      {/* Error Alert Banner */}
      {error && (
        <div
          className="pv-error-banner"
          role="alert"
          data-testid="preview-error"
          data-error-code={error.code ?? ''}
          data-error-status={error.status ?? ''}
        >
          <div className="pv-error-text">
            <strong>
              {error.code === 'preview_target_forbidden'
                ? isEn
                  ? 'Blocked by loopback security policy'
                  : '安全策略已拦截'
                : isEn
                  ? 'Preview error'
                  : '预览异常'}
            </strong>
            <span>{error.message}</span>
          </div>
          <button
            type="button"
            className="pv-icon-btn pv-icon-btn-sm"
            aria-label={isEn ? 'Dismiss error' : '关闭提示'}
            onClick={() => setError(null)}
          >
            <IconClose />
          </button>
        </div>
      )}

      {/* Sandbox Fallback Banner */}
      {frame?.mode === 'sandbox' && (
        <div className="pv-sandbox-banner" data-testid="preview-sandbox-banner">
          <span>
            {isEn
              ? 'Read-only isolated sandbox fallback (Headless Chromium unavailable).'
              : '只读安全沙箱兜底模式（宿主机未启用无头浏览器，已完全隔离脚本与同源 Cookie）。'}
          </span>
        </div>
      )}

      {/* Main Viewport Stage */}
      <div className="pv-stage" data-viewport={viewport}>
        {!sessionId || !frame ? (
          <div className="pv-empty" data-testid="preview-empty">
            <div className="pv-empty-head">
              <span className="pv-empty-icon">
                <IconGlobe />
              </span>
              <div>
                <h3 className="pv-empty-title">
                  {isEn ? 'Local Dev Preview' : '本机开发服务预览'}
                </h3>
                <p className="pv-empty-sub">
                  {isEn
                    ? 'Loopback-only isolated preview (127.0.0.1 / localhost) with remote click, scroll, keyboard & PNG snapshot.'
                    : '仅限本机回环地址（127.0.0.1 / localhost），支持无头远程交互、桌面/手机视口切换与一键截图。'}
                </p>
              </div>
            </div>

            <div className="pv-mode-chip" data-testid="preview-engine-status">
              <span
                className={
                  'pv-status-dot ' +
                  (targetsState?.headlessAvailable === false ? 'is-sandbox' : 'is-live')
                }
              />
              <span>
                {targetsState?.headlessAvailable === false
                  ? isEn
                    ? 'Sandbox fallback mode (Chromium not detected)'
                    : '沙箱兜底模式（未检测到 Chromium）'
                  : isEn
                    ? 'Headless Chromium engine ready'
                    : '无头浏览器远程视口已就绪'}
              </span>
            </div>

            <div className="pv-targets-section">
              <div className="pv-targets-header">
                <span>{isEn ? 'Detected local servers' : '探测到的本机开发服务'}</span>
                <button
                  type="button"
                  className="pv-link-btn"
                  disabled={targetsLoading}
                  onClick={() => void refreshTargets()}
                >
                  {targetsLoading ? (isEn ? 'Scanning…' : '探测中…') : isEn ? 'Rescan' : '重新扫描'}
                </button>
              </div>
              {detectedTargets.length > 0 ? (
                <ul className="pv-target-list" data-testid="preview-target-list">
                  {detectedTargets.map((target) => (
                    <li key={target.port} className="pv-target-item">
                      <div className="pv-target-meta">
                        <span className="pv-target-port">:{target.port}</span>
                        <span className="pv-target-label">
                          {target.label.replace(` · :${target.port}`, '')}
                        </span>
                        {target.httpStatus !== undefined && (
                          <span className="pv-target-http">{target.httpStatus}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="pv-open-btn"
                        data-testid={`preview-open-port-${target.port}`}
                        disabled={busy}
                        onClick={() => {
                          setAddressInput(target.url);
                          void openTarget(target.url);
                        }}
                      >
                        {isEn ? 'Open' : '打开'}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="pv-no-targets">
                  {isEn
                    ? 'No HTTP dev server detected yet. Enter a local port or URL above (e.g. localhost:5173).'
                    : '暂未探测到本机 HTTP 开发服务，可直接在上方地址栏输入端口号或地址（如 localhost:5173）。'}
                </div>
              )}
            </div>
          </div>
        ) : frame.mode === 'sandbox' && frame.sandbox ? (
          <div className={'pv-viewport-shell is-' + viewport}>
            <iframe
              className="pv-sandbox-iframe"
              data-testid="preview-sandbox-iframe"
              sandbox=""
              referrerPolicy="no-referrer"
              title={frame.title || frame.url}
              srcDoc={frame.sandbox.html}
            />
          </div>
        ) : (
          <div
            ref={stageRef}
            className={'pv-viewport-shell is-' + viewport}
            data-testid="preview-canvas"
            data-viewport={viewport}
            tabIndex={0}
            aria-label={isEn ? 'Interactive remote browser viewport' : '远程交互预览画布'}
            onWheel={handleCanvasWheel}
            onKeyDown={handleCanvasKeyDown}
          >
            <div className="pv-frame-wrap">
              {frame.imageDataUrl && (
                <img
                  ref={imgRef}
                  className="pv-frame-img"
                  data-testid="preview-frame-img"
                  src={frame.imageDataUrl}
                  alt={frame.title || frame.url}
                  draggable={false}
                  onClick={handleCanvasClick}
                />
              )}
              {clickPulse && (
                <span
                  key={clickPulse.key}
                  className="pv-click-pulse"
                  style={{
                    left: `${(clickPulse.x * 100).toFixed(2)}%`,
                    top: `${(clickPulse.y * 100).toFixed(2)}%`,
                  }}
                  aria-hidden="true"
                />
              )}
            </div>
            <div className="pv-stage-footer">
              <span className="pv-stage-title" title={frame.title || frame.url}>
                {frame.title || frame.url}
              </span>
              <span className="pv-stage-dims">
                {frame.width}×{frame.height}
              </span>
              <button
                type="button"
                className="pv-link-btn"
                data-testid="preview-close-session"
                onClick={() => void handleCloseSession()}
              >
                {isEn ? 'Disconnect' : '关闭页面'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Snapshot Drawer Card */}
      {snapshot && (
        <section className="pv-snapshot-card" data-testid="preview-snapshot-card">
          <div className="pv-snapshot-head">
            <span className="pv-snapshot-heading">
              {isEn ? 'Captured Snapshot' : '已捕获页面截图'}
            </span>
            <button
              type="button"
              className="pv-icon-btn pv-icon-btn-sm"
              aria-label={isEn ? 'Close snapshot' : '关闭截图卡片'}
              onClick={() => setSnapshot(null)}
            >
              <IconClose />
            </button>
          </div>
          <div className="pv-snapshot-body">
            {snapshot.dataUrl && (
              <img
                className="pv-snapshot-thumb"
                data-testid="preview-snapshot-img"
                src={snapshot.dataUrl}
                alt={snapshot.title}
              />
            )}
            <div className="pv-snapshot-info">
              <div className="pv-snapshot-title" title={snapshot.title}>
                {snapshot.title}
              </div>
              <div className="pv-snapshot-url" title={snapshot.url}>
                {snapshot.url}
              </div>
              <div className="pv-snapshot-actions">
                {snapshot.dataUrl && (
                  <button
                    type="button"
                    className="pv-action-chip"
                    data-testid="preview-copy-image"
                    onClick={() => void handleCopySnapshotImage()}
                  >
                    {isEn ? 'Copy PNG' : '复制截图'}
                  </button>
                )}
                <button
                  type="button"
                  className="pv-action-chip"
                  data-testid="preview-copy-context"
                  onClick={() => void handleCopyContext()}
                >
                  {isEn ? 'Copy context' : '复制上下文'}
                </button>
                {snapshot.dataUrl && (
                  <a
                    className="pv-action-chip"
                    href={snapshot.dataUrl}
                    download={`preview-${snapshot.viewport}.png`}
                  >
                    {isEn ? 'Download' : '下载'}
                  </a>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Collapsible Console Diagnostics Drawer */}
      {consoleOpen && (
        <section className="pv-console-drawer" data-testid="preview-console-drawer">
          <div className="pv-console-head">
            <span>
              {isEn
                ? `Console & Security Log (${consoleEntries.length})`
                : `控制台与拦截日志 (${consoleEntries.length})`}
            </span>
            <div className="pv-console-actions">
              {sessionId && consoleEntries.length > 0 && (
                <button
                  type="button"
                  className="pv-link-btn"
                  onClick={() => void sendInteract({ type: 'clear-console' })}
                >
                  {isEn ? 'Clear' : '清空'}
                </button>
              )}
              <button
                type="button"
                className="pv-icon-btn pv-icon-btn-sm"
                aria-label={isEn ? 'Close console' : '收起控制台'}
                onClick={() => setConsoleOpen(false)}
              >
                <IconClose />
              </button>
            </div>
          </div>
          {consoleEntries.length === 0 ? (
            <div className="pv-console-empty">
              {isEn ? 'No console errors or blocked requests.' : '暂无控制台报错或安全拦截记录。'}
            </div>
          ) : (
            <ul className="pv-console-list">
              {consoleEntries.map((entry, idx) => (
                <li key={`${entry.at}-${idx}`} className={'pv-console-item is-' + entry.level}>
                  <span className="pv-console-badge">{entry.level}</span>
                  <span className="pv-console-msg">{entry.text}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

export function register(host: PierWebPluginHost) {
  return host.registerSidePaneTab({
    id: 'preview',
    title: isDocumentEnglish() ? 'Browser' : '浏览器',
    icon: 'browser',
    order: 30,
    keepMounted: true,
    mount(container, initialCtx) {
      let root: Root | null = createRoot(container);
      let activeSessionId: string | null = null;
      let latestCtx = initialCtx;

      const handleSessionChange = (id: string | null) => {
        activeSessionId = id;
      };

      const render = (ctx: PierSidePaneContext) => {
        latestCtx = ctx;
        root?.render(<PreviewWorkbench ctx={ctx} onSessionChange={handleSessionChange} />);
      };

      render(initialCtx);

      return {
        update(nextCtx) {
          render(nextCtx);
        },
        dispose() {
          const closingId = activeSessionId;
          activeSessionId = null;
          if (closingId) {
            void latestCtx.client
              .request(`/api/plugins/preview/sessions/${encodeURIComponent(closingId)}`, {
                method: 'DELETE',
              })
              .catch(() => {});
          }
          const currentRoot = root;
          root = null;
          currentRoot?.unmount();
        },
      };
    },
  });
}
