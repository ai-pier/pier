import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  nativeProviderId,
  providerAllowsAgent,
  type CreateCatalogSnapshot,
  type ProviderWireApi,
} from '@ai-pier/core';
import type {
  PierHostViewTarget,
  PierQuickConfigSectionContext,
  PierWebSlot,
  PierWebSlotContexts,
  PierWebSlotMountHandle,
} from '@ai-pier/core/plugin';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { usePierPluginHost } from '@ai-pier/react/shell';
import type { RegisteredQuickConfigSection } from '@ai-pier/sdk/plugins';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { hasIconName, Icon } from './Icon.tsx';
import type { ThemeMode } from './orchestration.ts';
import { createPluginExecutionPickerMount } from './plugin-execution-picker.tsx';
import { PluginSlot, usePlugins } from './plugin-host.ts';
import { localizedText } from './useWorkspaceViewPartition.ts';

interface RuntimeProxyChoice {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly wireApi: ProviderWireApi;
  readonly isDefaultGateway: boolean;
}

interface RuntimeDefaultRow {
  readonly agent: string;
  readonly label: string;
  readonly activeProviderId: string;
  readonly activeWireApi?: ProviderWireApi;
  readonly proxies: readonly RuntimeProxyChoice[];
}

function deriveRuntimeRows(catalog: CreateCatalogSnapshot): RuntimeDefaultRow[] {
  const providerById = new Map(catalog.providers.map((p) => [p.id, p]));
  const rows: RuntimeDefaultRow[] = [];
  for (const runtime of catalog.runtimes) {
    if (!runtime.canCreate) continue;
    const supported = runtime.supportedWireApis ?? [];
    const proxies: RuntimeProxyChoice[] = [];
    for (const channel of catalog.channels) {
      if (channel.agent !== runtime.id || channel.mode !== 'proxy') continue;
      const profile = providerById.get(channel.providerId);
      const wireApi = profile?.wireApi;
      if (!wireApi || !supported.includes(wireApi)) continue;
      if (!providerAllowsAgent(profile, runtime.id)) continue;
      proxies.push({
        providerId: channel.providerId,
        providerLabel: channel.providerLabel,
        wireApi,
        isDefaultGateway: Boolean(channel.isDefaultGateway),
      });
    }
    const activeProxy = proxies.find((item) => item.isDefaultGateway);
    rows.push({
      agent: runtime.id,
      label: runtime.label || runtime.id,
      activeProviderId: activeProxy?.providerId ?? nativeProviderId,
      activeWireApi: activeProxy?.wireApi,
      proxies,
    });
  }
  return rows;
}

function disposeMountHandle(handle: unknown): void {
  if (typeof handle === 'function') {
    (handle as () => void)();
  } else if (handle && typeof handle === 'object' && 'dispose' in handle) {
    const dispose = (handle as { dispose?: () => void }).dispose;
    if (typeof dispose === 'function') dispose();
  }
}

function QuickConfigSectionMount({
  entry,
  context,
}: {
  entry: RegisteredQuickConfigSection;
  context: PierQuickConfigSectionContext;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<unknown>(undefined);
  const latestContextRef = useRef(context);
  latestContextRef.current = context;

  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    handleRef.current = entry.section.mount(node, latestContextRef.current);
    return () => {
      const current = handleRef.current;
      handleRef.current = undefined;
      disposeMountHandle(current);
    };
  }, [entry.section.mount]);

  useLayoutEffect(() => {
    const current = handleRef.current;
    if (current && typeof current === 'object' && 'update' in current) {
      const update = (current as { update?: (ctx: PierQuickConfigSectionContext) => void }).update;
      if (typeof update === 'function') update(context);
    }
  }, [context]);

  return (
    <div
      ref={containerRef}
      className="quick-config-section-mount"
      data-plugin={entry.pluginId}
      data-quick-config-section-body={entry.section.id}
    />
  );
}

