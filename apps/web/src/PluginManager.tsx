import { useEffect, useState } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { PluginSlot, usePlugins } from './plugin-host.ts';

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

function PluginManagerPanel({ api }: { api: PierClient }) {
  const { isEn, pick } = useLocale();
  const host = usePlugins();
  const cache = useQueryClient();
  const [editing, setEditing] = useState('');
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
    if (selectedVisible) {
      return (
        <>
          <div className="plugin-config-heading">
            <button
              type="button"
              className="icon-button"
              aria-label={isEn ? 'Back to plugins' : '返回插件列表'}
              onClick={() => setEditing('')}
            >
              <Icon name="chevronLeft" size={16} />
            </button>
            <h2>
              {selectedVisible.name} {isEn ? 'settings' : '配置'}
            </h2>
          </div>
          <PluginSlot name="settings.plugin" pluginId={selectedVisible.id} context={{ isEn }} />
        </>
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
  if (selected) {
    return (
      <>
        <div className="plugin-config-heading">
          <button
            type="button"
            className="icon-button"
            aria-label={isEn ? 'Back to plugins' : '返回插件列表'}
            onClick={() => setEditing('')}
          >
            <Icon name="chevronLeft" size={16} />
          </button>
          <h2>
            {selected.display?.name ?? selected.name} {isEn ? 'settings' : '配置'}
          </h2>
        </div>
        {configurable(selected) ? (
          <PluginSlot name="settings.plugin" pluginId={selected.id} context={{ isEn }} />
        ) : (
          <div className="plugin-manager">
            <p>
              {pick(
                '此插件当前没有可用的设置面板。可在主机的 plugins.json 中编辑此条目的 options。',
                'No settings panel is active. Edit this plugin’s options in plugins.json on the host.',
              )}
            </p>
            <code>{selected.id}</code>
          </div>
        )}
      </>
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
  return (
    <div className="plugin-manager">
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
}: {
  api: PierClient;
  initialTab?: ManagerTab;
}) {
  const { isEn } = useLocale();
  const [tab, setTab] = useState<ManagerTab>(initialTab);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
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
      {tab === 'plugins' ? <PluginManagerPanel api={api} /> : <RuntimeManager api={api} />}
    </div>
  );
}
