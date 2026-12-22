import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import type { PierSidePaneContext } from '@ai-pier/core/plugin';
import { focusInputIfDesktop } from '../../../../packages/react/src/primitives/focus-guard.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { TerminalClient } from '../client.ts';
import {
  clampCols,
  clampRows,
  type TerminalDeviceInfo,
  type TerminalSessionInfo,
  type TerminalWsServerControlMessage,
} from '../model.ts';

interface TerminalPaneProps {
  ctx: PierSidePaneContext;
  wsUrlFor(ticket: string, wsPath?: string): string;
}

type ConnectionState = 'idle' | 'connecting' | 'running' | 'exited' | 'error';

const MONO_FONT_STACK =
  "ui-monospace, 'SFMono-Regular', 'JetBrains Mono', Menlo, Monaco, Consolas, 'Liberation Mono', monospace";

const LIGHT_XTERM_THEME: ITheme = {
  background: '#f6f7f9',
  foreground: '#111827',
  cursor: '#18181b',
  cursorAccent: '#f6f7f9',
  selectionBackground: 'rgba(37, 99, 235, 0.22)',
  selectionForeground: '#111827',
  selectionInactiveBackground: 'rgba(37, 99, 235, 0.14)',
  black: '#1f2937',
  red: '#b91c1c',
  green: '#15803d',
  yellow: '#a16207',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0e7490',
  white: '#4b5563',
  brightBlack: '#6b7280',
  brightRed: '#dc2626',
  brightGreen: '#16a34a',
  brightYellow: '#ca8a04',
  brightBlue: '#2563eb',
  brightMagenta: '#9333ea',
  brightCyan: '#0891b2',
  brightWhite: '#111827',
};

const DARK_XTERM_THEME: ITheme = {
  background: '#0d1117',
  foreground: '#e6edf3',
  cursor: '#f3f4f6',
  cursorAccent: '#0d1117',
  selectionBackground: 'rgba(88, 166, 255, 0.30)',
  selectionForeground: '#f0f6fc',
  selectionInactiveBackground: 'rgba(88, 166, 255, 0.18)',
  black: '#484f58',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#c9d1d9',
  brightBlack: '#8b949e',
  brightRed: '#ffa198',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79c0ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#f0f6fc',
};

function getXtermTheme(theme: 'light' | 'dark'): ITheme {
  return theme === 'dark' ? DARK_XTERM_THEME : LIGHT_XTERM_THEME;
}

function readTerminalBufferTail(term: Terminal, maxLines = 40): string {
  const buf = term.buffer.active;
  const logicalLines: string[] = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] += text;
    } else {
      logicalLines.push(text);
    }
  }
  while (logicalLines.length > 0 && logicalLines[logicalLines.length - 1]!.trim() === '') {
    logicalLines.pop();
  }
  if (!logicalLines.length) return '';
  return logicalLines.slice(-maxLines).join('\n').trim();
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.style.position = 'fixed';
    el.style.opacity = '0';
    el.style.pointerEvents = 'none';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    el.remove();
    return ok;
  } catch {
    return false;
  }
}

