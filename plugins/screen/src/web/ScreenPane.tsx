import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import type { PierSidePaneContext } from '@ai-pier/core/plugin';
import type {
  LoopbackHost,
  ScreenTarget,
  ScreenTargetsResponse,
  ScreenTicketResponse,
} from '../model.ts';
import { keyboardEventToKeysym } from './keysym.ts';
import {
  RfbCanvasClient,
  type RfbConnectionState,
  type RfbDesktopInfo,
  type RfbMetrics,
} from './rfb-client.ts';

interface ScreenPaneProps {
  ctx: PierSidePaneContext;
  wsUrlFor: (ticket: string) => string;
}

const CUSTOM_TARGET_KEY = '__custom__';

function domButtonsToRfbMask(buttons: number, fallbackButton?: number): number {
  let mask = 0;
  if (buttons & 1) mask |= 1; // Left
  if (buttons & 4) mask |= 2; // Middle
  if (buttons & 2) mask |= 4; // Right
  if (mask === 0 && fallbackButton !== undefined) {
    if (fallbackButton === 0) mask = 1;
    else if (fallbackButton === 1) mask = 2;
    else if (fallbackButton === 2) mask = 4;
  }
  return mask;
}

function getCopy(isEn: boolean) {
  return {
    title: isEn ? 'Remote Screen' : '远程屏幕',
    statusConnected: isEn ? 'Connected' : '已连接',
    statusConnecting: isEn ? 'Connecting' : '连接中',
    statusAuth: isEn ? 'Auth required' : '等待认证',
    statusError: isEn ? 'Error' : '连接异常',
    statusDisconnected: isEn ? 'Disconnected' : '未连接',
    viewOnly: isEn ? 'View-Only' : '只读观摩',
    interactive: isEn ? 'Interactive' : '可交互',
    switchToInteractive: isEn
      ? 'Switch to interactive control (keyboard & mouse)'
      : '切换为可交互控制（开启键鼠输入）',
    switchToViewOnly: isEn
      ? 'Switch to server-enforced View-Only mode'
      : '切换为服务端强约束只读模式',
    noControlPerm: isEn
      ? 'Interactive control requires admin or session reply permission'
      : '需要管理员或当前会话 reply 权限才可开启交互控制',
    scaleFit: isEn ? 'Fit' : '自适应',
    scaleActual: '1:1',
    captureBtn: isEn ? 'Capture to Chat' : '截屏回传对话',
    captureTitle: isEn
      ? 'Export current frame as PNG and insert into Composer draft (never auto-sends)'
      : '将当前画面导出 PNG 填入输入框草稿（绝不自动发送）',
    connect: isEn ? 'Connect' : '连接',
    disconnect: isEn ? 'Disconnect' : '断开',
    rescan: isEn ? 'Rescan' : '重扫',
    refreshFrame: isEn ? 'Refresh' : '刷新',
    endpointLabel: isEn ? 'Endpoint' : '端点',
    customEndpoint: isEn ? 'Custom loopback port…' : '自定义环回端口…',
    portPlaceholder: isEn ? 'Port (5900-5999)' : '端口 (5900-5999)',
    localDevice: isEn ? 'Local Hub' : '本机',
    remoteDevice: isEn ? 'Remote' : '远端',
    authTitle: isEn ? 'VNC Password Required' : '需要 VNC 密码认证',
    authHint: isEn
      ? 'Used only in memory for RFB DES challenge-response. Never saved to disk or storage.'
      : '密码仅在内存中用于 RFB DES 挑战认证，绝不落盘或写入浏览器存储。',
    authPlaceholder: isEn ? 'Enter VNC password' : '输入 VNC 密码',
    authSubmit: isEn ? 'Authenticate' : '确认认证',
    cancel: isEn ? 'Cancel' : '取消',
    emptyTitle: isEn ? 'No loopback VNC service detected' : '未检测到本机环回 VNC 服务',
    emptySubtitle: isEn
      ? 'Start a loopback-only VNC server on the target device (no inbound firewall ports needed), then rescan:'
      : '在目标设备上启动仅监听环回地址的 VNC 服务（无需开放任何入站防火墙端口），然后重新扫描：',
    emptyOfflineTitle: isEn ? 'Target device is offline' : '目标设备当前离线',
    emptyOfflineDesc: isEn
      ? 'Bring the remote DeviceNode online to probe and stream its loopback VNC displays.'
      : '请待远端设备上线后再探测并连接其环回 VNC 桌面。',
    emptyUnavailableTitle: isEn
      ? 'Screen plugin not enabled on device'
      : '目标设备未启用 Screen 插件',
    emptyUnavailableDesc: isEn
      ? 'Install and enable @ai-pier/plugin-screen on the target DeviceNode to tunnel loopback VNC displays.'
      : '请在目标 DeviceNode 上启用 @ai-pier/plugin-screen 以开启跨设备远程屏幕隧道。',
    disconnectedHint: isEn
      ? 'Disconnected from VNC endpoint. Select a target and click Connect to resume.'
      : '已断开远程屏幕连接，选择端点后点击「连接」即可恢复。',
    copy: isEn ? 'Copy' : '复制',
    copied: isEn ? 'Copied' : '已复制',
    captureToast: (w: number, h: number) =>
      isEn
        ? `Added ${w}×${h} screenshot to Composer draft (not auto-sent)`
        : `已将 ${w}×${h} 屏幕截图填入草稿（未自动发送）`,
    capturePrompt: (device: string, endpoint: string, w: number, h: number, desktop: string) =>
      isEn
        ? `[Remote Screen Capture] ${device} · ${endpoint} (${w}×${h}${desktop ? ` · ${desktop}` : ''})\nPlease inspect the UI issue shown in this screenshot:`
        : `[远程屏幕截图] ${device} · ${endpoint}（${w}×${h}${desktop ? ` · ${desktop}` : ''}）\n请结合这张实时画面协助分析当前界面状态：`,
    invalidPort: isEn
      ? 'Enter a valid loopback port number (1–65535).'
      : '请输入合法的环回端口号（1–65535）。',
    noSession: isEn
      ? 'Select a session to observe its device screen.'
      : '请先选择一个会话以观测对应设备屏幕。',
    loadingTargets: isEn ? 'Probing loopback VNC endpoints…' : '正在探测环回 VNC 端点…',
    readOnlyHint: isEn ? 'Server-enforced Read-Only' : '服务端强约束只读',
    interactiveHint: isEn ? 'Click canvas to send keyboard & mouse' : '点击画布即可输入键鼠操作',
  };
}

