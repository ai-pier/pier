import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import { PierClient, type PierDevice } from '@ai-pier/sdk';
import type { PierTheme } from './primitives/shared.ts';

export type PierSessionPickerClient = Pick<
  PierClient,
  'list' | 'devices' | 'revokeDevice' | 'subscribe'
>;

export interface PierSessionPickerProps {
  /** Pre-configured PierClient (or compatible structural client; takes precedence over `hubOrigin` / `token`). */
  client?: PierSessionPickerClient;
  /** Hub base URL (e.g. `https://hub.example.com` or `http://127.0.0.1:4477`). */
  hubOrigin?: string;
  /** Optional Bearer token (omit when authenticating with host SSO cookies). */
  token?: string;
  /** Optional custom fetch implementation (e.g. passing `{ credentials: 'include' }`). */
  fetch?: typeof fetch;
  /** Highlighted session ID. */
  selectedSessionId?: string;
  /** Optional CLI connect command shown in the empty state. */
  connectCommand?: string;
  /** Optional secondary onboarding hint (e.g. desktop client switch instructions). */
  emptyHint?: string;
  /** Allow removing offline devices directly from the chip bar (default true). */
  allowRemoveOfflineDevice?: boolean;
  /** Subscribe to SSE catalog invalidation events (default true). */
  live?: boolean;
  /** Optional explicit theme override (`'light'` or `'dark'`). */
  theme?: PierTheme;
  /** Fired when the user selects a session. */
  onSelect?: (session: Session) => void;
  /** Fired when loading or removing a device fails. */
  onError?: (error: Error) => void;
  className?: string;
}

function shortCwd(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean);
  return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : cwd;
}

function relativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  return `${Math.round(hrs / 24)} 天前`;
}

function platformBadge(platform?: string): string | undefined {
  if (!platform) return undefined;
  if (platform.startsWith('darwin')) return 'macOS';
  if (platform.startsWith('linux')) return 'Linux';
  if (platform.startsWith('win32')) return 'Windows';
  return platform;
}

function activityClass(state?: string): string {
  if (state === 'running') return 'is-running';
  if (state === 'waiting-approval' || state === 'waiting-input') return 'is-attention';
  if (state === 'failed') return 'is-failed';
  return 'is-idle';
}

