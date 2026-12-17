import { useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  PluginManagementEntry as Entry,
  PluginManagementInventory as Inventory,
} from '../../daemon/src/plugin-management.ts';
import { hasIconName, Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import type { Controls } from './PluginManager.tsx';
import { OriginBadge } from './PluginSourcesPanel.tsx';

type Action = 'install' | 'remove' | 'enable' | 'disable';

function SecurityDialog({
  title,
  cancel,
  children,
}: {
  title: string;
  cancel: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      className="modal-card plugin-install-dialog"
      aria-label={title}
      ref={ref}
      onCancel={cancel}
    >
      <header>
        <h2>{title}</h2>
      </header>
      {children}
    </dialog>
  );
}

type Props = Controls &
  Pick<Inventory, 'plugins' | 'sources'> & { plugin: Entry; configure?: () => void };

export function PluginRow({ plugin: p, plugins, sources, busy, submit, configure }: Props) {
  const { pick, locale } = useLocale();
  const [confirm, setConfirm] = useState<Action>();
  const name = p.display?.name ?? p.name;
  const description =
    p.display?.[locale] ?? ((locale === 'zh' && p.descriptionZh) || p.description);
  const icon = hasIconName(p.display?.icon) ? p.display.icon : 'layers';
  const catalog = p.catalogSource;
  const source = sources?.find((s) => s.id === catalog?.id);
  const cliReady = p.cliOnly && p.active && !p.issue;
  const conflicts = p.enabled
    ? []
    : plugins.filter((item) => item.enabled && p.conflictingInstalledIds?.includes(item.id));
  const names = conflicts.map((item) => item.display?.name ?? item.name).join(pick('、', ', '));
  const external = conflicts.some((item) => !item.managed);
  const cancel = () => setConfirm(undefined);
  const verbs = {
    install: pick('安装', 'Install'),
    remove: pick('卸载', 'Uninstall'),
    enable: pick('开启', 'Enable'),
    disable: pick('停用', 'Disable'),
  };
  function apply(action: Action) {
    const install = action === 'install' && catalog;
    const replace = (action === 'install' || action === 'enable') && conflicts.length > 0;
    submit({
      path: encodeURIComponent(p.id) + '/' + action,
      ...(install || replace
        ? {
            body: {
              ...(install && { sourceId: catalog.id }),
              ...(replace && { replaceConflicts: true }),
            },
          }
        : {}),
      revision: install ? p.revision : undefined,
    });
    cancel();
  }
  function confirmation(action: Action) {
    const switching = action !== 'remove' && conflicts.length > 0;
    const verb = verbs[action];
    const content = (
      <>
        {switching ? (
          <span>
            {external
              ? pick(
                  `冲突插件（${names}）由外部配置管理，请先从原配置中移除。`,
                  `A conflicting plugin (${names}) is managed externally. Remove it from its original configuration first.`,
                )
              : pick(
                  `${verb} ${name} 将停用 ${names}。原有数据完整保留，可随时切回。`,
                  `${verb} ${name} and disable ${names}? All settings and data are kept so you can switch back.`,
                )}
          </span>
        ) : action === 'remove' || !catalog ? (
          <span>
            {pick(`确定${verb} ${name}？`, `${verb} ${name}?`)}
            {action === 'remove' && pick(' 卸载后保留插件数据。', ' Plugin data will be kept.')}
            {!p.cliOnly && pick(' 重启服务后生效。', ' Restart the service to apply.')}
          </span>
        ) : null}
        <div className="plugin-actions">
          <button type="button" className="btn" onClick={cancel}>
            {pick('取消', 'Cancel')}
          </button>
          {!(external && switching) && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => apply(action)}
            >
              {switching
                ? pick('确认切换并' + verb, 'Confirm switch & ' + verb.toLowerCase())
                : pick('确认' + verb, 'Confirm ' + verb.toLowerCase())}
            </button>
          )}
        </div>
      </>
    );
    if (action === 'install' && catalog) {
      return (
        <SecurityDialog title={pick('确认安装 ', 'Install ') + name} cancel={cancel}>
          <dl>
            <dt>{pick('软件包', 'Package')}</dt>
            <dd>
              <code>{catalog.package}</code>
            </dd>
            <dt>{pick('来源', 'Source')}</dt>
            <dd>
              {catalog.name}
              <br />
              {source?.url}
            </dd>
            <dt>Registry</dt>
            <dd>{catalog.registry ?? pick('主机默认 npm 仓库', 'Host default npm registry')}</dd>
          </dl>
          <div className="plugin-restart">
            {pick(
              '安装时会加载代码。插件与宿主机上的 Pier 在同一进程中运行，可访问主机文件和凭据。请仅安装可信插件。',
              'Installation loads code. This plugin runs in the same process as Pier on the host and can access files and credentials. Only install plugins you trust.',
            )}
          </div>
          {content}
        </SecurityDialog>
      );
    }
    return (
      <div
        className={'plugin-confirm' + (switching ? ' is-conflict' : '')}
        data-testid={switching ? 'plugin-conflict-confirm' : undefined}
      >
        {content}
      </div>
    );
  }

  const mainAction = p.installed ? 'remove' : 'install';
  const toggle = p.enabled ? 'disable' : 'enable';
  return (
    <li className="plugin-item" data-testid={'plugin-' + p.id}>
      <div className="plugin-summary">
        <Icon name={icon} size={17} />
        <div>
          <div className="plugin-title-row">
            <strong>{name}</strong>
            {p.version && <small>{p.version}</small>}
            <OriginBadge kind={p.originKind} />
            {p.installed && !p.enabled && (
              <span className="plugin-badge plugin-disabled">{pick('已停用', 'Disabled')}</span>
            )}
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
            {names && (
              <span className="plugin-badge is-conflict">
                {pick('与 ' + names + ' 互斥', 'Conflicts with ' + names)}
              </span>
            )}
          </div>
          {description ? (
            <p>{description}</p>
          ) : (
            cliReady &&
            Boolean(p.commands?.length) && (
              <p>{p.commands?.map((cmd) => 'pier ' + cmd).join(' · ')}</p>
            )
          )}
          {catalog && (
            <p>
              {catalog.name} {catalog.author && ' · ' + catalog.author}{' '}
              {catalog.homepage && (
                <a target="_blank" rel="noopener noreferrer" href={catalog.homepage}>
                  {pick('查看仓库 ↗', 'Repository ↗')}
                </a>
              )}
            </p>
          )}
          {p.installed && !p.enabled && (
            <p>
              {pick(
                '已保留配置和数据，开启即可恢复。',
                'Settings and data are kept. Enable to resume.',
              )}
            </p>
          )}
          {p.issue ? (
            <div className="plugin-issue" role="alert">
              <Icon name="alert" size={14} />
              <div>
                <span>{p.issue.error}</span>
                {p.issue.hint && <small>{p.issue.hint}</small>}
              </div>
            </div>
          ) : p.active !== p.enabled ? (
            <small>
              {p.enabled
                ? pick('重启后启用', 'Starts after restart')
                : p.installed
                  ? pick('重启后停用', 'Disables after restart')
                  : pick('重启后卸载', 'Stops after restart')}
            </small>
          ) : (
            !p.managed && (
              <small>
                {p.revision
                  ? pick('刷新目录后可安装', 'Refresh catalog to install')
                  : pick('由外部配置管理', 'Managed externally')}
              </small>
            )
          )}
        </div>
      </div>
      {confirm ? (
        confirmation(confirm)
      ) : (
        <div className="plugin-actions">
          {p.installed && p.managed && (
            <button
              type="button"
              role="switch"
              className="settings-switch"
              aria-checked={p.enabled}
              aria-label={verbs[toggle] + ' ' + name}
              title={verbs[toggle]}
              disabled={busy}
              onClick={() => (!p.enabled && names ? setConfirm('enable') : apply(toggle))}
            >
              <span className="settings-switch-thumb" aria-hidden="true" />
            </button>
          )}
          {configure && (
            <button type="button" className="btn" onClick={configure} disabled={busy}>
              {pick('配置', 'Configure')}
            </button>
          )}
          {p.managed && (
            <button
              type="button"
              className={p.installed ? 'btn btn-ghost' : 'btn'}
              disabled={busy}
              onClick={() => setConfirm(mainAction)}
            >
              {verbs[mainAction]}
            </button>
          )}
        </div>
      )}
    </li>
  );
}
