import { Suspense, useCallback, useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { agentName, type RuntimeSource } from '@ai-pier/core';
import type { PierClient, PierWorkspace } from '@ai-pier/sdk';
import { AgentLogo, BrandMark } from './AgentLogo.tsx';
import { AppErrorBoundary } from './AppErrorBoundary.tsx';
import { lazyWithChunkRecovery } from './chunk-recovery.ts';
import { Icon } from './Icon.tsx';
import { parseSafeHubOrigin, problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import type { ThemeMode } from './orchestration.ts';

const ProvidersDialog = lazyWithChunkRecovery(() =>
  import('./ProvidersDialog.tsx').then((mod) => ({ default: mod.ProvidersDialog })),
);

export { parseSafeHubOrigin };

const AUTO_REDIRECT_MS = 1500;
const COUNTDOWN_TICK_MS = 100;

type NodeConnectionState = NonNullable<PierWorkspace['hub']>['connection'];

function hasLocalQueryFlag(): boolean {
  if (typeof location === 'undefined') return false;
  const value = new URLSearchParams(location.search).get('local');
  return value === '1' || value === 'true';
}

function writeLocalQueryFlag(enabled: boolean): void {
  try {
    const url = new URL(location.href);
    if (enabled) url.searchParams.set('local', '1');
    else url.searchParams.delete('local');
    history.replaceState(history.state, '', url);
  } catch {
    /* ignore restricted history environments */
  }
}

function navigateToHub(rawOrigin: string): void {
  const safe = parseSafeHubOrigin(rawOrigin);
  if (!safe) return;
  window.location.assign(safe);
}

function connectionCopy(
  state: NodeConnectionState,
  pick: <T>(zh: T, en: T) => T,
): { label: string; tone: 'connected' | 'connecting' | 'disconnected' | 'revoked'; hint?: string } {
  switch (state) {
    case 'connected':
      return { label: pick('已连接', 'Connected'), tone: 'connected' };
    case 'connecting':
      return {
        label: pick('重连中', 'Reconnecting'),
        tone: 'connecting',
        hint: pick(
          '正在重新连接主汇总中心，你仍可直接打开主汇总中心或维护本机模型通道。',
          'Reconnecting to the Hub. You can still open the Hub directly or manage local model gateways.',
        ),
      };
    case 'revoked':
      return {
        label: pick('已撤销', 'Revoked'),
        tone: 'revoked',
        hint: pick(
          '此节点配对已被主汇总中心移除，请退出工作区以恢复本机独立模式或重新配对。',
          'This node was revoked by the Hub. Leave the workspace to restore standalone mode or pair again.',
        ),
      };
    case 'disconnected':
    default:
      return {
        label: pick('已断开', 'Disconnected'),
        tone: 'disconnected',
        hint: pick(
          '与主汇总中心的连接暂时中断，守护进程会自动重连；你也可以先检查本机模型通道或退出工作区。',
          'Connection to the Hub is interrupted. The daemon will retry automatically; you can still manage local gateways or leave the workspace.',
        ),
      };
  }
}

export interface NodeRedirectViewProps {
  api: PierClient;
  workspace: PierWorkspace;
  theme: ThemeMode;
  onToggleTheme(): void;
  onLeftWorkspace(): void;
}

export function NodeRedirectView({
  api,
  workspace,
  theme,
  onToggleTheme,
  onLeftWorkspace,
}: NodeRedirectViewProps) {
  const { isEn, pick, toggleLocale } = useLocale();
  const [stayLocal, setStayLocal] = useState<boolean>(() => hasLocalQueryFlag());
  const [remainingMs, setRemainingMs] = useState<number>(AUTO_REDIRECT_MS);
  const [showProviders, setShowProviders] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);

  const connection: NodeConnectionState = workspace.hub?.connection ?? 'disconnected';
  const rawHubOrigin = workspace.hub?.origin;
  const rawConsoleUrl = workspace.hub?.consoleUrl;
  const safeConsoleUrl = parseSafeHubOrigin(rawConsoleUrl);
  const safeHubOrigin = safeConsoleUrl ?? parseSafeHubOrigin(rawHubOrigin);
  const displayedHubTarget = safeConsoleUrl ?? rawHubOrigin;
  const shouldAutoRedirect =
    connection === 'connected' &&
    Boolean(safeHubOrigin) &&
    !stayLocal &&
    !showProviders &&
    !confirmLeave;

  useEffect(() => {
    const syncLocalFlag = () => setStayLocal(hasLocalQueryFlag());
    window.addEventListener('popstate', syncLocalFlag);
    return () => window.removeEventListener('popstate', syncLocalFlag);
  }, []);

  useEffect(() => {
    if (!shouldAutoRedirect || !safeHubOrigin) return;
    const startedAt = Date.now();
    setRemainingMs(AUTO_REDIRECT_MS);
    const tick = window.setInterval(() => {
      const left = Math.max(0, AUTO_REDIRECT_MS - (Date.now() - startedAt));
      setRemainingMs(left);
    }, COUNTDOWN_TICK_MS);
    const timer = window.setTimeout(() => {
      window.clearInterval(tick);
      setRemainingMs(0);
      navigateToHub(safeHubOrigin);
    }, AUTO_REDIRECT_MS);
    return () => {
      window.clearInterval(tick);
      window.clearTimeout(timer);
    };
  }, [shouldAutoRedirect, safeHubOrigin]);

  const runtimesQuery = useQuery<RuntimeSource[]>({
    queryKey: ['runtimes', ''],
    queryFn: ({ signal }) => api.runtimes({ signal }),
    enabled: !shouldAutoRedirect,
    retry: false,
  });

  const leaveMutation = useMutation({
    mutationFn: () => api.leaveDevice({ force: true }),
    onSuccess: () => {
      setConfirmLeave(false);
      writeLocalQueryFlag(false);
      onLeftWorkspace();
    },
  });

  const handleStayLocal = useCallback(() => {
    writeLocalQueryFlag(true);
    setStayLocal(true);
  }, []);

  const handleOpenHub = useCallback(() => {
    if (!safeHubOrigin) return;
    navigateToHub(safeHubOrigin);
  }, [safeHubOrigin]);

  const statusMeta = connectionCopy(connection, pick);
  const progressPct = Math.min(
    100,
    Math.max(0, ((AUTO_REDIRECT_MS - remainingMs) / AUTO_REDIRECT_MS) * 100),
  );
  const secondsText = (remainingMs / 1000).toFixed(1);

  return (
    <div className="node-redirect-shell" data-testid="node-redirect-view">
      <main
        className="node-redirect-card"
        data-testid={shouldAutoRedirect ? 'node-redirect-card' : 'node-ops-card'}
        aria-labelledby="node-view-heading"
      >
        <header className="node-card-header">
          <div className="node-brand">
            <BrandMark size={30} />
            <div className="node-brand-meta">
              <div className="node-brand-row">
                <strong lang="en">AI Pier</strong>
                <span className="node-role-pill">{pick('采集节点', 'Collector Node')}</span>
              </div>
              <small>{workspace.name}</small>
            </div>
          </div>
          <div className="node-header-controls">
            <button
              type="button"
              className="btn btn-ghost node-locale-btn"
              data-testid="node-locale-toggle"
              aria-label={pick('切换为英文界面', 'Switch to Chinese')}
              onClick={toggleLocale}
            >
              {isEn ? '中文' : 'EN'}
            </button>
            <button
              type="button"
              className="icon-button"
              data-testid="node-theme-toggle"
              aria-label={
                theme === 'dark'
                  ? pick('切换为浅色外观', 'Switch to light theme')
                  : pick('切换为深色外观', 'Switch to dark theme')
              }
              title={
                theme === 'dark'
                  ? pick('切换为浅色外观', 'Switch to light theme')
                  : pick('切换为深色外观', 'Switch to dark theme')
              }
              onClick={onToggleTheme}
            >
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
            </button>
          </div>
        </header>

        {shouldAutoRedirect ? (
          <section className="node-redirect-body">
            <div
              className="node-status-pill is-connected"
              data-testid="node-connection-badge"
              data-connection="connected"
            >
              <i aria-hidden="true" />
              <span>{statusMeta.label}</span>
            </div>

            <h1 id="node-view-heading" className="node-title">
              {pick('已接入主汇总中心，正在跳转…', 'Connected to Hub, redirecting…')}
            </h1>

            <p className="node-subtitle">
              {pick('已加入工作区：', 'Joined workspace: ')}
              <code className="node-origin-code">{safeHubOrigin}</code>
            </p>

            <div className="node-progress-track" aria-hidden="true">
              <div className="node-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>

            <p className="node-countdown-note" role="status" data-testid="node-redirect-countdown">
              {pick(
                `${secondsText} 秒后自动前往主汇总中心`,
                `Redirecting to your Hub in ${secondsText}s`,
              )}
            </p>

            <div className="node-redirect-actions">
              <button
                type="button"
                className="btn btn-primary node-action-btn"
                data-testid="node-open-hub-btn"
                onClick={handleOpenHub}
              >
                {pick('进入主汇总中心 ↗', 'Open Hub ↗')}
              </button>
              <button
                type="button"
                className="btn node-action-btn"
                data-testid="node-stay-local-btn"
                onClick={handleStayLocal}
              >
                {pick('停留在节点运维页', 'Stay on node ops page')}
              </button>
            </div>
          </section>
        ) : (
          <section className="node-ops-body">
            <div className="node-ops-heading-row">
              <h1 id="node-view-heading" className="node-title">
                {pick('采集节点运维页', 'Collector Node Maintenance')}
              </h1>
              <span
                className={`node-status-pill is-${statusMeta.tone}`}
                data-testid="node-connection-badge"
                data-connection={connection}
              >
                <i aria-hidden="true" />
                <span>{statusMeta.label}</span>
              </span>
            </div>

            <p className="node-subtitle">
              {pick(
                '当前设备已接入主汇总中心，不展示本机工作台；请在主汇总中心查看与操作跨设备会话。',
                'This machine is paired as a collector node. Open your Hub to browse and operate sessions across devices.',
              )}
            </p>

            {workspace.hub?.lastError && (
              <div
                role="alert"
                className="node-connection-error"
                data-testid="node-connection-error"
              >
                <strong>{workspace.hub.lastError.message}</strong>
                {workspace.hub.lastError.hint && <p>{workspace.hub.lastError.hint}</p>}
              </div>
            )}

            <dl className="node-meta-list">
              <div className="node-meta-row">
                <dt>{pick('设备名称', 'Device')}</dt>
                <dd data-testid="node-device-name">{workspace.name}</dd>
              </div>
              <div className="node-meta-row">
                <dt>{pick('已加入工作区：', 'Hub Origin')}</dt>
                <dd>
                  {displayedHubTarget ? (
                    <code className="node-origin-code" data-testid="node-hub-origin">
                      {displayedHubTarget}
                    </code>
                  ) : (
                    <span className="node-muted-text">—</span>
                  )}
                </dd>
              </div>
              {runtimesQuery.data !== undefined && (
                <div className="node-meta-row" data-testid="node-runtimes-summary">
                  <dt>{pick('本机运行时', 'Local Runtimes')}</dt>
                  <dd>
                    {runtimesQuery.data.length > 0 ? (
                      <ul className="node-runtime-chips">
                        {runtimesQuery.data.map((rt) => (
                          <li key={rt.id} className="node-runtime-chip">
                            <AgentLogo agent={rt.id} label={rt.label} size="sm" decorative />
                            <span>{agentName(rt.id, rt.label)}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span className="node-muted-text">
                        {pick('未启用本机运行时', 'No local runtimes enabled')}
                      </span>
                    )}
                  </dd>
                </div>
              )}
            </dl>

            {statusMeta.hint && (
              <p
                className={`node-notice is-${statusMeta.tone}`}
                role={statusMeta.tone === 'revoked' ? 'alert' : 'status'}
              >
                {statusMeta.hint}
              </p>
            )}

            {rawHubOrigin && !safeHubOrigin && (
              <p className="problem" role="alert">
                {pick(
                  '主汇总中心地址协议无效，已阻止直接跳转。请核对配置或退出工作区后重新配对。',
                  'Hub origin uses an unsupported URL protocol and navigation is blocked. Re-pair or leave this workspace.',
                )}
              </p>
            )}

            <button
              type="button"
              className="btn btn-primary node-primary-cta"
              data-testid="node-open-hub-btn"
              disabled={!safeHubOrigin}
              onClick={handleOpenHub}
            >
              {pick('进入主汇总中心 ↗', 'Open Hub ↗')}
            </button>

            <div className="node-ops-divider" role="separator" />

            <div className="node-ops-entries">
              <div className="node-ops-item">
                <div className="node-ops-item-info">
                  <div className="node-ops-item-title">
                    <Icon name="gateway" size={15} />
                    <span>{pick('本机模型通道', 'Local Model Gateways')}</span>
                  </div>
                  <p>
                    {pick(
                      '管理本机 Codex / Claude 等代理通道与默认模型配置。',
                      'Manage local proxy gateways and default models on this node.',
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn"
                  data-testid="node-open-providers-btn"
                  onClick={() => setShowProviders(true)}
                >
                  {pick('配置通道', 'Configure')}
                </button>
              </div>

              <div className="node-ops-item">
                <div className="node-ops-item-info">
                  <div className="node-ops-item-title is-danger">
                    <Icon name="logout" size={15} />
                    <span>{pick('退出工作区（解除配对）', 'Leave Workspace (Unpair)')}</span>
                  </div>
                  <p>
                    {pick(
                      '解除与主汇总中心的绑定，解绑后本机将自动恢复为独立工作台。',
                      'Unpair from the Hub and restore this device as a standalone workspace.',
                    )}
                  </p>
                </div>
                {!confirmLeave && (
                  <button
                    type="button"
                    className="btn node-danger-outline-btn"
                    data-testid="node-leave-btn"
                    onClick={() => {
                      leaveMutation.reset();
                      setConfirmLeave(true);
                    }}
                  >
                    {pick('退出工作区', 'Leave')}
                  </button>
                )}
              </div>

              {confirmLeave && (
                <div
                  className="node-leave-confirm"
                  role="region"
                  aria-label={pick('确认退出工作区', 'Confirm leaving workspace')}
                  data-testid="node-leave-confirm"
                >
                  <p>
                    {pick(
                      '确定解除与主汇总中心的配对吗？本机会话将停止同步至主汇总中心，并刷新回到本机独立工作台。',
                      'Are you sure you want to unpair from the Hub? Local sessions will stop syncing and this page will return to the standalone Hub workspace.',
                    )}
                  </p>
                  <div className="node-leave-confirm-actions">
                    <button
                      type="button"
                      className="btn node-danger-solid-btn"
                      data-testid="node-leave-confirm-btn"
                      disabled={leaveMutation.isPending}
                      onClick={() => leaveMutation.mutate()}
                    >
                      {leaveMutation.isPending
                        ? pick('正在退出…', 'Leaving…')
                        : pick('确认退出工作区', 'Confirm Leave')}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      data-testid="node-leave-cancel-btn"
                      disabled={leaveMutation.isPending}
                      onClick={() => {
                        leaveMutation.reset();
                        setConfirmLeave(false);
                      }}
                    >
                      {pick('取消', 'Cancel')}
                    </button>
                  </div>
                </div>
              )}

              {leaveMutation.error && (
                <p className="problem" role="alert">
                  {problem(leaveMutation.error)}
                </p>
              )}
            </div>
          </section>
        )}
      </main>

      {showProviders && (
        <AppErrorBoundary
          variant="modal"
          section="node-providers"
          resetKey={showProviders ? 1 : 0}
          onDismiss={() => setShowProviders(false)}
        >
          <Suspense fallback={null}>
            <ProvidersDialog client={api} close={() => setShowProviders(false)} />
          </Suspense>
        </AppErrorBoundary>
      )}
    </div>
  );
}