const STARTUP_SNIPPETS = [
  {
    id: 'x11vnc',
    label: 'Linux X11 (x11vnc)',
    cmd: 'x11vnc -localhost -display :0 -rfbport 5900 -shared',
  },
  {
    id: 'tigervnc',
    label: 'Linux Headless (TigerVNC)',
    cmd: 'tigervncserver -localhost yes :1',
  },
  {
    id: 'wayvnc',
    label: 'Linux Wayland (wayvnc)',
    cmd: 'wayvnc 127.0.0.1 5900',
  },
] as const;

export function ScreenPane({ ctx, wsUrlFor }: ScreenPaneProps) {
  const isEn = ctx.locale === 'en';
  const copy = useMemo(() => getCopy(isEn), [isEn]);

  const [targetsData, setTargetsData] = useState<ScreenTargetsResponse | null>(null);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [targetsError, setTargetsError] = useState<string | null>(null);

  const [selectedTargetKey, setSelectedTargetKey] = useState<string>('');
  const [customHost, setCustomHost] = useState<LoopbackHost>('127.0.0.1');
  const [customPort, setCustomPort] = useState<string>('5900');

  const [readOnly, setReadOnly] = useState<boolean>(true);
  const [scaleMode, setScaleMode] = useState<'fit' | 'actual'>('fit');
  const [connState, setConnState] = useState<RfbConnectionState>('disconnected');
  const [connError, setConnError] = useState<string | null>(null);
  const [desktopInfo, setDesktopInfo] = useState<RfbDesktopInfo | null>(null);
  const [metrics, setMetrics] = useState<RfbMetrics>({
    firstFrameMs: null,
    framesRendered: 0,
    bytesReceived: 0,
    rectanglesRendered: 0,
  });

  const [passwordInput, setPasswordInput] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [stageBounds, setStageBounds] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<RfbCanvasClient | null>(null);
  const connectSeqRef = useRef(0);
  const userDisconnectedRef = useRef(false);
  const toastTimerRef = useRef<number | undefined>(undefined);
  const activeEndpointRef = useRef<{ host: LoopbackHost; port: number } | null>(null);
  const pendingMoveRef = useRef<{ buttons: number; x: number; y: number } | null>(null);
  const moveRafRef = useRef<number | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== undefined) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 3200);
  }, []);

  const disconnectCurrent = useCallback((markManual: boolean) => {
    connectSeqRef.current += 1;
    if (markManual) {
      userDisconnectedRef.current = true;
    }
    if (moveRafRef.current !== null) {
      window.cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    pendingMoveRef.current = null;
    const existing = rfbRef.current;
    rfbRef.current = null;
    existing?.disconnect();
    setPasswordInput('');
    setDesktopInfo(null);
    setMetrics({
      firstFrameMs: null,
      framesRendered: 0,
      bytesReceived: 0,
      rectanglesRendered: 0,
    });
    setConnState('disconnected');
  }, []);

  const resolveEndpoint = useCallback(
    (
      key: string,
      targets: readonly ScreenTarget[],
    ): { host: LoopbackHost; port: number } | null => {
      if (key === CUSTOM_TARGET_KEY) {
        const parsed = Number.parseInt(customPort.trim(), 10);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
          return null;
        }
        return { host: customHost, port: parsed };
      }
      const found = targets.find((item) => item.id === key);
      if (found) {
        return { host: found.host, port: found.port };
      }
      return null;
    },
    [customHost, customPort],
  );

  const connectToEndpoint = useCallback(
    async (endpoint: { host: LoopbackHost; port: number }, nextReadOnly: boolean) => {
      if (!ctx.sessionId) return;
      const canvas = canvasRef.current;
      if (!canvas) return;

      disconnectCurrent(false);
      userDisconnectedRef.current = false;
      const seq = ++connectSeqRef.current;
      activeEndpointRef.current = endpoint;
      setConnError(null);
      setConnState('connecting');
      setDesktopInfo(null);
      setMetrics({
        firstFrameMs: null,
        framesRendered: 0,
        bytesReceived: 0,
        rectanglesRendered: 0,
      });

      try {
        const ticketRes = await ctx.client.request<ScreenTicketResponse>(
          '/api/plugins/screen/ticket',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sessionId: ctx.sessionId,
              host: endpoint.host,
              port: endpoint.port,
              readOnly: nextReadOnly,
            }),
          },
        );
        if (connectSeqRef.current !== seq) return;

        const rfb = new RfbCanvasClient(canvas, {
          readOnly: ticketRes.readOnly,
          callbacks: {
            onStateChange(nextState, detail) {
              if (connectSeqRef.current !== seq) return;
              setConnState(nextState);
              if (nextState === 'error' && detail) {
                setConnError(detail);
              } else if (nextState === 'connected' || nextState === 'connecting') {
                setConnError(null);
              }
            },
            onAuthRequired() {
              if (connectSeqRef.current !== seq) return;
              setPasswordInput('');
            },
            onReady(info) {
              if (connectSeqRef.current !== seq) return;
              setDesktopInfo(info);
            },
            onResize(width, height) {
              if (connectSeqRef.current !== seq) return;
              setDesktopInfo((prev) =>
                prev ? { ...prev, width, height } : { width, height, name: '', serverVersion: '' },
              );
            },
            onFrame(nextMetrics) {
              if (connectSeqRef.current !== seq) return;
              setMetrics(nextMetrics);
            },
            onClose(code, reason) {
              if (connectSeqRef.current !== seq) return;
              if (code !== 1000 && reason) {
                setConnError(reason);
              }
            },
          },
        });
        rfbRef.current = rfb;
        rfb.connect(wsUrlFor(ticketRes.ticket));
      } catch (err) {
        if (connectSeqRef.current !== seq) return;
        setConnState('error');
        setConnError(err instanceof Error ? err.message : String(err));
      }
    },
    [ctx.client, ctx.sessionId, disconnectCurrent, wsUrlFor],
  );

  const fetchTargets = useCallback(
    async (autoConnectFirst: boolean) => {
      if (!ctx.sessionId) {
        setTargetsData(null);
        return;
      }
      setLoadingTargets(true);
      setTargetsError(null);
      try {
        const qs = new URLSearchParams({ sessionId: ctx.sessionId });
        const data = await ctx.client.request<ScreenTargetsResponse>(
          `/api/plugins/screen/targets?${qs.toString()}`,
        );
        setTargetsData(data);
        if (data.targets.length > 0) {
          const nextKey =
            selectedTargetKey &&
            (selectedTargetKey === CUSTOM_TARGET_KEY ||
              data.targets.some((t) => t.id === selectedTargetKey))
              ? selectedTargetKey
              : data.targets[0].id;
          setSelectedTargetKey(nextKey);
          if (autoConnectFirst && !userDisconnectedRef.current && nextKey !== CUSTOM_TARGET_KEY) {
            const first = data.targets.find((t) => t.id === nextKey) ?? data.targets[0];
            void connectToEndpoint({ host: first.host, port: first.port }, true);
          }
        } else {
          setSelectedTargetKey(CUSTOM_TARGET_KEY);
        }
      } catch (err) {
        setTargetsError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingTargets(false);
      }
    },
    [connectToEndpoint, ctx.client, ctx.sessionId, selectedTargetKey],
  );

  // Re-probe when switching sessions; always reset to safe View-Only mode.
  useEffect(() => {
    disconnectCurrent(false);
    userDisconnectedRef.current = false;
    setReadOnly(true);
    setSelectedTargetKey('');
    setDesktopInfo(null);
    setConnError(null);
    if (!ctx.sessionId) {
      setTargetsData(null);
      return;
    }
    let cancelled = false;
    setLoadingTargets(true);
    setTargetsError(null);
    const qs = new URLSearchParams({ sessionId: ctx.sessionId });
    ctx.client
      .request<ScreenTargetsResponse>(`/api/plugins/screen/targets?${qs.toString()}`)
      .then((data) => {
        if (cancelled) return;
        setTargetsData(data);
        if (data.targets.length > 0) {
          const first = data.targets[0];
          setSelectedTargetKey(first.id);
          void connectToEndpoint({ host: first.host, port: first.port }, true);
        } else {
          setSelectedTargetKey(CUSTOM_TARGET_KEY);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setTargetsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingTargets(false);
      });
    return () => {
      cancelled = true;
    };
    // Intentionally keyed on sessionId so re-renders do not reset active tunnels.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.sessionId]);

  // Measure viewport container for crisp aspect-locked Fit scaling.
  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setStageBounds({
        width: Math.max(0, Math.floor(rect.width)),
        height: Math.max(0, Math.floor(rect.height)),
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Cleanup on unmount.
  useEffect(() => {
    return () => {
      disconnectCurrent(false);
      if (toastTimerRef.current !== undefined) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, [disconnectCurrent]);

  const handleConnectClick = useCallback(() => {
    const endpoint = resolveEndpoint(selectedTargetKey, targetsData?.targets ?? []);
    if (!endpoint) {
      setConnError(copy.invalidPort);
      return;
    }
    void connectToEndpoint(endpoint, readOnly);
  }, [
    connectToEndpoint,
    copy.invalidPort,
    readOnly,
    resolveEndpoint,
    selectedTargetKey,
    targetsData,
  ]);

  const handleToggleMode = useCallback(() => {
    if (readOnly && targetsData && !targetsData.canControl) return;
    const nextReadOnly = !readOnly;
    setReadOnly(nextReadOnly);
    if (
      activeEndpointRef.current &&
      (connState === 'connected' || connState === 'connecting' || connState === 'authenticating')
    ) {
      void connectToEndpoint(activeEndpointRef.current, nextReadOnly);
    }
  }, [connState, connectToEndpoint, readOnly, targetsData]);

  const handleTargetChange = useCallback(
    (nextKey: string) => {
      setSelectedTargetKey(nextKey);
      setConnError(null);
      if (nextKey !== CUSTOM_TARGET_KEY) {
        const found = targetsData?.targets.find((item) => item.id === nextKey);
        if (found) {
          void connectToEndpoint({ host: found.host, port: found.port }, readOnly);
        }
      }
    },
    [connectToEndpoint, readOnly, targetsData],
  );

  const handleAuthSubmit = useCallback(
    (ev: FormEvent) => {
      ev.preventDefault();
      const pwd = passwordInput;
      setPasswordInput('');
      rfbRef.current?.submitPassword(pwd);
    },
    [passwordInput],
  );

  const handleCaptureToComposer = useCallback(async () => {
    const canvas = canvasRef.current;
    if (!canvas || !desktopInfo || desktopInfo.width <= 0 || desktopInfo.height <= 0) return;
    try {
      const dataUrl = canvas.toDataURL('image/png');
      const endpoint = activeEndpointRef.current
        ? `${activeEndpointRef.current.host}:${activeEndpointRef.current.port}`
        : selectedTargetKey;
      const deviceLabel = targetsData?.deviceName || copy.localDevice;
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      await ctx.appendComposerContext({
        text: copy.capturePrompt(
          deviceLabel,
          endpoint,
          desktopInfo.width,
          desktopInfo.height,
          desktopInfo.name,
        ),
        images: [
          {
            name: `screen-${ts}.png`,
            mimeType: 'image/png',
            dataUrl,
          },
        ],
        focus: true,
      });
      showToast(copy.captureToast(desktopInfo.width, desktopInfo.height));
    } catch (err) {
      setConnError(err instanceof Error ? err.message : String(err));
    }
  }, [copy, ctx, desktopInfo, selectedTargetKey, showToast, targetsData]);

  const mapPointerToFb = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas || !desktopInfo || desktopInfo.width <= 0 || desktopInfo.height <= 0) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const relX = (clientX - rect.left) / rect.width;
      const relY = (clientY - rect.top) / rect.height;
      const x = Math.max(0, Math.min(desktopInfo.width - 1, Math.round(relX * desktopInfo.width)));
      const y = Math.max(
        0,
        Math.min(desktopInfo.height - 1, Math.round(relY * desktopInfo.height)),
      );
      return { x, y };
    },
    [desktopInfo],
  );

  const handlePointerDown = useCallback(
    (ev: ReactPointerEvent<HTMLCanvasElement>) => {
      if (readOnly || connState !== 'connected') return;
      ev.currentTarget.focus({ preventScroll: true });
      const pt = mapPointerToFb(ev.clientX, ev.clientY);
      if (!pt) return;
      const mask = domButtonsToRfbMask(ev.buttons, ev.button);
      rfbRef.current?.sendPointerEvent(mask, pt.x, pt.y);
    },
    [connState, mapPointerToFb, readOnly],
  );

  const handlePointerUp = useCallback(
    (ev: ReactPointerEvent<HTMLCanvasElement>) => {
      if (readOnly || connState !== 'connected') return;
      const pt = mapPointerToFb(ev.clientX, ev.clientY);
      if (!pt) return;
      const mask = domButtonsToRfbMask(ev.buttons);
      rfbRef.current?.sendPointerEvent(mask, pt.x, pt.y);
    },
    [connState, mapPointerToFb, readOnly],
  );

  const handlePointerMove = useCallback(
    (ev: ReactPointerEvent<HTMLCanvasElement>) => {
      if (readOnly || connState !== 'connected') return;
      const pt = mapPointerToFb(ev.clientX, ev.clientY);
      if (!pt) return;
      pendingMoveRef.current = {
        buttons: domButtonsToRfbMask(ev.buttons),
        x: pt.x,
        y: pt.y,
      };
      if (moveRafRef.current === null) {
        moveRafRef.current = window.requestAnimationFrame(() => {
          moveRafRef.current = null;
          const next = pendingMoveRef.current;
          pendingMoveRef.current = null;
          if (next) {
            rfbRef.current?.sendPointerEvent(next.buttons, next.x, next.y);
          }
        });
      }
    },
    [connState, mapPointerToFb, readOnly],
  );

  const handleWheel = useCallback(
    (ev: ReactWheelEvent<HTMLCanvasElement>) => {
      if (readOnly || connState !== 'connected') return;
      const pt = mapPointerToFb(ev.clientX, ev.clientY);
      if (!pt) return;
      ev.preventDefault();
      const wheelBit = ev.deltaY < 0 ? 8 : 16;
      const baseMask = domButtonsToRfbMask(ev.buttons);
      rfbRef.current?.sendPointerEvent(baseMask | wheelBit, pt.x, pt.y);
      rfbRef.current?.sendPointerEvent(baseMask, pt.x, pt.y);
    },
    [connState, mapPointerToFb, readOnly],
  );

  const handleKeyDown = useCallback(
    (ev: ReactKeyboardEvent<HTMLCanvasElement>) => {
      if (readOnly || connState !== 'connected') return;
      const keysym = keyboardEventToKeysym(ev.nativeEvent);
      if (keysym === undefined) return;
      if (ev.key !== 'F12') {
        ev.preventDefault();
        ev.stopPropagation();
      }
      rfbRef.current?.sendKeyEvent(true, keysym);
    },
    [connState, readOnly],
  );

  const handleKeyUp = useCallback(
    (ev: ReactKeyboardEvent<HTMLCanvasElement>) => {
      if (readOnly || connState !== 'connected') return;
      const keysym = keyboardEventToKeysym(ev.nativeEvent);
      if (keysym === undefined) return;
      if (ev.key !== 'F12') {
        ev.preventDefault();
        ev.stopPropagation();
      }
      rfbRef.current?.sendKeyEvent(false, keysym);
    },
    [connState, readOnly],
  );

  const handleCopySnippet = useCallback((id: string, cmd: string) => {
    void navigator.clipboard?.writeText(cmd).catch(() => {});
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === id ? null : prev));
    }, 1800);
  }, []);

  // Compute crisp aspect-locked CSS dimensions in Fit mode so canvas bounding box matches framebuffer 1:1.
  const canvasStyle = useMemo(() => {
    const fbW = desktopInfo?.width ?? 0;
    const fbH = desktopInfo?.height ?? 0;
    if (fbW <= 0 || fbH <= 0) return undefined;
    if (scaleMode === 'actual') {
      return { width: `${fbW}px`, height: `${fbH}px` };
    }
    const availW = Math.max(120, stageBounds.width - 16);
    const availH = Math.max(120, stageBounds.height - 16);
    const scale = Math.min(availW / fbW, availH / fbH, 1);
    return {
      width: `${Math.max(1, Math.floor(fbW * scale))}px`,
      height: `${Math.max(1, Math.floor(fbH * scale))}px`,
    };
  }, [desktopInfo, scaleMode, stageBounds]);

  const statusLabel =
    connState === 'connected'
      ? copy.statusConnected
      : connState === 'connecting'
        ? copy.statusConnecting
        : connState === 'authenticating'
          ? copy.statusAuth
          : connState === 'error'
            ? copy.statusError
            : copy.statusDisconnected;

  const isBusy =
    connState === 'connected' || connState === 'connecting' || connState === 'authenticating';
  const canCapture =
    connState === 'connected' && Boolean(desktopInfo) && metrics.framesRendered > 0;
  const canSwitchInteractive = targetsData?.canControl !== false;
  const targets = targetsData?.targets ?? [];
  const showCanvas = connState === 'connected' && Boolean(desktopInfo);

  return (
    <div
      className="pier-screen"
      data-pier-theme={ctx.theme}
      data-testid="pier-screen-pane"
      data-screen-status={connState}
      data-screen-mode={readOnly ? 'readonly' : 'interactive'}
      data-screen-frames={String(metrics.framesRendered)}
    >
      {/* Row 1: Primary status + mode + scale + Capture to Chat */}
      <div className="pier-screen-bar">
        <div className="pier-screen-meta">
          <span className={`pier-screen-status is-${connState}`} data-testid="screen-status">
            <i aria-hidden="true" />
            <span>{statusLabel}</span>
          </span>
          {targetsData && (
            <span className="pier-screen-badge" title={targetsData.deviceName}>
              {targetsData.local ? copy.localDevice : copy.remoteDevice}
            </span>
          )}
          {desktopInfo && desktopInfo.width > 0 && (
            <span className="pier-screen-dims" data-testid="screen-dims">
              {desktopInfo.width}×{desktopInfo.height}
            </span>
          )}
          {metrics.firstFrameMs !== null && (
            <span className="pier-screen-dims" data-testid="screen-first-frame-ms">
              {Math.round(metrics.firstFrameMs)}ms
            </span>
          )}
        </div>

        <div className="pier-screen-actions">
          <button
            type="button"
            className={`pier-screen-btn ${readOnly ? 'is-readonly' : 'is-interactive'}`}
            data-testid="screen-mode-toggle"
            disabled={readOnly && !canSwitchInteractive}
            title={
              readOnly
                ? canSwitchInteractive
                  ? copy.switchToInteractive
                  : copy.noControlPerm
                : copy.switchToViewOnly
            }
            onClick={handleToggleMode}
          >
            {readOnly ? copy.viewOnly : copy.interactive}
          </button>

          <button
            type="button"
            className="pier-screen-btn"
            data-testid="screen-scale-toggle"
            onClick={() => setScaleMode((prev) => (prev === 'fit' ? 'actual' : 'fit'))}
          >
            {scaleMode === 'fit' ? copy.scaleFit : copy.scaleActual}
          </button>

          <button
            type="button"
            className="pier-screen-btn is-primary"
            data-testid="screen-capture-btn"
            disabled={!canCapture}
            title={copy.captureTitle}
            onClick={() => void handleCaptureToComposer()}
          >
            {copy.captureBtn}
          </button>
        </div>
      </div>

      {/* Row 2: Endpoint selector + Connect / Disconnect + Rescan */}
      <div className="pier-screen-subbar">
        <select
          className="pier-screen-select"
          aria-label={copy.endpointLabel}
          data-testid="screen-target-select"
          value={selectedTargetKey || CUSTOM_TARGET_KEY}
          disabled={!ctx.sessionId || loadingTargets}
          onChange={(ev) => handleTargetChange(ev.target.value)}
        >
          {targets.map((target) => (
            <option key={target.id} value={target.id}>
              {target.label}
              {target.rfbVersion ? ` · ${target.rfbVersion}` : ''}
            </option>
          ))}
          <option value={CUSTOM_TARGET_KEY}>{copy.customEndpoint}</option>
        </select>

        {selectedTargetKey === CUSTOM_TARGET_KEY && (
          <div className="pier-screen-custom">
            <select
              className="pier-screen-host-select"
              aria-label="Loopback host"
              value={customHost}
              onChange={(ev) => setCustomHost(ev.target.value as LoopbackHost)}
            >
              <option value="127.0.0.1">127.0.0.1</option>
              <option value="::1">::1</option>
            </select>
            <input
              type="number"
              min={1}
              max={65535}
              className="pier-screen-port-input"
              aria-label={copy.portPlaceholder}
              placeholder="5900"
              value={customPort}
              onChange={(ev) => setCustomPort(ev.target.value)}
            />
          </div>
        )}

        <div className="pier-screen-subactions">
          {isBusy ? (
            <>
              {connState === 'connected' && (
                <button
                  type="button"
                  className="pier-screen-btn"
                  data-testid="screen-refresh-btn"
                  onClick={() => rfbRef.current?.requestFullRefresh()}
                >
                  {copy.refreshFrame}
                </button>
              )}
              <button
                type="button"
                className="pier-screen-btn is-danger"
                data-testid="screen-disconnect-btn"
                onClick={() => disconnectCurrent(true)}
              >
                {copy.disconnect}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="pier-screen-btn"
              data-testid="screen-connect-btn"
              disabled={!ctx.sessionId}
              onClick={handleConnectClick}
            >
              {copy.connect}
            </button>
          )}

          <button
            type="button"
            className="pier-screen-btn"
            data-testid="screen-rescan-btn"
            disabled={!ctx.sessionId || loadingTargets}
            onClick={() => void fetchTargets(false)}
          >
            {copy.rescan}
          </button>
        </div>
      </div>

      {/* Transient toast or error notices */}
      {toast && (
        <div className="pier-screen-toast" role="status" data-testid="screen-toast">
          {toast}
        </div>
      )}

      {(connError || targetsError) && (
        <div className="pier-screen-error" role="alert" data-testid="screen-error">
          <span>{connError || targetsError}</span>
        </div>
      )}

      {/* Viewport stage */}
      <div
        ref={stageRef}
        className={`pier-screen-stage ${scaleMode === 'actual' ? 'is-actual' : 'is-fit'}`}
        data-testid="screen-stage"
      >
        {/* Canvas stays mounted so RfbCanvasClient can bind directly on connect */}
        <canvas
          ref={canvasRef}
          tabIndex={0}
          data-testid="screen-canvas"
          className={`pier-screen-canvas ${showCanvas ? 'is-visible' : 'is-hidden'} ${readOnly ? 'is-readonly' : 'is-interactive'}`}
          style={canvasStyle}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerMove={handlePointerMove}
          onWheel={handleWheel}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onContextMenu={(ev) => {
            if (!readOnly && connState === 'connected') ev.preventDefault();
          }}
        />

        {/* VNC Auth Password Modal (in-memory only) */}
        {connState === 'authenticating' && (
          <form
            className="pier-screen-auth-card"
            data-testid="screen-auth-form"
            onSubmit={handleAuthSubmit}
          >
            <h4>{copy.authTitle}</h4>
            <p>{copy.authHint}</p>
            <input
              type="password"
              autoComplete="off"
              autoFocus
              className="pier-screen-auth-input"
              data-testid="screen-auth-input"
              placeholder={copy.authPlaceholder}
              value={passwordInput}
              onChange={(ev) => setPasswordInput(ev.target.value)}
            />
            <div className="pier-screen-auth-actions">
              <button
                type="button"
                className="pier-screen-btn"
                onClick={() => disconnectCurrent(true)}
              >
                {copy.cancel}
              </button>
              <button
                type="submit"
                className="pier-screen-btn is-primary"
                data-testid="screen-auth-submit"
              >
                {copy.authSubmit}
              </button>
            </div>
          </form>
        )}

        {/* Loading / Connecting state */}
        {!showCanvas && connState === 'connecting' && (
          <div className="pier-screen-empty">
            <p className="pier-screen-empty-title">{copy.statusConnecting}…</p>
          </div>
        )}

        {/* Empty / Offline / Disconnected states */}
        {!showCanvas && connState !== 'connecting' && connState !== 'authenticating' && (
          <div className="pier-screen-empty" data-testid="screen-empty-state">
            {!ctx.sessionId ? (
              <p className="pier-screen-empty-desc">{copy.noSession}</p>
            ) : loadingTargets ? (
              <p className="pier-screen-empty-desc">{copy.loadingTargets}</p>
            ) : targetsData && !targetsData.online ? (
              <>
                <h4 className="pier-screen-empty-title">{copy.emptyOfflineTitle}</h4>
                <p className="pier-screen-empty-desc">{copy.emptyOfflineDesc}</p>
              </>
            ) : targetsData && !targetsData.pluginAvailable ? (
              <>
                <h4 className="pier-screen-empty-title">{copy.emptyUnavailableTitle}</h4>
                <p className="pier-screen-empty-desc">{copy.emptyUnavailableDesc}</p>
              </>
            ) : targets.length > 0 ? (
              <>
                <p className="pier-screen-empty-desc">{copy.disconnectedHint}</p>
                <button
                  type="button"
                  className="pier-screen-btn is-primary"
                  onClick={handleConnectClick}
                >
                  {copy.connect}
                </button>
              </>
            ) : (
              <>
                <h4 className="pier-screen-empty-title">{copy.emptyTitle}</h4>
                <p className="pier-screen-empty-desc">{copy.emptySubtitle}</p>
                <div className="pier-screen-snippets">
                  {STARTUP_SNIPPETS.map((item) => (
                    <div key={item.id} className="pier-screen-snippet">
                      <div className="pier-screen-snippet-head">
                        <span>{item.label}</span>
                        <button
                          type="button"
                          className="pier-screen-snippet-copy"
                          onClick={() => handleCopySnippet(item.id, item.cmd)}
                        >
                          {copiedId === item.id ? copy.copied : copy.copy}
                        </button>
                      </div>
                      <pre className="pier-screen-snippet-code">
                        <code>{item.cmd}</code>
                      </pre>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Bottom status hint bar when connected */}
      {showCanvas && desktopInfo && (
        <div className="pier-screen-footer">
          <span className="pier-screen-footer-title" title={desktopInfo.name}>
            {desktopInfo.name || activeEndpointRef.current?.host}
          </span>
          <span className="pier-screen-footer-hint">
            {readOnly ? copy.readOnlyHint : copy.interactiveHint}
          </span>
        </div>
      )}
    </div>
  );
}