export function TerminalPane({ ctx, wsUrlFor }: TerminalPaneProps) {
  const isEn = ctx.locale === 'en';
  const client = useMemo(
    () => new TerminalClient({ requestJson: ctx.client.request }),
    [ctx.client],
  );

  const stageRef = useRef<HTMLDivElement>(null);
  const xtermHostRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const encoderRef = useRef<TextEncoder>(new TextEncoder());
  const bootIdRef = useRef(0);
  const mountedRef = useRef(true);
  const activeRef = useRef(ctx.isActive);
  const ctxRef = useRef(ctx);
  const terminalRef = useRef<TerminalSessionInfo | null>(null);
  const connStateRef = useRef<ConnectionState>('idle');
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 100, rows: 28 });
  const manualDeviceRef = useRef(false);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [devices, setDevices] = useState<TerminalDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(ctx.deviceId ?? '');
  const [terminal, setTerminal] = useState<TerminalSessionInfo | null>(null);
  const [connState, setConnState] = useState<ConnectionState>('idle');
  const [errorText, setErrorText] = useState<string>('');
  const [busyAction, setBusyAction] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [copiedFeedback, setCopiedFeedback] = useState(false);
  const [composerFeedback, setComposerFeedback] = useState(false);
  const [dims, setDims] = useState<{ cols: number; rows: number }>({ cols: 100, rows: 28 });

  activeRef.current = ctx.isActive;
  ctxRef.current = ctx;
  terminalRef.current = terminal;
  connStateRef.current = connState;

  const closeSocket = useCallback((sendCloseFrame = false) => {
    const ws = wsRef.current;
    wsRef.current = null;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      if (sendCloseFrame && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'close' }));
      }
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'client closed');
      }
    } catch {
      /* ignore */
    }
  }, []);

  const sendBinaryInput = useCallback((data: string | Uint8Array) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const payload = typeof data === 'string' ? encoderRef.current.encode(data) : data;
    if (!payload.byteLength) return;
    try {
      ws.send(payload);
    } catch {
      /* ignore transient send error */
    }
  }, []);

  const sendControl = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      /* ignore transient send error */
    }
  }, []);

  const measureAndFit = useCallback(
    (notifyBackend: boolean): { cols: number; rows: number } => {
      const host = xtermHostRef.current;
      const term = xtermRef.current;
      const fit = fitAddonRef.current;
      if (!host || !term || !fit) return lastSizeRef.current;
      const rect = host.getBoundingClientRect();
      if (rect.width < 60 || rect.height < 60) return lastSizeRef.current;
      try {
        fit.fit();
      } catch {
        return lastSizeRef.current;
      }
      const next = {
        cols: clampCols(term.cols),
        rows: clampRows(term.rows),
      };
      const changed =
        next.cols !== lastSizeRef.current.cols || next.rows !== lastSizeRef.current.rows;
      lastSizeRef.current = next;
      setDims(next);
      if (notifyBackend && changed && wsRef.current?.readyState === WebSocket.OPEN) {
        sendControl({ type: 'resize', cols: next.cols, rows: next.rows });
      }
      return next;
    },
    [sendControl],
  );

  const resolveSessionDeviceId = useCallback(
    (list: readonly TerminalDeviceInfo[]): string => {
      if (ctx.deviceId && list.some((d) => d.id === ctx.deviceId)) return ctx.deviceId;
      const local = list.find((d) => d.local);
      if (local) return local.id;
      const firstReady = list.find((d) => d.online && d.hasTerminalPlugin);
      return firstReady?.id ?? ctx.deviceId ?? '';
    },
    [ctx.deviceId],
  );

  const loadDevices = useCallback(async (): Promise<TerminalDeviceInfo[]> => {
    try {
      const list = await client.listDevices();
      if (mountedRef.current) setDevices(list);
      return list;
    } catch {
      return [];
    }
  }, [client]);

  const startTerminal = useCallback(
    async (opts: {
      reuse: boolean;
      deviceId?: string;
      cwd?: string;
      sessionId?: string;
      knownDevices?: readonly TerminalDeviceInfo[];
    }) => {
      const bootId = ++bootIdRef.current;
      closeSocket(false);
      setConnState('connecting');
      setErrorText('');
      setHasSelection(false);
      xtermRef.current?.reset();

      const deviceList = opts.knownDevices ?? (devices.length ? devices : await loadDevices());
      if (!mountedRef.current || bootIdRef.current !== bootId) return;

      const sessionDevId = resolveSessionDeviceId(deviceList);
      const targetDeviceId = opts.deviceId || selectedDeviceId || sessionDevId;
      if (targetDeviceId) setSelectedDeviceId(targetDeviceId);

      const matchedDevice = deviceList.find((d) => d.id === targetDeviceId);
      if (matchedDevice && !matchedDevice.online) {
        setConnState('error');
        setErrorText(
          isEn
            ? `Device "${matchedDevice.name}" is currently offline.`
            : `目标设备「${matchedDevice.name}」当前处于离线状态。`,
        );
        return;
      }
      if (matchedDevice && !matchedDevice.hasTerminalPlugin) {
        setConnState('error');
        setErrorText(
          isEn
            ? `Device "${matchedDevice.name}" does not have @ai-pier/plugin-terminal installed.`
            : `目标设备「${matchedDevice.name}」尚未安装或启用终端插件。`,
        );
        return;
      }

      const matchesSessionDevice = !targetDeviceId || targetDeviceId === sessionDevId;
      const targetCwd = opts.cwd ?? (matchesSessionDevice ? ctx.cwd : undefined);
      const targetSessionId = opts.sessionId ?? (matchesSessionDevice ? ctx.sessionId : undefined);

      if (!targetCwd && !targetSessionId && !targetDeviceId) {
        setConnState('error');
        setErrorText(
          isEn
            ? 'Select a session or online device to launch a terminal.'
            : '请先选择一个会话或在线设备以启动终端。',
        );
        return;
      }

      const grid = measureAndFit(false);

      try {
        const res = await client.createSession({
          ...(targetDeviceId && { deviceId: targetDeviceId }),
          ...(targetSessionId && { sessionId: targetSessionId }),
          ...(targetCwd && { cwd: targetCwd }),
          cols: grid.cols,
          rows: grid.rows,
          reuse: opts.reuse,
        });
        if (!mountedRef.current || bootIdRef.current !== bootId) {
          void client.closeSession(res.terminal.id).catch(() => {});
          return;
        }
        setTerminal(res.terminal);
        if (res.terminal.deviceId) setSelectedDeviceId(res.terminal.deviceId);
        setDims({ cols: res.terminal.cols, rows: res.terminal.rows });

        let ticket = res.wsTicket;
        let wsPath = res.wsPath;
        if (!ticket) {
          const minted = await client.issueWsTicket(res.terminal.id);
          if (!mountedRef.current || bootIdRef.current !== bootId) return;
          ticket = minted.ticket;
          wsPath = minted.wsPath;
        }

        const ws = new WebSocket(wsUrlFor(ticket, wsPath));
        ws.binaryType = 'arraybuffer';
        wsRef.current = ws;

        ws.onopen = () => {
          if (!mountedRef.current || bootIdRef.current !== bootId || wsRef.current !== ws) {
            ws.close(1000, 'superseded');
            return;
          }
          window.requestAnimationFrame(() => {
            if (!mountedRef.current || bootIdRef.current !== bootId) return;
            const fitted = measureAndFit(false);
            if (fitted.cols !== res.terminal.cols || fitted.rows !== res.terminal.rows) {
              sendControl({ type: 'resize', cols: fitted.cols, rows: fitted.rows });
            }
          });
        };

        ws.onmessage = (event) => {
          if (!mountedRef.current || bootIdRef.current !== bootId || wsRef.current !== ws) return;
          if (event.data instanceof ArrayBuffer) {
            xtermRef.current?.write(new Uint8Array(event.data));
            return;
          }
          if (event.data instanceof Blob) {
            void event.data.arrayBuffer().then((buf) => {
              if (!mountedRef.current || bootIdRef.current !== bootId) return;
              xtermRef.current?.write(new Uint8Array(buf));
            });
            return;
          }
          if (typeof event.data !== 'string') return;
          let msg: TerminalWsServerControlMessage;
          try {
            msg = JSON.parse(event.data) as TerminalWsServerControlMessage;
          } catch {
            return;
          }
          if (msg.type === 'ready') {
            setConnState(msg.status === 'exited' ? 'exited' : 'running');
            setTerminal((prev) =>
              prev
                ? {
                    ...prev,
                    status: msg.status,
                    cwd: msg.cwd,
                    shell: msg.shell ?? prev.shell,
                    backend: msg.backend,
                    cols: msg.cols,
                    rows: msg.rows,
                    exitCode: msg.exitCode,
                    signal: msg.signal,
                    ...(msg.deviceId && { deviceId: msg.deviceId }),
                    ...(msg.deviceName && { deviceName: msg.deviceName }),
                  }
                : prev,
            );
            setDims({ cols: msg.cols, rows: msg.rows });
            if (xtermRef.current) {
              xtermRef.current.options.convertEol = msg.backend === 'pipe';
              if (activeRef.current && msg.status === 'running') {
                focusInputIfDesktop(xtermRef.current);
              }
            }
          } else if (msg.type === 'resize') {
            setDims({ cols: msg.cols, rows: msg.rows });
            setTerminal((prev) => (prev ? { ...prev, cols: msg.cols, rows: msg.rows } : prev));
          } else if (msg.type === 'exit') {
            setConnState('exited');
            setTerminal((prev) =>
              prev
                ? {
                    ...prev,
                    status: 'exited',
                    exitCode: msg.exitCode,
                    signal: msg.signal,
                    exitedAt: msg.exitedAt,
                  }
                : prev,
            );
          } else if (msg.type === 'error') {
            setConnState('error');
            setErrorText(msg.message || (isEn ? 'Terminal stream error.' : '终端连接异常。'));
          }
        };

        ws.onerror = () => {
          if (!mountedRef.current || bootIdRef.current !== bootId || wsRef.current !== ws) return;
          if (connStateRef.current === 'connecting') {
            setConnState('error');
            setErrorText(
              isEn
                ? 'Unable to establish terminal WebSocket connection.'
                : '无法建立终端 WebSocket 连接。',
            );
          }
        };

        ws.onclose = (ev) => {
          if (!mountedRef.current || bootIdRef.current !== bootId || wsRef.current !== ws) return;
          wsRef.current = null;
          if (connStateRef.current === 'exited' || connStateRef.current === 'error') return;
          if (ev.code === 4001) {
            setConnState('error');
            setErrorText(
              isEn
                ? 'Target device disconnected. Terminal was cleaned up.'
                : '目标设备已断开连接，终端进程已自动清理。',
            );
            void loadDevices();
          } else if (ev.code === 4003) {
            setConnState('error');
            setErrorText(
              isEn ? 'Terminal session was revoked or closed.' : '终端连接已被撤销或关闭。',
            );
          } else if (ev.code !== 1000 && ev.code !== 1001) {
            setConnState('error');
            setErrorText(
              isEn
                ? `Terminal connection closed (${ev.code}).`
                : `终端连接已断开（状态码 ${ev.code}）。`,
            );
          } else {
            setConnState('exited');
          }
        };
      } catch (err) {
        if (!mountedRef.current || bootIdRef.current !== bootId) return;
        setConnState('error');
        setErrorText(
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to start terminal session.'
              : '启动终端会话失败。',
        );
      }
    },
    [
      client,
      closeSocket,
      ctx.cwd,
      ctx.sessionId,
      devices,
      isEn,
      loadDevices,
      measureAndFit,
      resolveSessionDeviceId,
      selectedDeviceId,
      sendControl,
      wsUrlFor,
    ],
  );

  // Mount xterm.js once and keep it mounted across side-pane tab switches (`keepMounted: true`).
  const bootedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    const host = xtermHostRef.current;
    if (!host) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: MONO_FONT_STACK,
      fontSize: 12.5,
      lineHeight: 1.38,
      scrollback: 5000,
      convertEol: false,
      theme: getXtermTheme(ctx.theme),
      macOptionIsMeta: true,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);
    xtermRef.current = term;
    fitAddonRef.current = fitAddon;

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const key = event.key.toLowerCase();
      // Copy selection on Ctrl+Shift+C or Cmd+C when text is selected.
      if (
        term.hasSelection() &&
        ((event.ctrlKey && event.shiftKey && key === 'c') ||
          (event.metaKey && !event.ctrlKey && key === 'c'))
      ) {
        const selected = term.getSelection();
        if (selected) void copyTextToClipboard(selected);
        return false;
      }
      return true;
    });

    const dataSub = term.onData((data) => {
      sendBinaryInput(data);
    });
    const binarySub = term.onBinary((data) => {
      const bytes = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) {
        bytes[i] = data.charCodeAt(i) & 0xff;
      }
      sendBinaryInput(bytes);
    });
    const selSub = term.onSelectionChange(() => {
      if (!mountedRef.current) return;
      setHasSelection(Boolean(term.getSelection().trim()));
    });

    // Boot once on mount.
    if (!bootedRef.current) {
      bootedRef.current = true;
      void (async () => {
        const list = await loadDevices();
        if (!mountedRef.current) return;
        const initialDev = resolveSessionDeviceId(list);
        await startTerminal({
          reuse: true,
          ...(initialDev && { deviceId: initialDev }),
          knownDevices: list,
        });
      })();
    }

    return () => {
      mountedRef.current = false;
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      dataSub.dispose();
      binarySub.dispose();
      selSub.dispose();
      closeSocket(true);
      fitAddon.dispose();
      term.dispose();
      xtermRef.current = null;
      fitAddonRef.current = null;
    };
    // Intentionally mount xterm once so keepMounted tab switches never drop the live shell.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Follow AI Pier theme changes in real time.
  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.theme = getXtermTheme(ctx.theme);
    }
  }, [ctx.theme]);

  // Refit & focus xterm when returning to the active Terminal tab.
  useEffect(() => {
    if (!ctx.isActive) return;
    const raf = window.requestAnimationFrame(() => {
      if (!mountedRef.current) return;
      measureAndFit(true);
      if (connStateRef.current === 'running') {
        focusInputIfDesktop(xtermRef.current);
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [ctx.isActive, measureAndFit]);

  // Observe terminal stage size changes and synchronize rows/cols via FitAddon.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      if (!activeRef.current) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!mountedRef.current || !activeRef.current) return;
        measureAndFit(true);
      }, 60);
    });
    observer.observe(stage);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [measureAndFit]);

  const activeDevice = useMemo(
    () => devices.find((d) => d.id === (terminal?.deviceId || selectedDeviceId)),
    [devices, selectedDeviceId, terminal?.deviceId],
  );

  const getSelectedOrRecentOutput = useCallback((): { text: string; isSelection: boolean } => {
    const term = xtermRef.current;
    if (!term) return { text: '', isSelection: false };
    const selected = term.getSelection().trim();
    if (selected) return { text: selected, isSelection: true };
    const recent = readTerminalBufferTail(term, 40);
    return { text: recent, isSelection: false };
  }, []);

  const handleCopy = useCallback(async () => {
    const { text } = getSelectedOrRecentOutput();
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (!ok || !mountedRef.current) return;
    setCopiedFeedback(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopiedFeedback(false);
    }, 1600);
    focusInputIfDesktop(xtermRef.current);
  }, [getSelectedOrRecentOutput]);

  const handleSendToComposer = useCallback(async () => {
    const { text } = getSelectedOrRecentOutput();
    const appendFn = ctxRef.current.appendComposerContext;
    if (!text || typeof appendFn !== 'function') return;
    const termInfo = terminalRef.current;
    const devLabel = activeDevice?.name || termInfo?.deviceName;
    const headerParts: string[] = [isEn ? 'Terminal output' : '终端输出'];
    if (devLabel) headerParts.push(`[${devLabel}]`);
    if (termInfo?.cwd) headerParts.push(`\`${termInfo.cwd}\``);
    const fence = text.includes('```') ? '~~~~' : '```';
    const markdown = `${headerParts.join(' ')}:\n${fence}text\n${text}\n${fence}`;
    try {
      await appendFn({ markdown, focus: true });
      if (!mountedRef.current) return;
      setComposerFeedback(true);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setComposerFeedback(false);
      }, 1800);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorText(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Unable to append output to composer.'
            : '无法将输出填入输入框草稿。',
      );
    }
  }, [activeDevice?.name, getSelectedOrRecentOutput, isEn]);

  const handleSendToComposerRef = useRef(handleSendToComposer);
  handleSendToComposerRef.current = handleSendToComposer;

  // Register a tab-scoped workspace command once per locale without triggering re-render loops.
  useEffect(() => {
    const registerCmd = ctxRef.current.registerCommand;
    if (typeof registerCmd !== 'function') return;
    return registerCmd({
      id: 'send-output-to-composer',
      title: isEn ? 'Terminal: Send output to composer' : '终端：发送输出到输入框',
      subtitle: isEn
        ? 'Append selected or recent terminal output to draft (never auto-sends)'
        : '将选中的终端输出或最近输出填入草稿（不自动发送）',
      group: isEn ? 'Terminal' : '终端',
      when: () => Boolean(xtermRef.current),
      run: () => handleSendToComposerRef.current(),
    });
  }, [isEn]);

  const handleClear = useCallback(() => {
    xtermRef.current?.clear();
    setHasSelection(false);
    focusInputIfDesktop(xtermRef.current);
  }, []);

  const handleSendKey = useCallback(
    (seq: string) => {
      if (connStateRef.current !== 'running') return;
      sendBinaryInput(seq);
      xtermRef.current?.focus();
    },
    [sendBinaryInput],
  );

  const handleRestart = useCallback(
    async (override?: { deviceId?: string; cwd?: string; sessionId?: string }) => {
      if (busyAction) return;
      setBusyAction(true);
      try {
        const prevTerm = terminalRef.current;
        closeSocket(true);
        if (prevTerm) {
          await client.closeSession(prevTerm.id).catch(() => {
            /* ignore if already closed */
          });
        }
        const refreshed = await loadDevices();
        const targetDeviceId =
          override?.deviceId ?? selectedDeviceId ?? resolveSessionDeviceId(refreshed);
        await startTerminal({
          reuse: false,
          deviceId: targetDeviceId,
          ...(override?.cwd !== undefined && { cwd: override.cwd }),
          ...(override?.sessionId !== undefined && { sessionId: override.sessionId }),
          knownDevices: refreshed,
        });
      } finally {
        if (mountedRef.current) setBusyAction(false);
      }
    },
    [
      busyAction,
      client,
      closeSocket,
      loadDevices,
      resolveSessionDeviceId,
      selectedDeviceId,
      startTerminal,
    ],
  );

  const handleDeviceChange = useCallback(
    async (nextDeviceId: string) => {
      if (!nextDeviceId || nextDeviceId === selectedDeviceId || busyAction) return;
      manualDeviceRef.current = true;
      setSelectedDeviceId(nextDeviceId);
      const sessionDevId = resolveSessionDeviceId(devices);
      const sameAsSession = nextDeviceId === sessionDevId;
      await handleRestart({
        deviceId: nextDeviceId,
        ...(sameAsSession
          ? { cwd: ctx.cwd, sessionId: ctx.sessionId }
          : { cwd: undefined, sessionId: undefined }),
      });
    },
    [
      busyAction,
      ctx.cwd,
      ctx.sessionId,
      devices,
      handleRestart,
      resolveSessionDeviceId,
      selectedDeviceId,
    ],
  );

  const handleCloseSession = useCallback(async () => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      const prevTerm = terminalRef.current;
      closeSocket(true);
      if (prevTerm) {
        await client.closeSession(prevTerm.id).catch(() => {
          /* ignore if already closed */
        });
      }
      setTerminal(null);
      setConnState('exited');
      ctx.close();
    } finally {
      if (mountedRef.current) setBusyAction(false);
    }
  }, [busyAction, client, closeSocket, ctx]);

  const sessionDeviceId = useMemo(
    () => resolveSessionDeviceId(devices),
    [devices, resolveSessionDeviceId],
  );

  const sessionMismatch = Boolean(
    !manualDeviceRef.current &&
    terminal &&
    connState === 'running' &&
    ((ctx.cwd && terminal.cwd !== ctx.cwd && terminal.deviceId === sessionDeviceId) ||
      (ctx.deviceId && terminal.deviceId && terminal.deviceId !== ctx.deviceId)),
  );

  const statusLabel =
    connState === 'running'
      ? isEn
        ? 'Running'
        : '运行中'
      : connState === 'connecting'
        ? isEn
          ? 'Connecting'
          : '连接中'
        : connState === 'exited'
          ? isEn
            ? `Exited${terminal?.exitCode !== null && terminal?.exitCode !== undefined ? ` (${terminal.exitCode})` : ''}`
            : `已退出${terminal?.exitCode !== null && terminal?.exitCode !== undefined ? ` (${terminal.exitCode})` : ''}`
          : connState === 'error'
            ? isEn
              ? 'Error'
              : '异常'
            : isEn
              ? 'Idle'
              : '就绪';

  const sendButtonLabel = composerFeedback
    ? isEn
      ? 'Added to draft'
      : '已填入草稿'
    : hasSelection
      ? isEn
        ? 'Send selection'
        : '发送选中到输入框'
      : isEn
        ? 'Send to composer'
        : '发送到输入框';

  const mobileQuickKeys: ReadonlyArray<{
    id: string;
    label: string;
    title: string;
    seq: string;
    danger?: boolean;
  }> = [
    {
      id: 'ctrl-c',
      label: 'Ctrl+C',
      title: isEn ? 'Interrupt (SIGINT)' : '发送 Ctrl+C 中断',
      seq: '\x03',
      danger: true,
    },
    { id: 'tab', label: 'Tab', title: 'Tab', seq: '\t' },
    { id: 'esc', label: 'Esc', title: 'Escape', seq: '\x1b' },
    { id: 'up', label: '↑', title: isEn ? 'Previous command' : '上一条命令', seq: '\x1b[A' },
    { id: 'down', label: '↓', title: isEn ? 'Next command' : '下一条命令', seq: '\x1b[B' },
    { id: 'enter', label: '↵', title: 'Enter', seq: '\r' },
  ];

  return (
    <div
      className="pier-term"
      data-testid="pier-terminal-pane"
      data-status={connState}
      data-term-id={terminal?.id ?? ''}
      data-device-id={terminal?.deviceId ?? selectedDeviceId}
      data-transport="ws"
      data-xterm="true"
      data-pier-theme={ctx.theme}
    >
      <div
        className="pier-term-bar"
        role="toolbar"
        aria-label={isEn ? 'Terminal device and lifecycle' : '终端设备与会话控制'}
      >
        <div className="pier-term-meta">
          <span className={`pier-term-status is-${connState}`} data-testid="terminal-status">
            <i aria-hidden="true" />
            <span>{statusLabel}</span>
          </span>

          {devices.length > 0 && (
            <label className="pier-term-device-wrap" title={activeDevice?.name ?? selectedDeviceId}>
              <span className="pier-term-sr-only">{isEn ? 'Target device' : '目标设备'}</span>
              <PierSelect
                className="pier-term-device-select"
                variant="compact"
                locale={isEn ? 'en' : 'zh'}
                theme={ctx.theme === 'dark' || ctx.theme === 'light' ? ctx.theme : undefined}
                testId="terminal-device-select"
                value={selectedDeviceId}
                disabled={busyAction}
                ariaLabel={isEn ? 'Target device' : '切换终端设备'}
                title={isEn ? 'Target device' : '切换终端设备'}
                options={devices.map((device) => {
                  const usable = device.online && device.hasTerminalPlugin;
                  const tag = device.local
                    ? isEn
                      ? ' (Local)'
                      : '（本机）'
                    : !device.online
                      ? isEn
                        ? ' (Offline)'
                        : '（离线）'
                      : !device.hasTerminalPlugin
                        ? isEn
                          ? ' (No plugin)'
                          : '（未装插件）'
                        : '';
                  return {
                    value: device.id,
                    label: `${device.name}${tag}`,
                    disabled: !usable,
                  };
                })}
                onChange={(next) => void handleDeviceChange(next)}
              />
            </label>
          )}

          <span className="pier-term-dims" data-testid="terminal-dims" aria-label="Terminal size">
            {dims.cols}×{dims.rows}
          </span>
        </div>

        <div className="pier-term-actions">
          <button
            type="button"
            className="pier-term-btn"
            data-testid="terminal-restart"
            disabled={busyAction}
            title={isEn ? 'Restart terminal shell' : '重启终端'}
            onClick={() => void handleRestart()}
          >
            {isEn ? 'Restart' : '重启'}
          </button>
          <button
            type="button"
            className="pier-term-btn is-danger"
            data-testid="terminal-close"
            disabled={busyAction}
            title={isEn ? 'Close and terminate terminal session' : '关闭并回收终端会话'}
            onClick={() => void handleCloseSession()}
          >
            {isEn ? 'Close' : '关闭'}
          </button>
        </div>
      </div>

      <div
        className="pier-term-subbar"
        role="toolbar"
        aria-label={isEn ? 'Terminal output actions' : '终端输出操作'}
      >
        <div className="pier-term-subbar-left">
          <button
            type="button"
            className={`pier-term-btn${copiedFeedback ? ' is-success' : ''}`}
            data-testid="terminal-copy"
            disabled={busyAction}
            title={
              hasSelection
                ? isEn
                  ? 'Copy selected output'
                  : '复制选中文本'
                : isEn
                  ? 'Copy recent output'
                  : '复制近期输出'
            }
            onClick={() => void handleCopy()}
          >
            {copiedFeedback ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy' : '复制'}
          </button>

          <button
            type="button"
            className={`pier-term-btn is-composer${composerFeedback ? ' is-success' : ''}`}
            data-testid="terminal-send-to-composer"
            disabled={busyAction || !ctx.sessionId}
            title={
              isEn
                ? 'Append selected or recent terminal output to session composer draft (never auto-sends)'
                : '将选中或最近终端输出填入会话输入框草稿（不会自动发送）'
            }
            onClick={() => void handleSendToComposer()}
          >
            {sendButtonLabel}
          </button>

          <button
            type="button"
            className="pier-term-btn"
            data-testid="terminal-clear"
            disabled={busyAction}
            title={isEn ? 'Clear terminal screen' : '清空终端屏幕'}
            onClick={handleClear}
          >
            {isEn ? 'Clear' : '清屏'}
          </button>
        </div>

        <button
          type="button"
          className="pier-term-btn is-sigint pier-term-desktop-ctrlc"
          data-testid="terminal-ctrl-c"
          disabled={connState !== 'running' || busyAction}
          title={isEn ? 'Send Ctrl+C (SIGINT)' : '发送 Ctrl+C 中断当前命令'}
          onClick={() => handleSendKey('\x03')}
        >
          Ctrl+C
        </button>
      </div>

      {sessionMismatch && (
        <div className="pier-term-notice" data-testid="terminal-cwd-notice">
          <span className="pier-term-notice-text" title={ctx.cwd || ctx.deviceId || ''}>
            {isEn
              ? `Active session changed: ${ctx.cwd || ctx.deviceId}`
              : `当前会话已切换：${ctx.cwd || ctx.deviceId}`}
          </span>
          <button
            type="button"
            className="pier-term-btn"
            onClick={() => {
              manualDeviceRef.current = false;
              void handleRestart({
                deviceId: sessionDeviceId,
                cwd: ctx.cwd,
                sessionId: ctx.sessionId,
              });
            }}
          >
            {isEn ? 'Switch' : '切换'}
          </button>
        </div>
      )}

      {errorText && (
        <div className="pier-term-error" role="alert" data-testid="terminal-error">
          <span className="pier-term-error-text">{errorText}</span>
          <button type="button" className="pier-term-btn" onClick={() => void handleRestart()}>
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      )}

      <div
        ref={stageRef}
        className="pier-term-stage"
        onClick={() => {
          if (!xtermRef.current?.hasSelection()) {
            xtermRef.current?.focus();
          }
        }}
      >
        <div
          ref={xtermHostRef}
          className="pier-term-xterm"
          data-testid="terminal-output"
          aria-label={isEn ? 'Interactive terminal' : '交互式终端'}
        />
      </div>

      {connState === 'exited' && (
        <div className="pier-term-exited-bar" data-testid="terminal-exited-bar">
          <span>{isEn ? 'Terminal session has exited.' : '终端进程已退出。'}</span>
          <button type="button" className="pier-term-run-btn" onClick={() => void handleRestart()}>
            {isEn ? 'Restart' : '重启终端'}
          </button>
        </div>
      )}

      <div
        className="pier-term-keybar"
        data-testid="terminal-mobile-keys"
        role="toolbar"
        aria-label={isEn ? 'Quick control keys' : '常用控制键快捷条'}
      >
        {mobileQuickKeys.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`pier-term-key${item.danger ? ' is-danger' : ''}`}
            data-testid={`terminal-key-${item.id}`}
            disabled={connState !== 'running' || busyAction}
            title={item.title}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => handleSendKey(item.seq)}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}
