import { maintenanceLabel, maintenanceExpiry, duringMaintenance } from '@ai-pier/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DevicePairCodeResult, RuntimeSource } from '@ai-pier/core';
import type {
  PierClient,
  PierDevice,
  PierWorkspace,
  SharedEventStream,
  WorkspaceDeviceSummary,
} from '@ai-pier/sdk';
import { DevicePairCodeBox } from './DevicePairCodeBox.tsx';
import {
  formatError,
  formatRelativeTime,
  formatRuntimeLabel,
  isExpectedCapabilityStatus,
  isLoopbackOrigin,
  platformLabel,
  usePierClient,
  type PierConnectionProps,
  type PierLocale,
} from './shared.ts';

export type PierDevicesPanelClient = Pick<PierClient, 'devices'> &
  Partial<
    Pick<
      PierClient,
      | 'workspaceDevices'
      | 'runtimes'
      | 'createDevicePairCode'
      | 'deviceInvitation'
      | 'revokeDevice'
      | 'renameDevice'
      | 'pruneOfflineDevices'
      | 'subscribe'
    >
  >;

export interface PierDevicesPanelProps extends PierConnectionProps<PierDevicesPanelClient> {
  /** Optional shared SSE stream to refresh device connectivity in real time. */
  eventStream?: SharedEventStream;
  /** Default origin advertised when generating pair codes (falls back to `suggestedOrigin` or current page origin). */
  defaultOrigin?: string;
  /** Enable one-click pair code generation when running as a hub (default true). */
  allowPairCode?: boolean;
  /** Enable revoking paired remote devices (default true). */
  allowRevoke?: boolean;
  /** Enable renaming paired remote devices (default true). */
  allowRename?: boolean;
  /** Subscribe to live catalog events for device presence updates (default true). */
  live?: boolean;
  /** Show compact panel header (default true). */
  showHeader?: boolean;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** Fired when a pair code is generated. */
  onPairCodeCreated?: (result: DevicePairCodeResult) => void;
  /** Fired after a remote device is revoked. */
  onRevoked?: (deviceId: string) => void;
  /** Fired when a user clicks a device card. */
  onSelectDevice?: (device: PierDevice | { id: string; name: string; local: true }) => void;
  /** Fired on API errors. */
  onError?: (error: Error) => void;
  className?: string;
}

