import { useState } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { Icon, type IconName } from './Icon.tsx';
import { PluginSlot, usePlugins } from './plugin-host.ts';

interface PluginEntry {
  id: string;
  name: string;
  version?: string;
  description?: string;
  display?: { icon: IconName; name: string; zh: string; en: string };
  installed: boolean;
  active: boolean;
  managed: boolean;
  official: boolean;
}

interface Inventory {
  plugins: PluginEntry[];
  restartRequired: boolean;
}

const queryKey = ['plugin-management'];

// Plugins loaded via PIER_PLUGINS are active without an entry in plugins.json.
const isInstalled = (p: PluginEntry) => p.installed || (p.active && !p.managed);

export function PluginManager({ api }: { api: PierClient }) {
  const { isEn, locale, pick } = useLocale();
  const host = usePlugins();
  const cache = useQueryClient();
  const [editing, setEditing] = useState('');
  const [confirming, setConfirming] = useState<PluginEntry>();
  const busy = useIsMutating({ mutationKey: queryKey }) > 0;
  const inventory = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.requestJson<Inventory>('/api/plugin-management', { signal }),
    retry: false,
  });
  const change = useMutation({
    mutationKey: queryKey,
    mutationFn: (plugin: PluginEntry) =>
      api.requestJson<Inventory>(
        '/api/plugin-management/' +
          encodeURIComponent(plugin.id) +
          (plugin.installed ? '/remove' : '/install'),
        { method: 'POST' },
      ),
    onMutate: () => cache.cancelQueries({ queryKey }),
    onSuccess: (next) => cache.setQueryData(queryKey, next),
    onSettled: () => setConfirming(undefined),
  });

  if (inventory.isPending)
    return <div role="status">{isEn ? 'Loading plugins…' : '正在加载插件…'}</div>;
  if (inventory.isError) {
    const error = inventory.error;
    if (error instanceof PierClientError && error.status === 403)
      return (
        <div role="status">
          {isEn
            ? 'Only workspace administrators can manage plugins.'
            : '仅工作区管理员可管理插件。'}
        </div>
      );
    if (error instanceof PierClientError && error.status === 404)
      return (
        <div role="status">
          {isEn
            ? 'Plugin management is unavailable in this workspace.'
            : '当前工作区不支持插件管理。'}
        </div>
      );
    return (
      <div className="problem" role="alert">
        {problem(error)}
        <div>
          <button type="button" className="btn" onClick={() => void inventory.refetch()}>
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      </div>
    );
  }

  const { plugins, restartRequired } = inventory.data;
  const configurable = (p: PluginEntry) =>
    p.active && isInstalled(p) && host.hasSlot('settings.plugin', p.id);
  const selected = plugins.find((p) => p.id === editing && configurable(p));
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
        <PluginSlot name="settings.plugin" pluginId={selected.id} context={{ isEn }} />
      </>
    );
  }

  function row(p: PluginEntry) {
    const name = p.display?.name ?? p.name;
    const description = p.display?.[locale] ?? p.description;
    const confirm = p.managed && p.id === confirming?.id && p.installed === confirming.installed;
    const action = p.installed ? pick('卸载', 'Uninstall') : pick('安装', 'Install');
    return (
      <li key={p.id} data-testid={'plugin-' + p.id} className="plugin-item">
        <div className="plugin-summary">
          <Icon name={p.display?.icon ?? 'layers'} size={17} />
          <div>
            <strong>{name}</strong>
            {p.version && <small>{p.version}</small>}
            {description && <p>{description}</p>}
            {!p.managed ? (
              <small>
                {isInstalled(p)
                  ? pick('由外部配置管理', 'Managed externally')
                  : pick('当前安装包未提供此插件', 'Unavailable in this distribution')}
              </small>
            ) : (
              p.installed !== p.active && (
                <small>
                  {p.installed
                    ? pick('重启后启用', 'Starts after restart')
                    : pick('重启后卸载', 'Stops after restart')}
                </small>
              )
            )}
          </div>
        </div>
        {confirm ? (
          <div className="plugin-confirm">
            {busy ? (
              <span role="status">{isEn ? 'Updating plugin…' : '正在更新插件…'}</span>
            ) : (
              <>
                <span>
                  {isEn
                    ? action + ' ' + name + ' for this workspace? Requires a restart.'
                    : '确定为当前工作区' + action + ' ' + name + '？重启服务后生效。'}
                </span>
                <div className="plugin-actions">
                  <button className="btn" type="button" onClick={() => setConfirming(undefined)}>
                    {isEn ? 'Cancel' : '取消'}
                  </button>
                  <button
                    className="btn btn-primary"
                    type="button"
                    onClick={() => change.mutate(p)}
                  >
                    {isEn ? 'Confirm ' + action.toLowerCase() : '确认' + action}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="plugin-actions">
            {configurable(p) && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  setConfirming(undefined);
                  setEditing(p.id);
                }}
              >
                {isEn ? 'Configure' : '配置'}
              </button>
            )}
            {p.managed && (
              <button
                type="button"
                className={p.installed ? 'btn btn-ghost' : 'btn'}
                disabled={busy}
                onClick={() => {
                  change.reset();
                  setConfirming(p);
                }}
              >
                {action}
              </button>
            )}
          </div>
        )}
      </li>
    );
  }

  const installed = plugins.filter(isInstalled);
  const available = plugins.filter((p) => !isInstalled(p));
  return (
    <div className="plugin-manager">
      {restartRequired && (
        <div className="plugin-restart" role="status">
          {isEn ? 'Run ' : '在服务所在设备上执行 '}
          <code>pier connect --restart</code>
          {isEn
            ? ' on the host, then reload this page to apply the changes.'
            : '，再刷新页面使插件变更生效。'}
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
