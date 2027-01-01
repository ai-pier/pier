import { useCallback, useEffect, useState } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { PierAssistBar, type PierAssistPreset } from '@ai-pier/react';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { createPluginExecutionPickerMount } from './plugin-execution-picker.tsx';
import {
  PluginSlot,
  useCoordinatorAssistBridge,
  usePlugins,
  type CoordinatorAssistHandler,
} from './plugin-host.ts';

import type {
  PluginManagementEntry as PluginEntry,
  PluginManagementInventory as Inventory,
} from '../../daemon/src/plugin-management.ts';
import { PluginSourcesPanel } from './PluginSourcesPanel.tsx';
import { PluginRow } from './PluginRow.tsx';
import { RestartApplyBanner } from './RestartApplyBanner.tsx';
import { RuntimeManager, useRuntimeInventory } from './RuntimeManager.tsx';

interface Request {
  path: string;
  method?: 'DELETE';
  body?: object;
  revision?: string;
  onSuccess?: () => void;
}

export interface Controls {
  busy: boolean;
  submit: (request: Request) => void;
}

type InventoryResult = { kind: 'ok'; data: Inventory } | { kind: 'unavailable'; status: 403 | 404 };

const queryKey = ['plugin-management'];

// Plugins loaded via PIER_PLUGINS are active without an entry in plugins.json.
// Fault-isolated plugins remain visible in Installed so administrators can see remediation hints.
const isInstalled = (p: PluginEntry) => p.installed || (p.active && !p.managed) || Boolean(p.issue);