export function PierDevicesPanel({
  client: givenClient,
  eventStream,
  hubOrigin,
  token,
  fetch: customFetch,
  theme,
  defaultOrigin,
  allowPairCode = true,
  allowRevoke = true,
  allowRename = true,
  live = true,
  showHeader = true,
  locale = 'zh',
  onPairCodeCreated,
  onRevoked,
  onSelectDevice,
  onError,
  className,
}: PierDevicesPanelProps) {
  const isEn = locale === 'en';
  const client = usePierClient(givenClient, hubOrigin, token, customFetch);

  const [workspace, setWorkspace] = useState<PierWorkspace | null>(null);
  const [localRuntimes, setLocalRuntimes] = useState<RuntimeSource[]>([]);
  const [inventoryById, setInventoryById] = useState<Map<string, WorkspaceDeviceSummary>>(
    () => new Map(),
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [origin, setOrigin] = useState(
    () => defaultOrigin ?? hubOrigin ?? (typeof location !== 'undefined' ? location.origin : ''),
  );
  const [originTouched, setOriginTouched] = useState(Boolean(defaultOrigin));
  const [pairResult, setPairResult] = useState<DevicePairCodeResult | null>(null);
  const [generatingPair, setGeneratingPair] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState('');
  const [revokingId, setRevokingId] = useState('');
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [pruning, setPruning] = useState(false);

  // Stable host callback: inline closures must not change load identity and
  // trigger a full loading reload on every parent render.
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError('');
      try {
        const [ws, rtsResult, invResult] = await Promise.all([
          client.devices(),
          client.runtimes
            ? client.runtimes().then(
                (value) => ({ ok: true as const, value }),
                (cause: unknown) => ({ ok: false as const, cause }),
              )
            : Promise.resolve({ ok: true as const, value: [] as RuntimeSource[] }),
          client.workspaceDevices
            ? client.workspaceDevices().then(
                (value) => ({ ok: true as const, value }),
                (cause: unknown) => ({ ok: false as const, cause }),
              )
            : Promise.resolve({ ok: true as const, value: undefined }),
        ]);
        setWorkspace(ws);
        if (rtsResult.ok) {
          setLocalRuntimes(rtsResult.value);
        } else if (!isExpectedCapabilityStatus(rtsResult.cause)) {
          onErrorRef.current?.(
            new Error(
              formatError(
                rtsResult.cause,
                isEn ? 'Failed to load local runtimes' : '读取本机运行时失败',
              ),
            ),
          );
        }
        if (invResult.ok) {
          if (invResult.value && invResult.value.changed) {
            setInventoryById(new Map(invResult.value.devices.map((item) => [item.id, item])));
          }
        } else if (!isExpectedCapabilityStatus(invResult.cause)) {
          onErrorRef.current?.(
            new Error(
              formatError(
                invResult.cause,
                isEn ? 'Failed to load workspace device capabilities' : '读取工作区设备能力失败',
              ),
            ),
          );
        }
      } catch (cause) {
        const err = new Error(
          formatError(cause, isEn ? 'Failed to load devices' : '读取设备状态失败'),
        );
        setError(err.message);
        onErrorRef.current?.(err);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [client, isEn],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    const suggested = workspace?.suggestedOrigin;
    if (!suggested || originTouched) return;
    if (!origin.trim() || isLoopbackOrigin(origin)) {
      setOrigin(suggested);
    }
  }, [workspace?.suggestedOrigin, origin, originTouched]);

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void load(true);
      }, 300);
    };
    if (eventStream) {
      const stop = eventStream.subscribe(() => {}, {
        onCatalog: schedule,
        onMaintenance: schedule,
      });
      return () => {
        if (timer) clearTimeout(timer);
        stop();
      };
    }
    if (!client.subscribe) return;
    const stop = client.subscribe(() => {}, { onCatalog: schedule, onMaintenance: schedule });
    return () => {
      if (timer) clearTimeout(timer);
      stop();
    };
  }, [live, eventStream, client, load]);

  useEffect(() => {
    const expires =
      workspace?.devices.flatMap(({ maintenance: m }) => (m ? [maintenanceExpiry(m)] : [])) ?? [];
    if (workspace?.maintenance) expires.push(maintenanceExpiry(workspace.maintenance));
    if (!expires.length || !live) return;
    const timer = setTimeout(
      () => void load(true),
      Math.max(1000, Math.min(...expires) - Date.now() + 100),
    );
    return () => clearTimeout(timer);
  }, [workspace, live, load]);

  const handleGeneratePairCode = async () => {
    if (!client.createDevicePairCode || generatingPair) return;
    setGeneratingPair(true);
    setError('');
    try {
      const result = await client.createDevicePairCode({
        origin: origin.trim() || undefined,
      });
      setPairResult(result);
      onPairCodeCreated?.(result);
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to generate pair code' : '生成配对码失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setGeneratingPair(false);
    }
  };

  const handleRevoke = async (deviceId: string) => {
    if (!client.revokeDevice || revokingId) return;
    setRevokingId(deviceId);
    setError('');
    try {
      await client.revokeDevice(deviceId);
      setConfirmRevokeId('');
      onRevoked?.(deviceId);
      await load(true);
    } catch (cause) {
      const err = new Error(formatError(cause, isEn ? 'Failed to revoke device' : '撤销设备失败'));
      setError(err.message);
      onError?.(err);
    } finally {
      setRevokingId('');
    }
  };

  const handleRename = async () => {
    if (!editing || !editing.name.trim() || !client.renameDevice || renaming) return;
    setRenaming(true);
    setError('');
    try {
      await client.renameDevice(editing.id, editing.name.trim());
      setEditing(null);
      await load(true);
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to rename device' : '重命名设备失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setRenaming(false);
    }
  };

  const handlePruneOffline = async () => {
    if (!client.pruneOfflineDevices || pruning) return;
    setPruning(true);
    setError('');
    try {
      await client.pruneOfflineDevices(7);
      await load(true);
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to prune offline devices' : '清理离线设备失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setPruning(false);
    }
  };

  const devices = workspace?.devices ?? [];
  const onlineRemoteCount = devices.filter((d) => d.online).length;
  const offlineRemoteCount = devices.filter(
    (d) => !d.online && !duringMaintenance(d.maintenance),
  ).length;
  const canGeneratePair =
    allowPairCode && workspace?.role === 'hub' && Boolean(client.createDevicePairCode);

  return (
    <section
      data-pier-ui=""
      data-pier-primitive="devices-panel"
      data-pier-theme={theme}
      className={className ? `pier-card ${className}` : 'pier-card'}
      aria-label={isEn ? 'Devices & Runtimes' : '设备与运行时'}
    >
      {workspace?.maintenance && (
        <p role="status">{maintenanceLabel(workspace.maintenance, isEn)}</p>
      )}
      {showHeader && (
        <header className="pier-card-head">
          <div className="pier-card-head-title">
            <h3>{isEn ? 'Devices' : '设备管理'}</h3>
            {workspace && (
              <span className="pier-pill">
                {workspace.role === 'hub'
                  ? isEn
                    ? 'Hub'
                    : '汇总中心'
                  : isEn
                    ? 'Node'
                    : '采集节点'}
              </span>
            )}
            <span className="pier-muted-text">
              {devices.length > 0
                ? isEn
                  ? `${onlineRemoteCount}/${devices.length} remote online`
                  : `${onlineRemoteCount}/${devices.length} 台远端在线`
                : isEn
                  ? 'Local only'
                  : '仅本机'}
            </span>
          </div>
          <div className="pier-card-head-actions">
            {offlineRemoteCount > 0 && client.pruneOfflineDevices && (
              <button
                type="button"
                className="pier-btn is-subtle"
                disabled={pruning}
                onClick={() => void handlePruneOffline()}
              >
                {pruning ? (isEn ? 'Cleaning…' : '清理中…') : isEn ? 'Prune offline' : '清理离线'}
              </button>
            )}
            <button
              type="button"
              className="pier-btn"
              disabled={loading}
              data-testid="pier-devices-refresh"
              onClick={() => void load(false)}
            >
              {loading ? (isEn ? 'Refreshing…' : '刷新中…') : isEn ? 'Refresh' : '刷新'}
            </button>
          </div>
        </header>
      )}

      {error && (
        <div className="pier-alert is-danger" role="alert">
          {error}
        </div>
      )}

      {loading && !workspace ? (
        <div className="pier-empty-box">
          {isEn ? 'Loading workspace devices…' : '正在读取设备状态…'}
        </div>
      ) : workspace ? (
        <div className="pier-stack">
          {/* Local device */}
          <div
            className="pier-device-card is-local"
            data-testid="pier-device-local"
            onClick={() =>
              onSelectDevice?.({ id: workspace.id, name: workspace.name, local: true })
            }
          >
            <div className="pier-device-head">
              <div className="pier-device-name">
                <span className="pier-status-dot is-success" aria-hidden="true" />
                <strong>{workspace.name}</strong>
                <span className="pier-tag is-info">{isEn ? 'Local' : '本机'}</span>
              </div>
              <span className="pier-tag is-success">{isEn ? 'Online' : '在线'}</span>
            </div>
            {localRuntimes.length > 0 && (
              <div
                className="pier-runtime-pills"
                aria-label={isEn ? 'Local runtimes' : '本机运行时'}
              >
                {localRuntimes.map((rt) => (
                  <span key={rt.id} className="pier-pill">
                    {formatRuntimeLabel(rt.id, rt.label)}
                  </span>
                ))}
              </div>
            )}
            {workspace.role === 'node' && workspace.hub && (
              <div className="pier-row-meta">
                <span>
                  {isEn ? 'Hub: ' : '已接入中心：'}
                  {workspace.hub.origin}
                </span>
                <span>
                  {workspace.hub.connection === 'connected'
                    ? isEn
                      ? 'Connected'
                      : '已连接'
                    : workspace.hub.connection === 'revoked'
                      ? isEn
                        ? 'Revoked'
                        : '已被撤销'
                      : isEn
                        ? 'Connecting'
                        : '连接中'}
                </span>
              </div>
            )}
          </div>

          {/* Remote paired devices */}
          {workspace.role === 'hub' && (
            <div className="pier-section">
              <div className="pier-section-title">
                <span>{isEn ? 'Paired Remote Devices' : '远端配对设备'}</span>
                <small>{devices.length}</small>
              </div>
              {devices.length === 0 ? (
                <div className="pier-empty-box">
                  {isEn
                    ? 'No remote devices paired yet. Generate a pair code below to connect another machine.'
                    : '暂未配对远端设备，可在下方一键生成配对码接入其他机器。'}
                </div>
              ) : (
                <ul className="pier-list" role="list" data-testid="pier-devices-list">
                  {devices.map((dev) => {
                    const inv = inventoryById.get(dev.id);
                    const badge = platformLabel(dev.platform);
                    const runtimes = inv?.creationAgents ?? [];
                    const isEditing = editing?.id === dev.id;
                    const isConfirmingRevoke = confirmRevokeId === dev.id;
                    return (
                      <li key={dev.id} className="pier-device-card" data-testid="pier-device-item">
                        <div className="pier-device-head">
                          {isEditing ? (
                            <form
                              className="pier-inline-form"
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleRename();
                              }}
                            >
                              <input
                                type="text"
                                className="pier-input"
                                aria-label={isEn ? 'Device name' : '设备名称'}
                                value={editing.name}
                                maxLength={128}
                                disabled={renaming}
                                onChange={(e) => setEditing({ id: dev.id, name: e.target.value })}
                              />
                              <button
                                type="submit"
                                className="pier-btn is-primary"
                                disabled={renaming || !editing.name.trim()}
                              >
                                {isEn ? 'Save' : '保存'}
                              </button>
                              <button
                                type="button"
                                className="pier-btn"
                                disabled={renaming}
                                onClick={() => setEditing(null)}
                              >
                                {isEn ? 'Cancel' : '取消'}
                              </button>
                            </form>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="pier-device-name pier-plain-btn"
                                onClick={() => onSelectDevice?.(dev)}
                              >
                                <span
                                  className={`pier-status-dot ${dev.online ? 'is-success' : 'is-muted'}`}
                                  aria-hidden="true"
                                />
                                <strong>{dev.name}</strong>
                                {badge && <span className="pier-pill">{badge}</span>}
                                <span
                                  className={`pier-tag ${dev.online ? 'is-success' : 'is-muted'}`}
                                >
                                  {maintenanceLabel(dev.maintenance, isEn) ||
                                    (dev.online
                                      ? isEn
                                        ? 'Online'
                                        : '在线'
                                      : isEn
                                        ? 'Offline'
                                        : '离线')}
                                </span>
                              </button>
                              <div className="pier-device-actions">
                                {allowRename && client.renameDevice && !isConfirmingRevoke && (
                                  <button
                                    type="button"
                                    className="pier-btn is-subtle"
                                    onClick={() => setEditing({ id: dev.id, name: dev.name })}
                                  >
                                    {isEn ? 'Rename' : '重命名'}
                                  </button>
                                )}
                                {allowRevoke &&
                                  client.revokeDevice &&
                                  (isConfirmingRevoke ? (
                                    <>
                                      <button
                                        type="button"
                                        className="pier-btn is-danger"
                                        disabled={revokingId === dev.id}
                                        data-testid="pier-device-revoke-confirm"
                                        onClick={() => void handleRevoke(dev.id)}
                                      >
                                        {revokingId === dev.id
                                          ? isEn
                                            ? 'Revoking…'
                                            : '撤销中…'
                                          : isEn
                                            ? 'Confirm revoke'
                                            : '确认撤销'}
                                      </button>
                                      <button
                                        type="button"
                                        className="pier-btn"
                                        disabled={revokingId === dev.id}
                                        onClick={() => setConfirmRevokeId('')}
                                      >
                                        {isEn ? 'Cancel' : '取消'}
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      className="pier-btn is-danger-ghost"
                                      data-testid="pier-device-revoke"
                                      onClick={() => setConfirmRevokeId(dev.id)}
                                    >
                                      {isEn ? 'Revoke' : '撤销'}
                                    </button>
                                  ))}
                              </div>
                            </>
                          )}
                        </div>

                        <div className="pier-row-meta">
                          {dev.nodeVersion && <span>Node {dev.nodeVersion}</span>}
                          {inv?.sessionCount !== undefined && (
                            <span>
                              {isEn ? `${inv.sessionCount} sessions` : `${inv.sessionCount} 条会话`}
                            </span>
                          )}
                          {dev.lastSeen && (
                            <span>
                              {isEn ? 'Seen ' : '最近在线 '}
                              {formatRelativeTime(dev.lastSeen, locale)}
                            </span>
                          )}
                        </div>

                        {runtimes.length > 0 && (
                          <div className="pier-runtime-pills">
                            {runtimes.map((agent) => (
                              <span key={agent} className="pier-pill">
                                {formatRuntimeLabel(agent, inv?.creationAgentLabels?.[agent])}
                              </span>
                            ))}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {/* One-click pair code */}
          {canGeneratePair && (
            <DevicePairCodeBox
              origin={origin}
              suggestedOrigin={workspace.suggestedOrigin}
              pairResult={pairResult}
              generating={generatingPair}
              locale={locale}
              onOriginChange={(next) => {
                setOriginTouched(true);
                setOrigin(next);
              }}
              onGenerate={() => void handleGeneratePairCode()}
            />
          )}
        </div>
      ) : null}
    </section>
  );
}
