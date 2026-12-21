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
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import {
  formatPickedElementMarkdown,
  formatSnapshotComposerMarkdown,
  type PreviewDeviceSummary,
  type PreviewDevicesResponse,
  type PreviewFrameResponse,
  type PreviewInteractInput,
  type PreviewPickedElement,
  type PreviewSessionSummary,
  type PreviewSnapshotResponse,
  type PreviewStreamTicketResponse,
  type PreviewTarget,
  type PreviewTargetsResponse,
  type PreviewViewportMode,
} from '../model.ts';
import { resolvePreviewWsUrl } from './ws-url.ts';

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

function IconCrosshair() {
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
      <circle cx="12" cy="12" r="7" />
      <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
    </svg>
  );
}

function IconAttach() {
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
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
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

interface PreviewCommandBridge {
  canAttachScreenshot(): boolean;
  canPickElement(): boolean;
  attachScreenshot(): Promise<void>;
  togglePickElement(): void;
}

interface PreviewAppProps {
  ctx: PierSidePaneContext;
  onSessionChange(sessionId: string | null): void;
  commandBridge: { current: PreviewCommandBridge };
}

function PreviewWorkbench({ ctx, onSessionChange, commandBridge }: PreviewAppProps) {
  const isEn = ctx.locale === 'en';
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const request = ctx.client.request;

  const [devices, setDevices] = useState<PreviewDeviceSummary[]>([]);
  const [localDeviceId, setLocalDeviceId] = useState<string>('');
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(ctx.deviceId ?? '');
  const manualDeviceOverrideRef = useRef(false);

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
  const [attachBusy, setAttachBusy] = useState(false);
  const [pickMode, setPickMode] = useState(false);
  const [hoveredEl, setHoveredEl] = useState<PreviewPickedElement | null>(null);
  const [pickBusy, setPickBusy] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [feedback, setFeedback] = useState<string>('');
  const [clickPulse, setClickPulse] = useState<{ x: number; y: number; key: number } | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const inFlightRef = useRef(false);
  const inspectInFlightRef = useRef(false);
  const lastInspectAtRef = useRef(0);
  const inspectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingHoverRef = useRef<{ x: number; y: number } | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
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
    feedbackTimerRef.current = setTimeout(() => setFeedback(''), 2600);
  }, []);

  useEffect(() => {
    onSessionChange(sessionId);
  }, [sessionId, onSessionChange]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      if (wheelBufferRef.current.timer) clearTimeout(wheelBufferRef.current.timer);
      if (inspectTimerRef.current) clearTimeout(inspectTimerRef.current);
    };
  }, []);

  // Follow active session's deviceId automatically when no preview session is open and user didn't override.
  useEffect(() => {
    if (sessionId || manualDeviceOverrideRef.current) return;
    if (ctx.deviceId) {
      setSelectedDeviceId(ctx.deviceId);
    } else if (localDeviceId) {
      setSelectedDeviceId(localDeviceId);
    }
  }, [ctx.deviceId, localDeviceId, sessionId]);

  // Cancel pick mode on Escape key globally while panel is active.
  useEffect(() => {
    if (!pickMode) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPickMode(false);
        setHoveredEl(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pickMode]);

  const effectiveDeviceId = selectedDeviceId || ctx.deviceId || localDeviceId || '';

  const refreshDevices = useCallback(async () => {
    try {
      const res = await request<PreviewDevicesResponse>('/api/plugins/preview/devices');
      setDevices(res.devices);
      setLocalDeviceId(res.localDeviceId);
      setSelectedDeviceId((prev) => {
        if (prev && res.devices.some((d) => d.id === prev)) return prev;
        if (ctx.deviceId && res.devices.some((d) => d.id === ctx.deviceId)) return ctx.deviceId;
        return res.localDeviceId || res.devices[0]?.id || '';
      });
    } catch {
      /* targets endpoint will surface auth/access errors */
    }
  }, [request, ctx.deviceId]);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  const refreshTargets = useCallback(
    async (explicitDeviceId?: string) => {
      const targetDev = explicitDeviceId ?? effectiveDeviceId;
      setTargetsLoading(true);
      try {
        const query = targetDev ? '?deviceId=' + encodeURIComponent(targetDev) : '';
        const data = await request<PreviewTargetsResponse>('/api/plugins/preview/targets' + query);
        setTargetsState(data);
        if (data.devices) {
          setDevices(data.devices);
          const local = data.devices.find((d) => d.local);
          if (local) setLocalDeviceId(local.id);
        }
        setError(null);
      } catch (err) {
        setError(getErrorInfo(err));
      } finally {
        setTargetsLoading(false);
      }
    },
    [request, effectiveDeviceId],
  );

  useEffect(() => {
    void refreshTargets(effectiveDeviceId || undefined);
  }, [refreshTargets, effectiveDeviceId]);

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
        if (info.status === 404 || info.status === 503) {
          setSessionId(null);
          setFrame(null);
          setPickMode(false);
          setHoveredEl(null);
        }
        setError(info);
      } finally {
        inFlightRef.current = false;
        if (!silent) setBusy(false);
      }
    },
    [request],
  );

  // Live frame streaming via WebSocket bridged to `openDeviceStream('frames')`, with graceful
  // polling fallback if WS is unavailable. Automatically disconnects when tab is backgrounded.
  useEffect(() => {
    if (!sessionId || !ctx.isActive || frame?.mode === 'sandbox') {
      setWsConnected(false);
      return;
    }
    let cancelled = false;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;

    const startPollingFallback = () => {
      if (cancelled || fallbackTimer) return;
      fallbackTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        void fetchFrame(sessionId, true);
      }, 1500);
    };

    const connectStream = async () => {
      try {
        const ticket = await request<PreviewStreamTicketResponse>(
          `/api/plugins/preview/sessions/${encodeURIComponent(sessionId)}/stream-ticket`,
          { method: 'POST' },
        );
        if (cancelled) return;
        const url = resolvePreviewWsUrl(ticket.wsPath, ticket.ticket, import.meta.url);
        const ws = new WebSocket(url);
        wsRef.current = ws;

        ws.addEventListener('open', () => {
          if (cancelled) {
            ws.close();
            return;
          }
          setWsConnected(true);
        });

        ws.addEventListener('message', (event) => {
          if (cancelled || typeof event.data !== 'string') return;
          try {
            const msg = JSON.parse(event.data) as {
              type?: string;
              frame?: PreviewFrameResponse;
              reason?: string;
              code?: string;
              message?: string;
            };
            if (msg.type === 'frame' && msg.frame) {
              const next = msg.frame;
              setFrame(next);
              setViewport(next.viewport);
              setAddressInput((prev) =>
                document.activeElement?.getAttribute('data-testid') === 'preview-address-input'
                  ? prev
                  : next.url,
              );
            } else if (msg.type === 'closed') {
              setWsConnected(false);
              if (
                msg.reason === 'device_disconnected' ||
                msg.reason === 'device offline' ||
                msg.code === 'preview_session_not_found'
              ) {
                setSessionId(null);
                setFrame(null);
                setPickMode(false);
                setHoveredEl(null);
                setError({
                  code: msg.code || 'device_offline',
                  status: 503,
                  message: isEn
                    ? 'Remote device disconnected; preview session was cleaned up.'
                    : '远端设备连接已断开，已自动清理预览会话。',
                });
              }
            }
          } catch {
            /* ignore malformed ws frame */
          }
        });

        ws.addEventListener('close', (ev) => {
          if (wsRef.current === ws) wsRef.current = null;
          setWsConnected(false);
          if (cancelled) return;
          if (ev.code === 4001) {
            setSessionId(null);
            setFrame(null);
            setPickMode(false);
            setHoveredEl(null);
            setError({
              code: 'device_offline',
              status: 503,
              message: isEn
                ? 'Remote device went offline; preview session closed.'
                : '远端设备已离线，预览会话已清理。',
            });
            return;
          }
          startPollingFallback();
        });

        ws.addEventListener('error', () => {
          if (!cancelled) startPollingFallback();
        });
      } catch {
        startPollingFallback();
      }
    };

    void connectStream();

    return () => {
      cancelled = true;
      setWsConnected(false);
      if (fallbackTimer) clearInterval(fallbackTimer);
      const sock = wsRef.current;
      wsRef.current = null;
      if (
        sock &&
        (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING)
      ) {
        sock.close(1000, 'tab inactive or unmounted');
      }
    };
  }, [sessionId, ctx.isActive, frame?.mode, request, fetchFrame, isEn]);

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
          body: JSON.stringify({
            ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
            url: trimmed,
            viewport: nextViewport,
          }),
        });
        setSessionId(created.id);
        setViewport(created.viewport);
        setAddressInput(created.url);
        inFlightRef.current = false;
        await fetchFrame(created.id, false);
        void refreshTargets(effectiveDeviceId || undefined);
      } catch (err) {
        setError(getErrorInfo(err));
        setBusy(false);
      }
    },
    [viewport, sessionId, effectiveDeviceId, sendInteract, request, fetchFrame, refreshTargets],
  );

  const handleCloseSession = useCallback(async () => {
    const id = sessionId;
    setSessionId(null);
    setFrame(null);
    setSnapshot(null);
    setPickMode(false);
    setHoveredEl(null);
    setError(null);
    if (id) {
      await request(`/api/plugins/preview/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }).catch(() => {});
      void refreshTargets(effectiveDeviceId || undefined);
    }
  }, [sessionId, effectiveDeviceId, request, refreshTargets]);

  const handleDeviceChange = useCallback(
    async (nextDeviceId: string) => {
      manualDeviceOverrideRef.current = true;
      if (sessionId) {
        const closing = sessionId;
        setSessionId(null);
        setFrame(null);
        setSnapshot(null);
        setPickMode(false);
        setHoveredEl(null);
        await request(`/api/plugins/preview/sessions/${encodeURIComponent(closing)}`, {
          method: 'DELETE',
        }).catch(() => {});
      }
      setSelectedDeviceId(nextDeviceId);
      setError(null);
      await refreshTargets(nextDeviceId || undefined);
    },
    [sessionId, request, refreshTargets],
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
      setHoveredEl(null);
      if (sessionId) {
        void sendInteract({ type: 'viewport', viewport: nextViewport });
      }
    },
    [sessionId, sendInteract],
  );

  const runInspect = useCallback(
    async (x: number, y: number): Promise<PreviewPickedElement | null> => {
      if (!sessionId) return null;
      return request<PreviewPickedElement>(
        `/api/plugins/preview/sessions/${encodeURIComponent(sessionId)}/inspect`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ x, y }),
        },
      );
    },
    [request, sessionId],
  );

  const scheduleHoverInspect = useCallback(
    (x: number, y: number) => {
      pendingHoverRef.current = { x, y };
      const execute = async () => {
        if (inspectInFlightRef.current || !pendingHoverRef.current) return;
        const coords = pendingHoverRef.current;
        pendingHoverRef.current = null;
        inspectInFlightRef.current = true;
        lastInspectAtRef.current = Date.now();
        try {
          const hit = await runInspect(coords.x, coords.y);
          if (hit?.found) {
            setHoveredEl(hit);
          } else {
            setHoveredEl(null);
          }
        } catch {
          /* ignore transient hover errors */
        } finally {
          inspectInFlightRef.current = false;
          if (pendingHoverRef.current) {
            inspectTimerRef.current = setTimeout(() => {
              void execute();
            }, 90);
          }
        }
      };

      const elapsed = Date.now() - lastInspectAtRef.current;
      if (elapsed >= 110 && !inspectInFlightRef.current) {
        void execute();
      } else if (!inspectTimerRef.current) {
        inspectTimerRef.current = setTimeout(
          () => {
            inspectTimerRef.current = null;
            void execute();
          },
          Math.max(40, 110 - elapsed),
        );
      }
    },
    [runInspect],
  );

  const handleCanvasMouseMove = useCallback(
    (event: MouseEvent<HTMLImageElement>) => {
      if (!pickMode || !sessionId || frame?.mode !== 'headless') return;
      const img = imgRef.current;
      if (!img) return;
      const rect = img.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
      scheduleHoverInspect(x, y);
    },
    [pickMode, sessionId, frame?.mode, scheduleHoverInspect],
  );

  const handleCanvasMouseLeave = useCallback(() => {
    pendingHoverRef.current = null;
    if (pickMode) setHoveredEl(null);
  }, [pickMode]);

  const handlePickElementClick = useCallback(
    async (x: number, y: number) => {
      if (!sessionId || pickBusy) return;
      setPickBusy(true);
      try {
        const hit = await runInspect(x, y);
        if (!hit || !hit.found) {
          showFeedback(isEn ? 'No element detected at that point' : '未在该位置定位到页面元素');
          return;
        }
        const markdown = formatPickedElementMarkdown(hit);
        await ctxRef.current.appendComposerContext({ markdown, focus: true });
        setPickMode(false);
        setHoveredEl(null);
        const label = hit.selector || `<${hit.tag ?? 'element'}>`;
        showFeedback(
          isEn
            ? `Added ${label} to composer draft`
            : `已将元素 ${label} 回填至输入框草稿（未发送）`,
        );
      } catch (err) {
        setError(getErrorInfo(err));
      } finally {
        setPickBusy(false);
      }
    },
    [sessionId, pickBusy, runInspect, showFeedback, isEn],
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

      if (pickMode) {
        event.preventDefault();
        event.stopPropagation();
        void handlePickElementClick(x, y);
        return;
      }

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
    [sessionId, frame?.mode, pickMode, handlePickElementClick, sendInteract],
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
      if (!sessionId || frame?.mode !== 'headless' || pickMode) return;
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
    [sessionId, frame?.mode, pickMode, sendInteract],
  );

  const attachSnapshotToComposer = useCallback(
    async (snap: PreviewSnapshotResponse) => {
      const markdown = formatSnapshotComposerMarkdown({
        title: snap.title,
        url: snap.url,
        viewport: snap.viewport,
        width: snap.width,
        height: snap.height,
        consoleErrorCount: snap.consoleErrorCount,
        deviceName: snap.deviceName,
      });
      await ctxRef.current.appendComposerContext({
        markdown,
        ...(snap.dataUrl
          ? {
              images: [
                {
                  name: `preview-${snap.viewport}.png`,
                  mimeType: 'image/png',
                  dataUrl: snap.dataUrl,
                },
              ],
            }
          : {}),
        focus: true,
      });
      showFeedback(
        isEn ? 'Screenshot attached to composer draft' : '已将预览截图附到对话草稿（未发送）',
      );
    },
    [showFeedback, isEn],
  );

  const handleSendScreenshotToComposer = useCallback(async () => {
    if (!sessionId || attachBusy) return;
    setAttachBusy(true);
    try {
      const snap = await request<PreviewSnapshotResponse>(
        `/api/plugins/preview/sessions/${encodeURIComponent(sessionId)}/snapshot`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      await attachSnapshotToComposer(snap);
    } catch (err) {
      setError(getErrorInfo(err));
    } finally {
      setAttachBusy(false);
    }
  }, [sessionId, attachBusy, request, attachSnapshotToComposer]);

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

  // Keep command bridge synced without re-registering commands on every render.
  commandBridge.current = {
    canAttachScreenshot: () => Boolean(sessionId && ctxRef.current.sessionId),
    canPickElement: () =>
      Boolean(sessionId && frame?.mode === 'headless' && ctxRef.current.sessionId),
    attachScreenshot: () => handleSendScreenshotToComposer(),
    togglePickElement: () => {
      setPickMode((prev) => {
        if (prev) setHoveredEl(null);
        return !prev;
      });
    },
  };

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

  const activeDevice = useMemo(
    () => devices.find((d) => d.id === effectiveDeviceId),
    [devices, effectiveDeviceId],
  );
  const activeDeviceLabel =
    frame?.deviceName ||
    activeDevice?.name ||
    targetsState?.deviceName ||
    (isEn ? 'Local Hub' : '本机');
  const isRemoteDevice = activeDevice ? !activeDevice.local : frame?.local === false;

  const consoleErrorCount = frame?.consoleErrorCount ?? 0;
  const consoleEntries = frame?.consoleErrors ?? [];
  const activeMode = frame?.mode ?? targetsState?.mode ?? 'headless';
  const canPickElement = Boolean(sessionId && frame?.mode === 'headless' && ctx.sessionId);
  const canSendScreenshot = Boolean(sessionId && ctx.sessionId);

  const highlightRect = hoveredEl?.found ? hoveredEl.rect : undefined;
  const highlightLabel = hoveredEl?.found
    ? `${hoveredEl.selector || `<${hoveredEl.tag ?? 'el'}>`}${
        highlightRect ? ` · ${highlightRect.width}×${highlightRect.height}` : ''
      }`
    : '';

  return (
    <div
      className="pv-root"
      data-testid="preview-workbench"
      data-preview-theme={ctx.theme}
      data-preview-mode={activeMode}
      data-preview-stream={wsConnected ? 'ws' : 'poll'}
      data-preview-device={effectiveDeviceId}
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
                    ? `Headless viewport (${activeDeviceLabel})`
                    : `无头浏览器远程视口（${activeDeviceLabel}）`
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
          <div className="pv-pickers">
            {devices.length > 0 && (
              <PierSelect
                className="pv-device-select"
                variant="compact"
                locale={isEn ? 'en' : 'zh'}
                testId="preview-device-select"
                ariaLabel={isEn ? 'Target device' : '目标设备'}
                title={isEn ? 'Target device' : '选择目标设备'}
                value={effectiveDeviceId}
                options={devices.map((dev) => {
                  const tag = dev.local
                    ? isEn
                      ? 'Local'
                      : '本机'
                    : !dev.online
                      ? isEn
                        ? 'Offline'
                        : '离线'
                      : !dev.previewSupported
                        ? isEn
                          ? 'No Plugin'
                          : '未装插件'
                        : isEn
                          ? 'Remote'
                          : '远端';
                  return {
                    value: dev.id,
                    label: `${dev.name} (${tag})`,
                    disabled: !dev.online || !dev.previewSupported,
                  };
                })}
                onChange={(next) => void handleDeviceChange(next)}
              />
            )}

            <div className="pv-target-picker">
              <PierSelect
                className="pv-target-select"
                variant="compact"
                locale={isEn ? 'en' : 'zh'}
                testId="preview-target-select"
                ariaLabel={isEn ? 'Detected dev servers' : '探测到的开发端口'}
                title={isEn ? 'Detected dev servers' : '选择探测到的开发端口'}
                value={selectedTargetUrl}
                options={[
                  {
                    value: '',
                    label: detectedTargets.length
                      ? isEn
                        ? `Ports (${detectedTargets.length})`
                        : `端口 (${detectedTargets.length})`
                      : isEn
                        ? 'No ports'
                        : '无端口',
                  },
                  ...detectedTargets.map((target) => ({
                    value: target.url,
                    label: `:${target.port} · ${target.label.replace(` · :${target.port}`, '')}`,
                  })),
                ]}
                onChange={(val) => {
                  if (val) {
                    setAddressInput(val);
                    void openTarget(val);
                  }
                }}
              />
              <button
                type="button"
                className="pv-icon-btn pv-icon-btn-sm"
                data-testid="preview-refresh-targets"
                disabled={targetsLoading}
                title={isEn ? 'Rescan device loopback ports' : '重新探测目标设备端口'}
                aria-label={isEn ? 'Rescan device loopback ports' : '重新探测目标设备端口'}
                onClick={() => void refreshTargets(effectiveDeviceId || undefined)}
              >
                <IconReload spinning={targetsLoading} />
              </button>
            </div>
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
              className={'pv-pill-btn pv-pick-btn' + (pickMode ? ' is-active' : '')}
              data-testid="preview-pick-element-btn"
              aria-pressed={pickMode}
              disabled={!canPickElement || pickBusy}
              title={
                canPickElement
                  ? isEn
                    ? 'Pick element and append CSS selector to composer draft'
                    : '选元素并提取选择器与位置回填至输入框（不发送）'
                  : isEn
                    ? 'Pick Element requires an active headless preview and session'
                    : '选元素需要开启无头预览并处于对话会话中'
              }
              onClick={() => {
                setPickMode((prev) => {
                  if (prev) setHoveredEl(null);
                  return !prev;
                });
              }}
            >
              <IconCrosshair />
              <span className="pv-btn-label">{isEn ? 'Pick' : '选元素'}</span>
            </button>

            <button
              type="button"
              className="pv-pill-btn pv-attach-btn"
              data-testid="preview-send-screenshot-btn"
              disabled={!canSendScreenshot || attachBusy}
              title={
                isEn
                  ? 'Capture current viewport and attach PNG + URL to composer draft'
                  : '截取当前预览画布并附到对话草稿（不自动发送）'
              }
              onClick={() => void handleSendScreenshotToComposer()}
            >
              <IconAttach />
              <span className="pv-btn-label">{isEn ? 'Attach' : '附到对话'}</span>
            </button>

            <button
              type="button"
              className="pv-pill-btn pv-snapshot-btn"
              data-testid="preview-snapshot-btn"
              disabled={!sessionId || snapshotBusy}
              title={isEn ? 'Capture PNG snapshot card' : '捕获当前视口截图'}
              onClick={() => void handleSnapshot()}
            >
              <IconCamera />
              <span className="pv-btn-label">{isEn ? 'Snap' : '截图'}</span>
            </button>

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
          </div>
        </div>

        {busy && <div className="pv-loading-bar" aria-hidden="true" />}
      </header>

      {/* Pick Element Active Hint Strip */}
      {pickMode && (
        <div className="pv-pick-banner" role="status" data-testid="preview-pick-banner">
          <span>
            {isEn
              ? 'Hover to inspect an element, click to insert its CSS selector into the composer draft (Esc to cancel).'
              : '悬停高亮目标元素，点击将 CSS 选择器与位置回填至输入框草稿（按 Esc 退出）。'}
          </span>
          <button
            type="button"
            className="pv-link-btn"
            data-testid="preview-pick-cancel"
            onClick={() => {
              setPickMode(false);
              setHoveredEl(null);
            }}
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
        </div>
      )}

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
              : '只读安全沙箱兜底模式（目标设备未启用无头浏览器，已完全隔离脚本与同源 Cookie）。'}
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
              <div className="pv-empty-copy">
                <h3 className="pv-empty-title">
                  {isRemoteDevice
                    ? isEn
                      ? `Remote Dev Preview · ${activeDeviceLabel}`
                      : `跨设备开发预览 · ${activeDeviceLabel}`
                    : isEn
                      ? 'Local Dev Preview'
                      : '本机开发服务预览'}
                </h3>
                <p className="pv-empty-sub">
                  {isRemoteDevice
                    ? isEn
                      ? 'Tunneling loopback dev servers over Pier device streams — no public port or manual SSH tunnel required.'
                      : '通过 Pier 跨设备隧道安全预览远端回环服务，无需暴露公网端口或手工 SSH 隧道。'
                    : isEn
                      ? 'Loopback-only isolated preview (127.0.0.1 / localhost) with remote interaction, element picker & composer screenshot.'
                      : '仅限回环地址（127.0.0.1 / localhost），支持远程交互、选元素与截图一键回填草稿。'}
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
                    ? `Headless Chromium ready · ${activeDeviceLabel}`
                    : `无头浏览器远程视口已就绪 · ${activeDeviceLabel}`}
              </span>
            </div>

            <div className="pv-targets-section">
              <div className="pv-targets-header">
                <span>
                  {isRemoteDevice
                    ? isEn
                      ? `Detected servers on ${activeDeviceLabel}`
                      : `探测到的远端开发服务（${activeDeviceLabel}）`
                    : isEn
                      ? 'Detected local servers'
                      : '探测到的本机开发服务'}
                </span>
                <button
                  type="button"
                  className="pv-link-btn"
                  disabled={targetsLoading}
                  onClick={() => void refreshTargets(effectiveDeviceId || undefined)}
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
                    ? 'No HTTP dev server detected yet. Enter a loopback port or URL above (e.g. localhost:5173).'
                    : '暂未探测到 HTTP 开发服务，可直接在上方地址栏输入端口号或地址（如 localhost:5173）。'}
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
            <div className="pv-stage-footer">
              <span className="pv-stage-device" title={activeDeviceLabel}>
                {activeDeviceLabel}
              </span>
              <span className="pv-stage-title" title={frame.title || frame.url}>
                {frame.title || frame.url}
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
        ) : (
          <div
            ref={stageRef}
            className={'pv-viewport-shell is-' + viewport}
            data-testid="preview-canvas"
            data-viewport={viewport}
            data-pick-mode={pickMode ? 'true' : 'false'}
            tabIndex={0}
            aria-label={isEn ? 'Interactive remote browser viewport' : '远程交互预览画布'}
            onWheel={handleCanvasWheel}
            onKeyDown={handleCanvasKeyDown}
          >
            <div className="pv-frame-wrap">
              {frame.imageDataUrl && (
                <img
                  ref={imgRef}
                  className={'pv-frame-img' + (pickMode ? ' is-picking' : '')}
                  data-testid="preview-frame-img"
                  src={frame.imageDataUrl}
                  alt={frame.title || frame.url}
                  draggable={false}
                  onMouseMove={handleCanvasMouseMove}
                  onMouseLeave={handleCanvasMouseLeave}
                  onClick={handleCanvasClick}
                />
              )}
              {pickMode && highlightRect && (
                <div
                  className="pv-pick-highlight"
                  data-testid="preview-pick-highlight"
                  style={{
                    left: `${(highlightRect.nx * 100).toFixed(2)}%`,
                    top: `${(highlightRect.ny * 100).toFixed(2)}%`,
                    width: `${(highlightRect.nw * 100).toFixed(2)}%`,
                    height: `${(highlightRect.nh * 100).toFixed(2)}%`,
                  }}
                  aria-hidden="true"
                >
                  <span className={'pv-pick-tag' + (highlightRect.ny < 0.08 ? ' is-inside' : '')}>
                    {highlightLabel}
                  </span>
                </div>
              )}
              {clickPulse && !pickMode && (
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
              <span
                className={'pv-stage-device' + (isRemoteDevice ? ' is-remote' : '')}
                data-testid="preview-stage-device"
                title={activeDeviceLabel}
              >
                {activeDeviceLabel}
              </span>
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
                {ctx.sessionId && (
                  <button
                    type="button"
                    className="pv-action-chip is-primary"
                    data-testid="preview-snapshot-to-composer"
                    onClick={() => void attachSnapshotToComposer(snapshot)}
                  >
                    {isEn ? 'Attach to Composer' : '附到对话'}
                  </button>
                )}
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
      const commandBridge: { current: PreviewCommandBridge } = {
        current: {
          canAttachScreenshot: () => false,
          canPickElement: () => false,
          attachScreenshot: async () => {},
          togglePickElement: () => {},
        },
      };

      const isInitialEn = initialCtx.locale === 'en';
      const offCommands: Array<() => void> = [];
      if (typeof initialCtx.registerCommand === 'function') {
        offCommands.push(
          initialCtx.registerCommand({
            id: 'attach-screenshot',
            title: isInitialEn
              ? 'Preview: Attach Screenshot to Composer'
              : '预览：将当前截图附到对话草稿',
            subtitle: isInitialEn
              ? 'Capture active preview viewport and attach PNG + URL to draft'
              : '截取当前预览画布与 URL/视口信息，安全回填草稿（不发送）',
            group: isInitialEn ? 'Preview' : '浏览器预览',
            when: () => commandBridge.current.canAttachScreenshot(),
            run: () => commandBridge.current.attachScreenshot(),
          }),
        );
        offCommands.push(
          initialCtx.registerCommand({
            id: 'toggle-pick-element',
            title: isInitialEn ? 'Preview: Pick Element for Composer' : '预览：选元素回填输入框',
            subtitle: isInitialEn
              ? 'Hover and click an element in preview to copy its CSS selector to draft'
              : '悬停高亮页面元素并点击提取 CSS 选择器与位置回填草稿',
            group: isInitialEn ? 'Preview' : '浏览器预览',
            when: () => commandBridge.current.canPickElement(),
            run: () => commandBridge.current.togglePickElement(),
          }),
        );
      }

      const handleSessionChange = (id: string | null) => {
        activeSessionId = id;
      };

      const render = (ctx: PierSidePaneContext) => {
        latestCtx = ctx;
        root?.render(
          <PreviewWorkbench
            ctx={ctx}
            onSessionChange={handleSessionChange}
            commandBridge={commandBridge}
          />,
        );
      };

      render(initialCtx);

      return {
        update(nextCtx) {
          render(nextCtx);
        },
        dispose() {
          for (const off of offCommands) {
            try {
              off();
            } catch {
              /* ignore */
            }
          }
          offCommands.length = 0;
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