function QuickConfigSectionCard({
  entry,
  context,
  isEn,
}: {
  entry: RegisteredQuickConfigSection;
  context: PierQuickConfigSectionContext;
  isEn: boolean;
}) {
  const [collapsed, setCollapsed] = useState(Boolean(entry.section.defaultCollapsed));
  const title = localizedText(entry.section.title, isEn);
  const summary = entry.section.summary ? localizedText(entry.section.summary, isEn) : undefined;
  const iconName = hasIconName(entry.section.icon) ? entry.section.icon : 'layers';
  const toggleLabel = collapsed
    ? isEn
      ? `Expand ${title}`
      : `展开 ${title}`
    : isEn
      ? `Collapse ${title}`
      : `收起 ${title}`;

  return (
    <section
      className={'quick-config-card' + (collapsed ? ' is-collapsed' : '')}
      data-testid={`quick-config-section-${entry.pluginId}-${entry.section.id}`}
      data-plugin={entry.pluginId}
      data-quick-config-section={entry.section.id}
    >
      <div className="quick-config-card-head">
        <div className="quick-config-card-title-row">
          <span className="quick-config-card-icon" aria-hidden="true">
            <Icon name={iconName} size={16} />
          </span>
          <div className="quick-config-card-heading-copy">
            <h2>{title}</h2>
            {summary && <p className="quick-config-card-summary">{summary}</p>}
          </div>
        </div>
        <div className="quick-config-card-actions">
          {entry.section.onOpenFullSettings && (
            <button
              type="button"
              className="quick-config-action-btn"
              data-testid={`quick-config-section-settings-${entry.section.id}`}
              onClick={() => entry.section.onOpenFullSettings?.(context)}
            >
              <Icon name="settings" size={14} />
              <span>{isEn ? 'Settings' : '完整配置'}</span>
            </button>
          )}
          <button
            type="button"
            className="quick-config-collapse-btn"
            aria-expanded={!collapsed}
            aria-label={toggleLabel}
            title={toggleLabel}
            data-testid={`quick-config-section-toggle-${entry.section.id}`}
            onClick={() => setCollapsed((prev) => !prev)}
          >
            <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={15} />
          </button>
        </div>
      </div>
      {!collapsed && (
        <div className="quick-config-card-body">
          <QuickConfigSectionMount entry={entry} context={context} />
        </div>
      )}
    </section>
  );
}

