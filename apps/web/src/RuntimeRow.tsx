import { useState } from 'react';
import type { RuntimeManagementEntry as Entry } from '../../daemon/src/runtime-catalog.ts';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';

export interface RuntimeRowProps {
  entry: Entry;
  busy: boolean;
  restartPending: boolean;
  onInstall: (entry: Entry) => void;
  onReinstall: (entry: Entry) => void;
  onRemove: (entry: Entry) => void;
}

export function RuntimeRow({
  entry: r,
  busy,
  restartPending,
  onInstall,
  onReinstall,
  onRemove,
}: RuntimeRowProps) {
  const { locale } = useLocale();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const name = locale === 'zh' ? (r.labelZh ?? r.label) : r.label;
  const description = locale === 'zh' ? (r.descriptionZh ?? r.description) : r.description;
  const installedLike = r.installed || r.active || Boolean(r.issue);
  const cliMissing = r.issue?.code === 'cli_not_installed';
  // Only an extension/load failure is a hard red error. A live catalog warning
  // (missing optional CLI) or partial source degradation stays gentle/amber.
  const issueGentle =
    Boolean(r.issue) && (r.issue?.severity === 'warning' || r.issue?.origin === 'catalog');
  const issueBadge = cliMissing
    ? locale === 'zh'
      ? '未检测到本机 CLI'
      : 'CLI not installed'
    : issueGentle && r.issue?.severity !== 'warning'
      ? locale === 'zh'
        ? '来源暂时异常'
        : 'Source degraded'
      : issueGentle
        ? locale === 'zh'
          ? '来源提示'
          : 'Source notice'
        : locale === 'zh'
          ? '加载异常'
          : 'Load failed';

  if (confirmRemove) {
    return (
      <li className="plugin-item" data-testid={'runtime-' + r.id}>
        <div className="plugin-confirm">
          <span>
            {locale === 'zh'
              ? `确定移除运行时 ${name}？移除后需重启服务生效。`
              : `Remove runtime ${name}? Restart the service to apply.`}
          </span>
          <div className="plugin-actions">
            <button type="button" className="btn" onClick={() => setConfirmRemove(false)}>
              {locale === 'zh' ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                setConfirmRemove(false);
                onRemove(r);
              }}
            >
              {locale === 'zh' ? '确认移除' : 'Remove'}
            </button>
          </div>
        </div>
      </li>
    );
  }

  return (
    <li className="plugin-item" data-testid={'runtime-' + r.id}>
      <div className="plugin-summary">
        <Icon name="terminal" size={17} />
        <div>
          <div className="plugin-title-row">
            <strong>{name}</strong>
            {r.version && <small>{r.version}</small>}
            {r.active && !cliMissing && (
              <span className="plugin-badge is-active">
                {locale === 'zh' ? '运行中' : 'Running'}
              </span>
            )}
            {restartPending && (
              <span className="plugin-badge is-conflict">
                {locale === 'zh' ? '待重启生效' : 'Restart pending'}
              </span>
            )}
            {r.issue && (
              <span
                className={'plugin-badge ' + (issueGentle ? 'is-warning' : 'is-error')}
                data-testid="runtime-issue-badge"
              >
                {issueBadge}
              </span>
            )}
            {r.sourceKind === 'local' && installedLike && !r.issue && (
              <span className="plugin-badge plugin-disabled">
                {locale === 'zh' ? '本地路径' : 'Local path'}
              </span>
            )}
          </div>
          {description ? <p>{description}</p> : null}
          <p className="runtime-meta">
            {r.packageSpec && <code>{r.packageSpec}</code>}
            {r.registry && <span className="runtime-registry"> · {r.registry}</span>}
            {r.module && (
              <>
                {' · '}
                <code className="runtime-module" title={r.module}>
                  {r.module}
                </code>
              </>
            )}
          </p>
          {r.issue && (
            <div
              className={'plugin-issue' + (issueGentle ? ' is-warning' : '')}
              role={issueGentle ? 'status' : 'alert'}
              data-testid="runtime-issue-detail"
            >
              <Icon name="alert" size={14} />
              <div>
                <span>{r.issue.error}</span>
                {r.issue.hint && <small>{r.issue.hint}</small>}
              </div>
            </div>
          )}
          {!r.canReinstall && r.reinstallReason === 'local-path' && (
            <small>
              {locale === 'zh'
                ? '本地路径注册的运行时无法按包重新安装，请更新本地文件后重试。'
                : 'Runtimes registered from a local path cannot be reinstalled as a package.'}
            </small>
          )}
        </div>
      </div>
      <div className="plugin-actions">
        {!installedLike ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => onInstall(r)}
          >
            {locale === 'zh' ? '安装' : 'Install'}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="btn"
              disabled={busy || !r.canReinstall}
              title={
                r.canReinstall
                  ? undefined
                  : locale === 'zh'
                    ? '仅支持 npm 包安装的运行时重新安装'
                    : 'Only npm-installed runtimes can be reinstalled'
              }
              onClick={() => onReinstall(r)}
            >
              {locale === 'zh' ? '重新安装' : 'Reinstall'}
            </button>
            {r.managed && (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => setConfirmRemove(true)}
              >
                {locale === 'zh' ? '移除' : 'Remove'}
              </button>
            )}
          </>
        )}
      </div>
    </li>
  );
}
