import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { PierSidePaneContext } from '@ai-pier/core/plugin';
import { TerminalClient } from '../client.ts';
import {
  clampCols,
  clampRows,
  type TerminalChunkEvent,
  type TerminalExitEvent,
  type TerminalReadyEvent,
  type TerminalSessionInfo,
} from '../model.ts';
import { AnsiScreenBuffer, ansiColorToCss, type AnsiLine, type AnsiStyle } from './ansi.ts';

interface TerminalPaneProps {
  ctx: PierSidePaneContext;
  streamUrlFor(termId: string): string;
}

type ConnectionState = 'idle' | 'connecting' | 'running' | 'exited' | 'error';

function spanInlineStyle(style: AnsiStyle): CSSProperties | undefined {
  let fg = style.fg ? ansiColorToCss(style.fg) : undefined;
  let bg = style.bg ? ansiColorToCss(style.bg) : undefined;
  if (style.inverse) {
    const prevFg = fg ?? 'var(--term-fg)';
    const prevBg = bg ?? 'var(--term-bg)';
    fg = prevBg;
    bg = prevFg;
  }
  const css: CSSProperties = {};
  let has = false;
  if (fg) {
    css.color = fg;
    has = true;
  }
  if (bg) {
    css.backgroundColor = bg;
    has = true;
  }
  if (style.bold) {
    css.fontWeight = 600;
    has = true;
  }
  if (style.dim) {
    css.opacity = 0.68;
    has = true;
  }
  if (style.italic) {
    css.fontStyle = 'italic';
    has = true;
  }
  if (style.underline && style.strike) {
    css.textDecoration = 'underline line-through';
    has = true;
  } else if (style.underline) {
    css.textDecoration = 'underline';
    has = true;
  } else if (style.strike) {
    css.textDecoration = 'line-through';
    has = true;
  }
  return has ? css : undefined;
}

function measureGrid(container: HTMLElement | null): { cols: number; rows: number } {
  if (!container) return { cols: 100, rows: 28 };
  const rect = container.getBoundingClientRect();
  if (rect.width < 60 || rect.height < 60) return { cols: 100, rows: 28 };
  // Monospace 12.5px -> ~7.5px char width, 19.5px line height; subtract viewport padding.
  const cols = clampCols(Math.floor((rect.width - 28) / 7.6));
  const rows = clampRows(Math.floor((rect.height - 20) / 19.5));
  return { cols, rows };
}

async function consumeSseStream(
  response: Response,
  onEvent: (event: string, data: string, id?: string) => void,
  signal: AbortSignal,
): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let curEvent = 'message';
  let curId: string | undefined;
  let dataLines: string[] = [];

  const dispatch = () => {
    if (!dataLines.length) {
      curEvent = 'message';
      curId = undefined;
      return;
    }
    const payload = dataLines.join('\n');
    const ev = curEvent;
    const id = curId;
    curEvent = 'message';
    curId = undefined;
    dataLines = [];
    onEvent(ev, payload, id);
  };

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line === '') {
          dispatch();
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon >= 0 ? line.slice(0, colon) : line;
          const val = colon >= 0 ? line.slice(colon + 1).replace(/^ /, '') : '';
          if (field === 'event') curEvent = val || 'message';
          else if (field === 'data') dataLines.push(val);
          else if (field === 'id') curId = val;
        }
        idx = buffer.indexOf('\n');
      }
    }
    dispatch();
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