export function QuickConfigPage({
  api,
  isAdmin = true,
  theme,
  isActive = true,
  onOpenProviders,
  onOpenView,
  onOpenWorkspaceView,
  onOpenPluginSettings,
}: {
  api: PierClient;
  isAdmin?: boolean;
  theme: ThemeMode;
  isActive?: boolean;
  onOpenProviders(): void;
  onOpenView(view: PierHostViewTarget): void;
  onOpenWorkspaceView(viewId: string): void;
  onOpenPluginSettings(pluginId: string): void;
}) {
  const { locale, isEn, pick } = useLocale();
  const pluginHost = usePierPluginHost();
  const host = usePlugins();
  const cache = useQueryClient();
  const [pendingAgent, setPendingAgent] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  const catalogQuery = useQuery({
    queryKey: ['create-catalog'],
    queryFn: ({ signal }) => api.createCatalog({ signal }),
    enabled: isAdmin,
    retry: false,
  });

  const setDefaultMutation = useMutation({
    mutationFn: ({
      wireApi,
      providerId,
    }: {
      agent: string;
      wireApi: ProviderWireApi;
      providerId: string | null;
    }) => api.setProviderDefault(wireApi, providerId),
    onMutate: ({ agent }) => {
      setPendingAgent(agent);
      setSwitchError(null);
    },
    onError: (err) => {
      setSwitchError(problem(err));
    },
    onSettled: async () => {
      setPendingAgent(null);
      await Promise.all([
        cache.invalidateQueries({ queryKey: ['create-catalog'] }),
        cache.invalidateQueries({ queryKey: ['providers'] }),
        cache.invalidateQueries({ queryKey: ['provider-defaults'] }),
      ]);
    },
  });

  const mountExecutionPicker = useCallback(
    createPluginExecutionPickerMount({ client: api, queryClient: cache, locale }),
    [api, cache, locale],
  );

  const mountSlot = useCallback(
    <K extends PierWebSlot>(
      name: K,
      container: HTMLElement,
      initialContext: PierWebSlotContexts[K],
    ): PierWebSlotMountHandle<PierWebSlotContexts[K]> => {
      let currentContext = initialContext;
      let disposed = false;
      const mounted = new Map<
        string,
        {
          node: HTMLDivElement;
          mountFn: (node: HTMLElement, ctx: unknown) => unknown;
          handle?: { update?(ctx: unknown): void; dispose?(): void };
        }
      >();
      const reconcile = () => {
        if (disposed) return;
        const desired = pluginHost.slots.filter((slot) => slot.name === name);
        const desiredIds = new Set(desired.map((slot) => slot.id));
        for (const [id, entry] of mounted) {
          if (!desiredIds.has(id)) {
            entry.handle?.dispose?.();
            entry.node.remove();
            mounted.delete(id);
          }
        }
        for (const slot of desired) {
          const existing = mounted.get(slot.id);
          if (existing && existing.mountFn === slot.mount) {
            existing.handle?.update?.(currentContext);
            continue;
          }
          if (existing) {
            existing.handle?.dispose?.();
            existing.node.remove();
            mounted.delete(slot.id);
          }
          const node = container.ownerDocument.createElement('div');
          node.dataset.plugin = slot.id;
          node.dataset.slot = name;
          container.appendChild(node);
          const raw = slot.mount(node, currentContext);
          const handle = raw && typeof raw === 'object' ? raw : undefined;
          mounted.set(slot.id, { node, mountFn: slot.mount, handle });
        }
      };
      reconcile();
      const unsub = pluginHost.subscribe(reconcile);
      return {
        update(nextContext) {
          currentContext = nextContext;
          reconcile();
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          unsub();
          for (const entry of mounted.values()) {
            entry.handle?.dispose?.();
            entry.node.remove();
          }
          mounted.clear();
        },
      };
    },
    [pluginHost],
  );

  const bannerContext = useMemo(
    () => ({
      isEn,
      locale,
      theme,
      isActive,
      openView: onOpenView,
      openWorkspaceView: onOpenWorkspaceView,
      openPluginSettings: onOpenPluginSettings,
    }),
    [isEn, locale, theme, isActive, onOpenView, onOpenWorkspaceView, onOpenPluginSettings],
  );

  const devices = host.getState().devices;
  const sectionContext = useMemo<PierQuickConfigSectionContext>(
    () => ({
      isEn,
      locale,
      theme,
      isActive,
      devices,
      openView: onOpenView,
      openWorkspaceView: onOpenWorkspaceView,
      openPluginSettings: onOpenPluginSettings,
      mountExecutionPicker,
      mountSlot,
    }),
    [
      isEn,
      locale,
      theme,
      isActive,
      devices,
      onOpenView,
      onOpenWorkspaceView,
      onOpenPluginSettings,
      mountExecutionPicker,
      mountSlot,
    ],
  );

  const visibleSections = useMemo(
    () =>
      host.quickConfigSections.filter((entry) =>
        entry.section.isVisible ? entry.section.isVisible() !== false : true,
      ),
    [host.quickConfigSections, host.version],
  );

  const runtimeRows = useMemo(
    () => (catalogQuery.data ? deriveRuntimeRows(catalogQuery.data) : []),
    [catalogQuery.data],
  );

  const isForbidden =
    !isAdmin ||
    (catalogQuery.error instanceof PierClientError && catalogQuery.error.status === 403);

  const handleSelectGateway = (
    row: RuntimeDefaultRow,
    targetProviderId: string | null,
    targetWireApi?: ProviderWireApi,
  ) => {
    if (setDefaultMutation.isPending) return;
    if (targetProviderId === null) {
      if (row.activeProviderId === nativeProviderId || !row.activeWireApi) return;
      setDefaultMutation.mutate({ agent: row.agent, wireApi: row.activeWireApi, providerId: null });
      return;
    }
    if (row.activeProviderId === targetProviderId || !targetWireApi) return;
    setDefaultMutation.mutate({
      agent: row.agent,
      wireApi: targetWireApi,
      providerId: targetProviderId,
    });
  };

  return (
    <main
      className="workspace-page quick-config-page"
      data-testid="quick-config-page"
      aria-label={pick('常用配置', 'Quick Config')}
    >
      <div className="page-content quick-config-content">
        <header className="quick-config-header">
          <div>
            <h1>{pick('常用配置', 'Quick Config')}</h1>
            <p className="quick-config-subtitle">
              {pick(
                '常用默认通道与已装插件的高频开关',
                'Default channels for new sessions and frequent controls from installed plugins',
              )}
            </p>
          </div>
        </header>

        <div className="quick-config-banner-slot" data-testid="quick-config-banner-slot">
          <PluginSlot name="quick-config.banner" theme={theme} context={bannerContext} />
        </div>

        <div className="quick-config-stack">
          <section
            className="quick-config-card"
            data-testid="quick-config-new-session-defaults"
            aria-label={pick('新建会话默认', 'New Session Defaults')}
          >
            <div className="quick-config-card-head">
              <div className="quick-config-card-title-row">
                <span className="quick-config-card-icon" aria-hidden="true">
                  <Icon name="sliders" size={16} />
                </span>
                <div className="quick-config-card-heading-copy">
                  <h2>{pick('新建会话默认', 'New Session Defaults')}</h2>
                  <p className="quick-config-card-summary">
                    {pick(
                      '为各运行时选择新建会话时默认使用的模型通道',
                      'Choose the default gateway for new sessions per runtime',
                    )}
                  </p>
                </div>
              </div>
              {isAdmin && (
                <div className="quick-config-card-actions">
                  <button
                    type="button"
                    className="quick-config-action-btn"
                    data-testid="quick-config-manage-providers"
                    onClick={onOpenProviders}
                  >
                    <Icon name="gateway" size={14} />
                    <span>{pick('管理全部通道', 'Manage all gateways')}</span>
                  </button>
                </div>
              )}
            </div>

            <div className="quick-config-card-body">
              {isForbidden ? (
                <p className="quick-config-status" role="status">
                  {pick(
                    '仅工作区管理员可修改新建会话默认通道。',
                    'Only workspace administrators can update default gateways for new sessions.',
                  )}
                </p>
              ) : catalogQuery.isPending ? (
                <p className="quick-config-status" role="status">
                  {pick('正在加载运行时与通道…', 'Loading runtimes and gateways…')}
                </p>
              ) : catalogQuery.isError ? (
                <div className="quick-config-error" role="alert">
                  <span>{problem(catalogQuery.error)}</span>
                  <button
                    type="button"
                    className="quick-config-action-btn"
                    onClick={() => void catalogQuery.refetch()}
                  >
                    {pick('重试', 'Retry')}
                  </button>
                </div>
              ) : runtimeRows.length === 0 ? (
                <p className="quick-config-status" role="status">
                  {pick(
                    '当前设备尚未检测到可新建会话的运行时。',
                    'No runtimes supporting new sessions were detected on this device.',
                  )}
                </p>
              ) : (
                <div className="quick-config-runtime-list">
                  {runtimeRows.map((row) => {
                    const rowBusy = pendingAgent === row.agent || setDefaultMutation.isPending;
                    return (
                      <div
                        key={row.agent}
                        className="quick-config-runtime-row"
                        data-testid={`quick-config-runtime-${row.agent}`}
                      >
                        <div className="quick-config-runtime-meta">
                          <span className="quick-config-runtime-name">{row.label}</span>
                        </div>
                        {row.proxies.length === 0 ? (
                          <span
                            className="quick-config-native-only-pill"
                            data-testid={`quick-config-native-only-${row.agent}`}
                          >
                            {pick('仅原生', 'Native only')}
                          </span>
                        ) : (
                          <div
                            className="quick-config-segmented"
                            role="radiogroup"
                            aria-label={row.label}
                          >
                            <button
                              type="button"
                              role="radio"
                              aria-checked={row.activeProviderId === nativeProviderId}
                              className={
                                'quick-config-segment-btn' +
                                (row.activeProviderId === nativeProviderId ? ' is-active' : '')
                              }
                              data-testid={`quick-config-choice-${row.agent}-native`}
                              disabled={rowBusy}
                              onClick={() => handleSelectGateway(row, null)}
                            >
                              {pick('原生', 'Native')}
                            </button>
                            {row.proxies.map((proxy) => {
                              const active = row.activeProviderId === proxy.providerId;
                              return (
                                <button
                                  key={proxy.providerId}
                                  type="button"
                                  role="radio"
                                  aria-checked={active}
                                  className={
                                    'quick-config-segment-btn' + (active ? ' is-active' : '')
                                  }
                                  data-testid={`quick-config-choice-${row.agent}-${proxy.providerId}`}
                                  disabled={rowBusy}
                                  onClick={() =>
                                    handleSelectGateway(row, proxy.providerId, proxy.wireApi)
                                  }
                                >
                                  {proxy.providerLabel}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {switchError && (
                <div className="quick-config-error" role="alert">
                  <span>{switchError}</span>
                </div>
              )}

              <p className="quick-config-footnote">
                <Icon name="info" size={14} />
                <span>
                  {pick(
                    '仅影响在 AI Pier 中新建的会话，不修改已有会话，也不改动你本机终端的原生配置。',
                    'Only affects new sessions created in AI Pier. Existing sessions and your local terminal config remain untouched.',
                  )}
                </span>
              </p>
            </div>
          </section>

          {visibleSections.map((entry) => (
            <QuickConfigSectionCard
              key={entry.key}
              entry={entry}
              context={sectionContext}
              isEn={isEn}
            />
          ))}
        </div>
      </div>
    </main>
  );
}