export function PierSessionPicker({
  client: givenClient,
  hubOrigin,
  token,
  fetch: customFetch,
  selectedSessionId,
  connectCommand,
  emptyHint,
  allowRemoveOfflineDevice = true,
  live = true,
  theme,
  onSelect,
  onError,
  className,
}: PierSessionPickerProps) {
  const client = useMemo(
    () =>
      givenClient ??
      new PierClient({
        baseUrl: hubOrigin ?? '',
        token,
        fetch: customFetch,
      }),
    [givenClient, hubOrigin, token, customFetch],
  );

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [devices, setDevices] = useState<PierDevice[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState('all');
  const [query, setQuery] = useState('');
  const [removingId, setRemovingId] = useState('');
  const [copied, setCopied] = useState(false);

  // Inline host callbacks change identity every render; keep them in a ref so
  // the load effect does not re-run and flash the loading state.
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [list, workspace] = await Promise.all([
        client.list(),
        client.devices().catch(() => undefined),
      ]);
      setSessions(list.sessions);
      const devList = workspace?.devices ?? [];
      setDevices(devList);
      setActiveDeviceId((prev) =>
        prev !== 'all' && !devList.some((d) => d.id === prev) ? 'all' : prev,
      );
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error('读取会话目录失败');
      setError(err.message);
      onErrorRef.current?.(err);
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = client.subscribe(() => {}, {
      onCatalog() {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          void load();
        }, 250);
      },
    });
    return () => {
      if (timer) clearTimeout(timer);
      stop();
    };
  }, [client, live, load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (activeDeviceId !== 'all' && s.device?.id !== activeDeviceId) return false;
      if (!q) return true;
      return [s.title, s.cwd, s.agentLabel, s.agent, s.device?.name, s.id]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(q));
    });
  }, [sessions, activeDeviceId, query]);

  const defaultCmd =
    connectCommand ??
    (hubOrigin ? `pier connect --hub ${hubOrigin.replace(/\/+$/, '')}` : 'pier connect');

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(defaultCmd);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Clipboard unavailable in non-secure contexts. */
    }
  };

  const handleRemoveDevice = async (device: PierDevice) => {
    if (removingId) return;
    setRemovingId(device.id);
    setError('');
    try {
      await client.revokeDevice(device.id);
      await load();
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error('移除设备失败');
      setError(err.message);
      onError?.(err);
    } finally {
      setRemovingId('');
    }
  };

  const onlineCount = devices.filter((d) => d.online).length;

  return (
    <div
      data-pier-ui=""
      data-pier-embed="picker"
      data-pier-theme={theme}
      className={className ? `dlg-picker ${className}` : 'dlg-picker'}
    >
      <div className="dlg-embed-head">
        <span className="dlg-embed-count">
          {devices.length > 0
            ? `${onlineCount}/${devices.length} 台设备在线 · ${sessions.length} 条会话`
            : `${sessions.length} 条会话`}
        </span>
        <button
          type="button"
          className="dlg-embed-btn"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {error && (
        <div className="dlg-embed-error" role="alert">
          {error}
        </div>
      )}

      {!loading && devices.length === 0 && sessions.length === 0 ? (
        <div className="dlg-picker-empty">
          {emptyHint && <p className="dlg-picker-hint">{emptyHint}</p>}
          <div className="dlg-picker-cmd">
            <code>{defaultCmd}</code>
            <button type="button" className="dlg-embed-btn" onClick={() => void handleCopy()}>
              {copied ? '已复制' : '复制'}
            </button>
          </div>
        </div>
      ) : (
        <>
          {devices.length > 0 && (
            <div className="dlg-picker-chips" role="group" aria-label="按设备筛选">
              <button
                type="button"
                className={`dlg-chip ${activeDeviceId === 'all' ? 'is-active' : ''}`}
                onClick={() => setActiveDeviceId('all')}
              >
                全部设备 {sessions.length}
              </button>
              {devices.map((dev) => {
                const badge = platformBadge(dev.platform);
                return (
                  <span key={dev.id} className="dlg-chip-group">
                    <button
                      type="button"
                      className={`dlg-chip ${activeDeviceId === dev.id ? 'is-active' : ''}`}
                      onClick={() => setActiveDeviceId(dev.id)}
                    >
                      <span
                        className={`dlg-dot ${dev.online ? 'is-online' : 'is-offline'}`}
                        aria-hidden="true"
                      />
                      <span>{dev.name}</span>
                      {badge && <small className="dlg-chip-tag">{badge}</small>}
                      {!dev.online && <small className="dlg-chip-tag">离线</small>}
                    </button>
                    {allowRemoveOfflineDevice && !dev.online && (
                      <button
                        type="button"
                        className="dlg-chip-remove"
                        aria-label={`移除离线设备 ${dev.name}`}
                        disabled={removingId === dev.id}
                        onClick={() => void handleRemoveDevice(dev)}
                      >
                        ×
                      </button>
                    )}
                  </span>
                );
              })}
            </div>
          )}

          <input
            type="search"
            className="dlg-picker-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索会话标题、目录、设备或运行时…"
            aria-label="搜索会话"
          />

          <div className="dlg-picker-list" role="listbox" aria-label="在线会话列表">
            {filtered.length === 0 ? (
              <div className="dlg-picker-none">暂无匹配的会话</div>
            ) : (
              filtered.map((session) => {
                const selected = session.id === selectedSessionId;
                return (
                  <button
                    key={session.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`dlg-picker-row ${selected ? 'is-selected' : ''}`}
                    onClick={() => onSelect?.(session)}
                  >
                    <span className="dlg-picker-row-top">
                      <span
                        className={`dlg-dot ${activityClass(session.activity?.state)}`}
                        aria-hidden="true"
                      />
                      <strong className="dlg-picker-title">{session.title || session.id}</strong>
                      <span className="dlg-picker-runtime">
                        {session.agentLabel || session.agent}
                      </span>
                    </span>
                    <span className="dlg-picker-row-meta">
                      {session.device?.name && <span>{session.device.name}</span>}
                      <span>{shortCwd(session.cwd)}</span>
                      <span>{relativeTime(session.updatedAt)}</span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  );
}
