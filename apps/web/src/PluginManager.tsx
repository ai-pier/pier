import { useState } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { hasIconName, Icon } from './Icon.tsx';
import { PluginSlot, usePlugins } from './plugin-host.ts';

interface PluginIssue {
  error: string;
  hint?: string;
  stage?: string;
}

interface PluginEntry {
  id: string;
  name: string;
  version?: string;
  description?: string;
  conflicts?: readonly string[];
  exclusiveCapabilities?: readonly string[];
  conflictingInstalledIds?: readonly string[];
  display?: { icon: string; name: string; zh: string; en: string };
  installed: boolean;
  active: boolean;
  managed: boolean;
  official: boolean;
  hasServer?: boolean;
  hasWeb?: boolean;
  hasNode?: boolean;
  cliOnly?: boolean;
  commands?: readonly string[];
  issue?: PluginIssue;
}

interface Inventory {
  plugins: PluginEntry[];
  restartRequired: boolean;
  issues?: PluginIssue[];
}

type InventoryResult = { kind: 'ok'; data: Inventory } | { kind: 'unavailable'; status: 403 | 404 };

const queryKey = ['plugin-management'];

// Plugins loaded via PIER_PLUGINS are active without an entry in plugins.json.
// Fault-isolated plugins remain visible in Installed so administrators can see remediation hints.
const isInstalled = (p: PluginEntry) => p.installed || (p.active && !p.managed) || Boolean(p.issue);

export function PluginManager({ api }: { api: PierClient }) {
  const { isEn, locale, pick } = useLocale();
  const host = usePlugins();
  const cache = useQueryClient();
  const [editing, setEditing] = useState('');
  const [confirming, setConfirming] = useState<PluginEntry>();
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
    mutationFn: ({
      plugin,
      replaceConflicts,
    }: {
      plugin: PluginEntry;
      replaceConflicts?: boolean;
    }) =>
      api.requestJson<Inventory>(
        '/api/plugin-management/' +
          encodeURIComponent(plugin.id) +
          (plugin.installed ? '/remove' : '/install'),
        !plugin.installed && replaceConflicts
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ replaceConflicts: true }),
            }
          : { method: 'POST' },
      ),
    onMutate: () => cache.cancelQueries({ queryKey }),
    onSuccess: (next) => cache.setQueryData<InventoryResult>(queryKey, { kind: 'ok', data: next }),
    onSettled: () => setConfirming(undefined),
  });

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

  const { plugins, restartRequired, issues } = inventory.data.data;
  const configurable = (p: PluginEntry) =>
    p.active && isInstalled(p) && !p.issue && host.hasSlot('settings.plugin', p.id);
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
    const iconName = hasIconName(p.display?.icon) ? p.display.icon : 'layers';
    const confirm = p.managed && p.id === confirming?.id && p.installed === confirming.installed;
    const action = p.installed ? pick('卸载', 'Uninstall') : pick('安装', 'Install');
    const cliReady = Boolean(p.cliOnly && isInstalled(p) && !p.issue);
    const conflictIds = !p.installed ? (p.conflictingInstalledIds ?? []) : [];
    const conflictEntries = conflictIds.map((id) => plugins.find((item) => item.id === id));
    const conflictNames = conflictIds.map((id, idx) => {
      const target = conflictEntries[idx];
      return target?.display?.name ?? target?.name ?? id;
    });
    const unmanagedConflictNames = conflictIds.flatMap((id, idx) => {
      const target = conflictEntries[idx];
      return target && !target.managed ? [conflictNames[idx]] : [];
    });
    const hasConflict = conflictNames.length > 0;
    const hasUnmanagedConflict = unmanagedConflictNames.length > 0;
    return (
      <li key={p.id} data-testid={'plugin-' + p.id} className="plugin-item">
        <div className="plugin-summary">
          <Icon name={iconName} size={17} />
          <div>
            <div className="plugin-title-row">
              <strong>{name}</strong>
              {p.version && <small>{p.version}</small>}
              {p.issue && (
                <span className="plugin-badge is-error">
                  {pick('启动隔离 · 存在故障', 'Isolated · Load failed')}
                </span>
              )}
              {cliReady && (
                <span className="plugin-badge is-active">
                  {pick('已启用 · CLI / Skill', 'Enabled · CLI / Skill')}
                </span>
              )}
              {hasConflict && (
                <span className="plugin-badge is-conflict">
                  {pick(
                    '与 ' + conflictNames.join('、') + ' 互斥',
                    'Replaces ' + conflictNames.join(', '),
                  )}
                </span>
              )}
            </div>
            {description ? (
              <p>{description}</p>
            ) : (
              cliReady &&
              p.commands &&
              p.commands.length > 0 && (
                <p>
                  {pick('CLI 命令：', 'CLI commands: ')}
                  {p.commands.map((cmd) => 'pier ' + cmd).join(' · ')}
                </p>
              )
            )}
            {p.issue ? (
              <div className="plugin-issue" role="alert">
                <Icon name="alert" size={14} />
                <div>
                  <span>{p.issue.error}</span>
                  {p.issue.hint && <small>{p.issue.hint}</small>}
                </div>
              </div>
            ) : cliReady ? (
              !p.managed && <small>{pick('由外部配置管理', 'Managed externally')}</small>
            ) : !p.managed ? (
              <small>
                {isInstalled(p)
                  ? p.installed && !p.active
                    ? pick(
                        '重启后启用 · 由外部配置管理',
                        'Starts after restart · Managed externally',
                      )
                    : pick('由外部配置管理', 'Managed externally')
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
          <div
            className={'plugin-confirm' + (hasConflict ? ' is-conflict' : '')}
            data-testid={hasConflict ? 'plugin-conflict-confirm' : undefined}
          >
            {busy ? (
              <span role="status">{isEn ? 'Updating plugin…' : '正在更新插件…'}</span>
            ) : (
              <>
                <span>
                  {hasUnmanagedConflict
                    ? isEn
                      ? `Cannot switch automatically: ${unmanagedConflictNames.join(', ')} is managed externally. Remove it from its external configuration first, then install ${name}.`
                      : `无法自动切换：冲突插件（${unmanagedConflictNames.join('、')}）由外部配置管理，请先通过原配置移除后再安装 ${name}。`
                    : hasConflict
                      ? isEn
                        ? `Installing ${name} will disable conflicting plugin (${conflictNames.join(', ')}). Existing data stays intact so you can switch back anytime without loss. Takes effect after restart.`
                        : `安装 ${name} 将停用互斥的旧插件（${conflictNames.join('、')}）。原有数据完整保留、不受影响，随时可无损切回。重启服务后生效。`
                      : isEn
                        ? action + ' ' + name + ' for this workspace? Requires a restart.'
                        : '确定为当前工作区' + action + ' ' + name + '？重启服务后生效。'}
                </span>
                <div className="plugin-actions">
                  <button className="btn" type="button" onClick={() => setConfirming(undefined)}>
                    {isEn ? 'Cancel' : '取消'}
                  </button>
                  {!hasUnmanagedConflict && (
                    <button
                      className="btn btn-primary"
                      type="button"
                      onClick={() => change.mutate({ plugin: p, replaceConflicts: hasConflict })}
                    >
                      {hasConflict
                        ? isEn
                          ? 'Confirm switch & install'
                          : '确认切换并安装'
                        : isEn
                          ? 'Confirm ' + action.toLowerCase()
                          : '确认' + action}
                    </button>
                  )}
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