function PluginManagerPanel({
  api,
  isAdmin = true,
  initialPluginId,
  onClearInitialPluginId,
  onAssist,
}: {
  api: PierClient;
  isAdmin?: boolean;
  initialPluginId?: string;
  onClearInitialPluginId?: () => void;
  onAssist?: CoordinatorAssistHandler;
}) {
  const { locale, isEn, pick } = useLocale();
  const host = usePlugins();
  const bridgeAssist = useCoordinatorAssistBridge();
  const handleAssist = onAssist ?? bridgeAssist;
  const cache = useQueryClient();
  const mountExecutionPicker = useCallback(
    createPluginExecutionPickerMount({ client: api, queryClient: cache, locale }),
    [api, cache, locale],
  );
  const [editing, setEditing] = useState(initialPluginId ?? '');
  useEffect(() => {
    setEditing(initialPluginId ?? '');
  }, [initialPluginId]);
  const exitEditing = () => {
    setEditing('');
    onClearInitialPluginId?.();
  };
  const busy = useIsMutating({ mutationKey: queryKey }) > 0;
  const inventory = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<InventoryResult> => {
      try {
        const data = await api.requestJson<Inventory>('/api/plugin-management', { signal });
        return { kind: 'ok', data };
      } catch (err) {
        if (err instanceof PierClientError && (err.status === 403 || err.status === 404)) {
          return { kind: 'unavailable', status: err.status };
        }
        throw err;
      }
    },
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.kind === 'ok' &&
      query.state.data.data.sources?.some((source) => source.enabled)
        ? 15 * 60_000
        : false,
  });
  const managementUnavailable = inventory.data?.kind === 'unavailable';
  const visiblePlugins = useQuery({
    queryKey: ['plugins-visible'],
    queryFn: ({ signal }) => api.plugins({ signal }),
    enabled: managementUnavailable,
    retry: false,
  });
  const change = useMutation({
    mutationKey: queryKey,
    mutationFn: ({ path, method, body, revision }: Request) =>
      api.requestJson<Inventory>('/api/plugin-management/' + path, {
        method: method ?? 'POST',
        headers: {
          ...(body && { 'Content-Type': 'application/json' }),
          ...(revision && { 'If-Match': '"' + revision + '"' }),
        },
        body: body && JSON.stringify(body),
      }),
    onMutate: () => cache.cancelQueries({ queryKey }),
    onSuccess: (next, request) => {
      cache.setQueryData<InventoryResult>(queryKey, { kind: 'ok', data: next });
      void cache.invalidateQueries({ queryKey: ['plugins'] });
      void cache.invalidateQueries({ queryKey: ['plugins-visible'] });
      request.onSuccess?.();
    },
  });
  const controls = { busy, submit: change.mutate };

  if (inventory.isPending)
    return <div role="status">{isEn ? 'Loading plugins…' : '正在加载插件…'}</div>;
  if (inventory.isError) {
    return (
      <div className="problem" role="alert">
        {problem(inventory.error)}
        <div>
          <button type="button" className="btn" onClick={() => void inventory.refetch()}>
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      </div>
    );
  }
  if (inventory.data.kind === 'unavailable') {
    const unavailableStatus = inventory.data.status;
    if (visiblePlugins.isPending)
      return <div role="status">{isEn ? 'Loading plugins…' : '正在加载插件…'}</div>;
    if (visiblePlugins.isError) {
      return (
        <div className="problem" role="alert">
          {problem(visiblePlugins.error)}
          <div>
            <button type="button" className="btn" onClick={() => void visiblePlugins.refetch()}>
              {isEn ? 'Retry' : '重试'}
            </button>
          </div>
        </div>
      );
    }
    const accessible = visiblePlugins.data ?? [];
    const configurableVisible = accessible.filter((p) => host.hasSlot('settings.plugin', p.id));
    const selectedVisible = configurableVisible.find((p) => p.id === editing);
    const directVisibleId =
      !selectedVisible && editing && host.hasSlot('settings.plugin', editing) ? editing : '';
    if (selectedVisible || directVisibleId) {
      const targetId = selectedVisible?.id ?? directVisibleId;
      const targetName = selectedVisible?.name ?? targetId;
      return (
        <div data-testid="plugin-settings-panel" data-plugin-id={targetId}>
          <div className="plugin-config-heading">
            <button
              type="button"
              className="icon-button"
              aria-label={isEn ? 'Back to plugins' : '返回插件列表'}
              onClick={exitEditing}
            >
              <Icon name="chevronLeft" size={16} />
            </button>
            <h2>
              {targetName} {isEn ? 'settings' : '配置'}
            </h2>
          </div>
          <PluginSlot
            name="settings.plugin"
            pluginId={targetId}
            context={{ isEn, mountExecutionPicker }}
          />
        </div>
      );
    }
    if (configurableVisible.length > 0) {
      return (
        <div className="plugin-manager">
          {unavailableStatus === 403 && (
            <div role="status">
              {isEn
                ? 'Only workspace administrators can install or remove plugins. You can configure your personal settings for available plugins below.'
                : '仅工作区管理员可安装或卸载插件，你可以在下方配置已启用插件的个人设置。'}
            </div>
          )}
          <section>
            <h2>{isEn ? 'Available plugin settings' : '可配置的插件'}</h2>
            <ul>
              {configurableVisible.map((p) => (
                <li key={p.id} data-testid={'plugin-' + p.id} className="plugin-item">
                  <div className="plugin-summary">
                    <Icon name="layers" size={17} />
                    <div>
                      <strong>{p.name}</strong>
                      {p.version && <small>{p.version}</small>}
                      {p.description && <p>{p.description}</p>}
                    </div>
                  </div>
                  <div className="plugin-actions">
                    <button type="button" className="btn" onClick={() => setEditing(p.id)}>
                      {isEn ? 'Configure' : '配置'}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      );
    }
    if (unavailableStatus === 403)
      return (
        <div role="status">
          {isEn
            ? 'Only workspace administrators can manage plugins.'
            : '仅工作区管理员可管理插件。'}
        </div>
      );
    return (
      <div role="status">
        {isEn
          ? 'Plugin management is unavailable in this workspace.'
          : '当前工作区不支持插件管理。'}
      </div>
    );
  }

  const { plugins, sources, restartRequired, canSelfRestart, issues } = inventory.data.data;
  const configurable = (p: PluginEntry) =>
    p.active && isInstalled(p) && !p.issue && host.hasSlot('settings.plugin', p.id);
  const selected = plugins.find((p) => p.id === editing && isInstalled(p));
  const directSlotPluginId =
    !selected && editing && host.hasSlot('settings.plugin', editing) ? editing : '';
  if (selected || directSlotPluginId) {
    const targetId = selected?.id ?? directSlotPluginId;
    const targetName = selected ? (selected.display?.name ?? selected.name) : targetId;
    const hasPanel = selected ? configurable(selected) : true;
    return (
      <div data-testid="plugin-settings-panel" data-plugin-id={targetId}>
        <div className="plugin-config-heading">
          <button
            type="button"
            className="icon-button"
            aria-label={isEn ? 'Back to plugins' : '返回插件列表'}
            onClick={exitEditing}
          >
            <Icon name="chevronLeft" size={16} />
          </button>
          <h2>
            {targetName} {isEn ? 'settings' : '配置'}
          </h2>
        </div>
        {hasPanel ? (
          <PluginSlot
            name="settings.plugin"
            pluginId={targetId}
            context={{ isEn, mountExecutionPicker }}
          />
        ) : (
          <div className="plugin-manager">
            <p>
              {pick(
                '此插件当前没有可用的设置面板。可在主机的 plugins.json 中编辑此条目的 options。',
                'No settings panel is active. Edit this plugin’s options in plugins.json on the host.',
              )}
            </p>
            <code>{targetId}</code>
          </div>
        )}
      </div>
    );
  }

  function row(p: PluginEntry) {
    return (
      <PluginRow
        key={[p.id, p.installed, p.enabled, p.revision].join('/')}
        plugin={p}
        plugins={plugins}
        sources={sources}
        {...controls}
        configure={p.installed || configurable(p) ? () => setEditing(p.id) : undefined}
      />
    );
  }

  const installed = plugins.filter(isInstalled);
  const available = plugins.filter((p) => !isInstalled(p));
  const activeCount = installed.filter((p) => p.active && !p.issue).length;
  const pluginAssistSummary = isEn
    ? `${installed.length} installed (${activeCount} active) · ${available.length} available to install${restartRequired ? ' · Restart pending' : ''}`
    : `已安装 ${installed.length} 个插件（${activeCount} 个运行中）· 还有 ${available.length} 个可安装${restartRequired ? ' · 有待重启变更' : ''}`;
  const pluginAssistPresets: readonly PierAssistPreset[] = [
    {
      id: 'recommend-plugins',
      label: pick('推荐适合当前工作流的插件', 'Recommend plugins for my workflow'),
      icon: 'sparkles',
      delivery: 'send-if-ready',
      intent: isEn
        ? 'Run pier plugin list to inspect installed and available extensions, and recommend which ones best fit my current workflow.'
        : '帮我运行 pier plugin list 查看已安装与可安装的扩展插件，并结合我的工作流给出安装建议',
    },
    {
      id: 'manage-extensions',
      label: pick('帮我安装或更新指定插件', 'Install or update a plugin'),
      icon: 'bolt',
      delivery: 'draft',
      intent: isEn
        ? 'Help me install, enable, or update a workspace plugin via pier plugin commands, then check whether a daemon restart is needed.'
        : '帮我通过 pier plugin 命令安装、启用或更新需要的插件，并检查是否需要重启 daemon 生效',
    },
    {
      id: 'check-plugin-health',
      label: pick('排查插件状态与待重启变更', 'Check plugin health & restarts'),
      icon: 'check',
      delivery: 'send-if-ready',
      intent: isEn
        ? 'Check all installed plugins for startup faults, pending restarts, or disabled extensions, and guide me on fixing them.'
        : '帮我排查当前已安装插件的运行健康度、启动故障与待重启变更，并给出处理建议',
    },
  ];
  return (
    <div className="plugin-manager">
      {handleAssist && isAdmin && (
        <PierAssistBar
          variant="compact"
          testId="plugins-assist-bar"
          capability="plugins"
          targetScope="hub-local"
          skillHint="ai-pier"
          locale={locale}
          title={pick(
            '用独立会话让 Agent 帮你挑插件并一键安装启用',
            'Tell an Agent what you need — configure and install plugins in a new session',
          )}
          statusSummary={pluginAssistSummary}
          presets={pluginAssistPresets}
          placeholder={pick(
            '例：帮我挑并安装适合当前项目的扩展插件',
            'e.g. Pick and install a plugin for my workflow',
          )}
          submitLabel={pick('让 Agent 帮我配', 'Ask Agent')}
          inputDelivery="send-if-ready"
          onAssist={handleAssist}
        />
      )}
      {sources && <PluginSourcesPanel sources={sources} {...controls} />}
      {busy && <div role="status">{pick('正在更新…', 'Updating…')}</div>}
      <RestartApplyBanner
        api={api}
        scope="plugin"
        canSelfRestart={canSelfRestart === true}
        restartRequired={restartRequired}
      />
      {issues && issues.length > 0 && (
        <div className="plugin-issue" role="alert">
          <Icon name="alert" size={15} />
          <div>
            {issues.map((item, idx) => (
              <div key={idx}>
                <span>{item.error}</span>
                {item.hint && <small>{item.hint}</small>}
              </div>
            ))}
          </div>
        </div>
      )}
      {change.isError && (
        <div className="problem" role="alert">
          {problem(change.error)}
        </div>
      )}
      <section>
        <h2>{isEn ? 'Installed' : '已安装'}</h2>
        {installed.length ? (
          <ul>{installed.map(row)}</ul>
        ) : (
          <p>{isEn ? 'No installed plugins.' : '暂无已安装插件。'}</p>
        )}
      </section>
      <section>
        <h2>{isEn ? 'Available' : '可安装'}</h2>
        {available.length ? (
          <ul>{available.map(row)}</ul>
        ) : (
          <p>{isEn ? 'No additional plugins.' : '暂无其他可安装插件。'}</p>
        )}
      </section>
    </div>
  );
}

export type ManagerTab = 'plugins' | 'runtimes';

export function PluginManager({
  api,
  initialTab = 'plugins',
  initialPluginId,
  onClearInitialPluginId,
  isAdmin = true,
  onAssist,
}: {
  api: PierClient;
  initialTab?: ManagerTab;
  initialPluginId?: string;
  onClearInitialPluginId?: () => void;
  isAdmin?: boolean;
  onAssist?: CoordinatorAssistHandler;
}) {
  const { isEn } = useLocale();
  const [tab, setTab] = useState<ManagerTab>(initialPluginId ? 'plugins' : initialTab);
  useEffect(() => {
    setTab(initialPluginId ? 'plugins' : initialTab);
  }, [initialTab, initialPluginId]);
  const runtimeInventory = useRuntimeInventory(api);
  // Gentle catalog warnings (e.g. optional CLI missing) must not raise the
  // tab dot; only real load failures and pending restarts deserve attention.
  const runtimeAlert =
    runtimeInventory.data?.kind === 'ok' &&
    (runtimeInventory.data.data.restartRequired ||
      (runtimeInventory.data.data.issues ?? []).some((item) => item.severity !== 'warning'));

  return (
    <div className="manager-tabs">
      <div
        className="manager-tablist"
        role="tablist"
        aria-label={isEn ? 'Management sections' : '管理分类'}
      >
        <button
          type="button"
          role="tab"
          id="manager-tab-plugins"
          aria-selected={tab === 'plugins'}
          className={'manager-tab' + (tab === 'plugins' ? ' is-selected' : '')}
          onClick={() => setTab('plugins')}
        >
          {isEn ? 'Plugins' : '插件'}
        </button>
        <button
          type="button"
          role="tab"
          id="manager-tab-runtimes"
          aria-selected={tab === 'runtimes'}
          className={'manager-tab' + (tab === 'runtimes' ? ' is-selected' : '')}
          onClick={() => setTab('runtimes')}
        >
          {isEn ? 'Runtimes' : '运行时'}
          {runtimeAlert && (
            <span
              className="manager-tab-dot"
              data-testid="runtime-tab-alert"
              aria-label={isEn ? 'Runtime changes pending' : '运行时有待处理变更'}
            />
          )}
        </button>
      </div>
      {tab === 'plugins' ? (
        <PluginManagerPanel
          api={api}
          isAdmin={isAdmin}
          initialPluginId={initialPluginId}
          onClearInitialPluginId={onClearInitialPluginId}
          onAssist={onAssist}
        />
      ) : (
        <RuntimeManager api={api} />
      )}
    </div>
  );
}