export function TerminalPane({ ctx, streamUrlFor }: TerminalPaneProps) {
  const isEn = ctx.locale === 'en';
  const client = useMemo(
    () => new TerminalClient({ requestJson: ctx.client.request }),
    [ctx.client],
  );

  const screenRef = useRef<AnsiScreenBuffer>(new AnsiScreenBuffer(2000));
  const viewportRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const lastSeqRef = useRef(0);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 100, rows: 28 });
  const scrollLockRef = useRef(true);
  const rafRef = useRef<number | null>(null);
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef<number>(-1);
  const bootIdRef = useRef(0);
  const mountedRef = useRef(true);

  const [terminal, setTerminal] = useState<TerminalSessionInfo | null>(null);
  const [connState, setConnState] = useState<ConnectionState>('idle');
  const [errorText, setErrorText] = useState<string>('');
  const [lines, setLines] = useState<AnsiLine[]>(() => screenRef.current.snapshot());
  const [command, setCommand] = useState('');
  const [scrollLock, setScrollLock] = useState(true);
  const [busyAction, setBusyAction] = useState(false);

  const scheduleFlush = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      if (!mountedRef.current) return;
      setLines(screenRef.current.snapshot());
    });
  }, []);

  const stopStream = useCallback(() => {
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
  }, []);

  const connectStream = useCallback(
    async (termId: string, initialToken: string, bootId: number) => {
      stopStream();
      const controller = new AbortController();
      streamAbortRef.current = controller;
      let token = initialToken;
      let retries = 0;

      while (!controller.signal.aborted && mountedRef.current && bootIdRef.current === bootId) {
        try {
          const url = streamUrlFor(termId);
          const headers: Record<string, string> = {
            Accept: 'text/event-stream',
            Authorization: 'Bearer ' + token,
          };
          if (lastSeqRef.current > 0) {
            headers['Last-Event-ID'] = String(lastSeqRef.current);
          }
          const res = await fetch(url, {
            method: 'GET',
            headers,
            credentials: 'same-origin',
            cache: 'no-store',
            signal: controller.signal,
          });
          if (res.status === 401 || res.status === 403) {
            const refreshed = await client.issueStreamToken(termId, { signal: controller.signal });
            token = refreshed.streamToken;
            retries += 1;
            if (retries > 4) {
              throw new Error(isEn ? 'Terminal stream authorization failed' : '终端流鉴权失败');
            }
            continue;
          }
          if (!res.ok) {
            throw new Error(
              isEn ? `Stream failed (${res.status})` : `终端流连接失败（HTTP ${res.status}）`,
            );
          }
          retries = 0;
          let streamExited = false;
          await consumeSseStream(
            res,
            (event, rawData) => {
              if (!mountedRef.current || bootIdRef.current !== bootId) return;
              try {
                if (event === 'ready') {
                  const ready = JSON.parse(rawData) as TerminalReadyEvent;
                  setConnState(ready.status === 'exited' ? 'exited' : 'running');
                  setTerminal((prev) =>
                    prev
                      ? {
                          ...prev,
                          status: ready.status,
                          cols: ready.cols,
                          rows: ready.rows,
                          exitCode: ready.exitCode,
                          signal: ready.signal,
                        }
                      : prev,
                  );
                } else if (event === 'data') {
                  const chunk = JSON.parse(rawData) as TerminalChunkEvent;
                  if (chunk.seq > lastSeqRef.current) {
                    lastSeqRef.current = chunk.seq;
                    screenRef.current.write(chunk.data);
                    scheduleFlush();
                  }
                } else if (event === 'resize') {
                  const size = JSON.parse(rawData) as { cols: number; rows: number };
                  setTerminal((prev) =>
                    prev ? { ...prev, cols: size.cols, rows: size.rows } : prev,
                  );
                } else if (event === 'exit') {
                  const exited = JSON.parse(rawData) as TerminalExitEvent;
                  streamExited = true;
                  setConnState('exited');
                  setTerminal((prev) =>
                    prev
                      ? {
                          ...prev,
                          status: 'exited',
                          exitCode: exited.exitCode,
                          signal: exited.signal,
                          exitedAt: exited.exitedAt,
                        }
                      : prev,
                  );
                }
              } catch {
                /* ignore malformed SSE payload */
              }
            },
            controller.signal,
          );
          if (streamExited || controller.signal.aborted || !mountedRef.current) return;
        } catch (err) {
          if (controller.signal.aborted || !mountedRef.current || bootIdRef.current !== bootId) {
            return;
          }
          retries += 1;
          if (retries > 4) {
            setConnState('error');
            setErrorText(
              err instanceof Error
                ? err.message
                : isEn
                  ? 'Terminal stream disconnected'
                  : '终端流已断开',
            );
            return;
          }
        }
        await new Promise((r) => setTimeout(r, Math.min(400 * retries, 2000)));
        if (controller.signal.aborted || !mountedRef.current || bootIdRef.current !== bootId)
          return;
        try {
          const refreshed = await client.issueStreamToken(termId, { signal: controller.signal });
          token = refreshed.streamToken;
        } catch {
          return;
        }
      }
    },
    [client, isEn, scheduleFlush, stopStream, streamUrlFor],
  );

  const startTerminal = useCallback(
    async (opts: { reuse: boolean; cwd?: string; sessionId?: string }) => {
      const bootId = ++bootIdRef.current;
      stopStream();
      setConnState('connecting');
      setErrorText('');
      screenRef.current.clear();
      lastSeqRef.current = 0;
      setLines(screenRef.current.snapshot());

      const targetCwd = opts.cwd ?? ctx.cwd;
      const targetSessionId = opts.sessionId ?? ctx.sessionId;
      if (!targetCwd && !targetSessionId) {
        setConnState('error');
        setErrorText(
          isEn
            ? 'Select a session with a working directory to launch a terminal.'
            : '请先选择一个带有工作目录的会话以启动终端。',
        );
        return;
      }

      const grid = measureGrid(viewportRef.current);
      lastSizeRef.current = grid;

      try {
        const res = await client.createSession({
          ...(targetSessionId && { sessionId: targetSessionId }),
          ...(targetCwd && { cwd: targetCwd }),
          cols: grid.cols,
          rows: grid.rows,
          reuse: opts.reuse,
        });
        if (!mountedRef.current || bootIdRef.current !== bootId) return;
        setTerminal(res.terminal);
        setConnState(res.terminal.status === 'exited' ? 'exited' : 'running');
        void connectStream(res.terminal.id, res.streamToken, bootId);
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
    [client, connectStream, ctx.cwd, ctx.sessionId, isEn, stopStream],
  );

  // Boot once on mount (keepMounted keeps this alive across tab switches!).
  const bootedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    if (!bootedRef.current && (ctx.cwd || ctx.sessionId)) {
      bootedRef.current = true;
      void startTerminal({ reuse: true });
    }
    return () => {
      mountedRef.current = false;
      stopStream();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
    // Intentionally run once on mount/unmount so tab switches never restart the shell.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-scroll lock-to-bottom whenever output updates or tab returns to active.
  useEffect(() => {
    if (!scrollLockRef.current) return;
    const vp = viewportRef.current;
    if (!vp) return;
    vp.scrollTop = vp.scrollHeight;
  }, [lines, ctx.isActive]);

  // Refocus command input when switching back to the active Terminal tab.
  useEffect(() => {
    if (ctx.isActive && connState === 'running') {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [ctx.isActive, connState]);

  // Observe viewport size changes and notify backend PTY with debounced resize.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || !terminal || connState !== 'running' || typeof ResizeObserver === 'undefined') {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      if (!ctx.isActive) return;
      const next = measureGrid(vp);
      if (next.cols === lastSizeRef.current.cols && next.rows === lastSizeRef.current.rows) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        lastSizeRef.current = next;
        void client.resize(terminal.id, next.cols, next.rows).catch(() => {
          /* ignore transient resize errors */
        });
      }, 150);
    });
    observer.observe(vp);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [client, connState, ctx.isActive, terminal]);

  const handleScroll = () => {
    const vp = viewportRef.current;
    if (!vp) return;
    const distance = vp.scrollHeight - vp.scrollTop - vp.clientHeight;
    const locked = distance <= 28;
    if (locked !== scrollLockRef.current) {
      scrollLockRef.current = locked;
      setScrollLock(locked);
    }
  };

  const jumpToBottom = () => {
    scrollLockRef.current = true;
    setScrollLock(true);
    const vp = viewportRef.current;
    if (vp) vp.scrollTop = vp.scrollHeight;
  };

  const sendRawInput = useCallback(
    async (data: string) => {
      if (!terminal || connState !== 'running') return;
      try {
        await client.sendInput(terminal.id, data);
      } catch (err) {
        setErrorText(
          err instanceof Error ? err.message : isEn ? 'Failed to send input' : '发送输入失败',
        );
      }
    },
    [client, connState, isEn, terminal],
  );

  const handleSubmitCommand = async (event: FormEvent) => {
    event.preventDefault();
    if (!terminal || connState !== 'running') return;
    const text = command;
    setCommand('');
    if (text.trim()) {
      const history = historyRef.current;
      if (history[history.length - 1] !== text) history.push(text);
      if (history.length > 100) history.shift();
    }
    historyIndexRef.current = -1;
    jumpToBottom();
    await sendRawInput(text + '\r');
    inputRef.current?.focus();
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.ctrlKey && !event.metaKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'c') {
        event.preventDefault();
        setCommand('');
        void sendRawInput('\x03');
        return;
      }
      if (key === 'd') {
        event.preventDefault();
        void sendRawInput('\x04');
        return;
      }
      if (key === 'l') {
        event.preventDefault();
        handleClear();
        return;
      }
    }
    if (event.key === 'ArrowUp') {
      const history = historyRef.current;
      if (!history.length) return;
      event.preventDefault();
      const nextIdx =
        historyIndexRef.current < 0 ? history.length - 1 : Math.max(0, historyIndexRef.current - 1);
      historyIndexRef.current = nextIdx;
      setCommand(history[nextIdx] ?? '');
      return;
    }
    if (event.key === 'ArrowDown') {
      const history = historyRef.current;
      if (historyIndexRef.current < 0) return;
      event.preventDefault();
      const nextIdx = historyIndexRef.current + 1;
      if (nextIdx >= history.length) {
        historyIndexRef.current = -1;
        setCommand('');
      } else {
        historyIndexRef.current = nextIdx;
        setCommand(history[nextIdx] ?? '');
      }
    }
  };

  const handleViewportKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey && !event.metaKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'c') {
        const selectedText = window.getSelection()?.toString();
        if (!selectedText) {
          event.preventDefault();
          void sendRawInput('\x03');
        }
        return;
      }
      if (key === 'l') {
        event.preventDefault();
        handleClear();
      }
    }
  };

  const handleClear = () => {
    screenRef.current.clear();
    setLines(screenRef.current.snapshot());
    inputRef.current?.focus();
  };

  const handleRestart = async () => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      stopStream();
      if (terminal) {
        await client.closeSession(terminal.id).catch(() => {
          /* ignore if already closed */
        });
      }
      await startTerminal({
        reuse: false,
        cwd: ctx.cwd ?? terminal?.cwd,
        sessionId: ctx.sessionId,
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleCloseSession = async () => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      stopStream();
      if (terminal) {
        await client.closeSession(terminal.id).catch(() => {
          /* ignore if already closed */
        });
      }
      setTerminal(null);
      setConnState('exited');
      ctx.close();
    } finally {
      setBusyAction(false);
    }
  };

  const cwdMismatch = Boolean(
    terminal && ctx.cwd && terminal.cwd !== ctx.cwd && connState === 'running',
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

  const backendLabel = terminal?.backend === 'pipe' ? 'PIPE' : terminal?.backend ? 'PTY' : '';

  return (
    <div
      className="pier-term"
      data-testid="pier-terminal-pane"
      data-status={connState}
      data-term-id={terminal?.id ?? ''}
      data-pier-theme={ctx.theme}
    >
      <div
        className="pier-term-bar"
        role="toolbar"
        aria-label={isEn ? 'Terminal actions' : '终端操作栏'}
      >
        <div className="pier-term-meta">
          <span className={`pier-term-status is-${connState}`} data-testid="terminal-status">
            <i aria-hidden="true" />
            <span>{statusLabel}</span>
          </span>
          {backendLabel && (
            <span className="pier-term-badge" title={terminal?.backend}>
              {backendLabel}
            </span>
          )}
          {terminal && (
            <span className="pier-term-dims" aria-label="Terminal size">
              {terminal.cols}×{terminal.rows}
            </span>
          )}
        </div>

        <div className="pier-term-actions">
          <button
            type="button"
            className="pier-term-btn is-sigint"
            data-testid="terminal-ctrl-c"
            disabled={connState !== 'running' || busyAction}
            title={isEn ? 'Send Ctrl+C (SIGINT)' : '发送 Ctrl+C 中断当前命令'}
            onClick={() => void sendRawInput('\x03')}
          >
            Ctrl+C
          </button>
          <button
            type="button"
            className="pier-term-btn"
            data-testid="terminal-clear"
            disabled={busyAction}
            title={isEn ? 'Clear output (Ctrl+L)' : '清空终端输出（Ctrl+L）'}
            onClick={handleClear}
          >
            {isEn ? 'Clear' : '清屏'}
          </button>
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

      {cwdMismatch && ctx.cwd && (
        <div className="pier-term-notice" data-testid="terminal-cwd-notice">
          <span className="pier-term-notice-text" title={ctx.cwd}>
            {isEn ? `Session directory changed: ${ctx.cwd}` : `当前会话目录已切换：${ctx.cwd}`}
          </span>
          <button type="button" className="pier-term-btn" onClick={() => void handleRestart()}>
            {isEn ? 'Switch' : '切换至此目录'}
          </button>
        </div>
      )}

      {errorText && (
        <div className="pier-term-error" role="alert" data-testid="terminal-error">
          <span>{errorText}</span>
          <button type="button" className="pier-term-btn" onClick={() => void handleRestart()}>
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      )}

      <div className="pier-term-stage">
        <div
          ref={viewportRef}
          className="pier-term-viewport"
          data-testid="terminal-output"
          tabIndex={0}
          role="log"
          aria-live="off"
          aria-label={isEn ? 'Terminal output' : '终端输出'}
          onScroll={handleScroll}
          onKeyDown={handleViewportKeyDown}
          onClick={() => {
            if (!window.getSelection()?.toString()) {
              inputRef.current?.focus();
            }
          }}
        >
          {lines.map((line, index) => {
            const isLast = index === lines.length - 1;
            return (
              <div key={line.id} className="pier-term-line">
                {line.spans.length === 0
                  ? isLast && connState === 'running'
                    ? null
                    : '\u00a0'
                  : line.spans.map((span, idx) => (
                      <span key={idx} style={spanInlineStyle(span.style)}>
                        {span.text}
                      </span>
                    ))}
                {isLast && connState === 'running' && (
                  <span className="pier-term-cursor" aria-hidden="true" />
                )}
              </div>
            );
          })}
        </div>

        {!scrollLock && (
          <button
            type="button"
            className="pier-term-follow"
            data-testid="terminal-scroll-bottom"
            onClick={jumpToBottom}
          >
            ↓ {isEn ? 'Follow output' : '回到底部'}
          </button>
        )}
      </div>

      <form className="pier-term-input-bar" onSubmit={(e) => void handleSubmitCommand(e)}>
        <span className="pier-term-prompt" aria-hidden="true">
          ❯
        </span>
        {connState === 'exited' ? (
          <div className="pier-term-exited-bar">
            <span>{isEn ? 'Shell session has exited.' : '终端进程已退出。'}</span>
            <button
              type="button"
              className="pier-term-run-btn"
              onClick={() => void handleRestart()}
            >
              {isEn ? 'Restart' : '重启终端'}
            </button>
          </div>
        ) : (
          <>
            <input
              ref={inputRef}
              type="text"
              className="pier-term-input"
              data-testid="terminal-command-input"
              value={command}
              disabled={connState !== 'running'}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={
                isEn
                  ? 'Type command and press Enter… (Ctrl+C to interrupt)'
                  : '输入命令，按 Enter 执行…（Ctrl+C 中断）'
              }
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={handleInputKeyDown}
            />
            <button
              type="submit"
              className="pier-term-run-btn"
              data-testid="terminal-send"
              disabled={connState !== 'running'}
              title={isEn ? 'Run command (Enter)' : '执行命令（Enter）'}
            >
              ↵
            </button>
          </>
        )}
      </form>
    </div>
  );
}
