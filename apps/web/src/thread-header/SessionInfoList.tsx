import type { Detail, Session } from '@ai-pier/core';
import { CollaborationBadge } from '../CollaborationBadge.tsx';
import { agentName, isStandaloneShowcase } from '../environment.ts';
import { useLocale } from '../i18n.tsx';
import { Icon } from '../Icon.tsx';

export interface SessionInfoProps {
  session: Session;
  detail?: Detail;
  providerLabels?: ReadonlyMap<string, string>;
  onManageProviders?(): void;
}

export function SessionInfoList({
  session,
  detail,
  providerLabels,
  onManageProviders,
}: SessionInfoProps) {
  const { isEn } = useLocale();
  const provider = detail?.provider ?? session.provider;
  const label =
    provider && provider !== 'native'
      ? (providerLabels?.get(provider) ?? provider)
      : isEn
        ? 'Native (default)'
        : '原生（默认）';
  return (
    <dl className="session-info">
      <dt>{isEn ? 'Provider' : '模型通道'}</dt>
      <dd>
        <button
          type="button"
          data-testid="thread-provider-badge"
          disabled={!onManageProviders}
          onClick={onManageProviders}
          title={isEn ? 'Manage providers' : '管理通道'}
        >
          {label}
          {onManageProviders && <Icon name="chevronRight" size={13} />}
        </button>
      </dd>
      <dt>{isEn ? 'Runtime' : '运行时'}</dt>
      <dd>{agentName(session.agent, session.agentLabel)}</dd>
      {detail && (
        <>
          <dt>{isEn ? 'Access' : '续聊状态'}</dt>
          <dd>
            {detail.access.mode === 'reply'
              ? isEn
                ? 'Reply enabled'
                : '可续聊'
              : detail.access.reason}
          </dd>
        </>
      )}
      {session.pierMcp && (
        <>
          <dt>{isEn ? 'Collaboration' : '协作权限'}</dt>
          <dd>
            <CollaborationBadge access={session.pierMcp} />
          </dd>
        </>
      )}
      <dt>{isEn ? 'Directory' : '工作目录'}</dt>
      <dd>{session.cwd || '—'}</dd>
      <dt>{isEn ? 'Session ID' : '会话 ID'}</dt>
      <dd>
        <code>{session.id}</code>
      </dd>
      <dt>{isEn ? 'Native ID' : '原生 ID'}</dt>
      <dd>
        <code>{session.nativeId}</code>
      </dd>
      {!isStandaloneShowcase() && (
        <>
          <dt>{isEn ? 'Detail view' : '详情视图'}</dt>
          <dd>
            <a href={'/vue/#' + new URLSearchParams({ session: session.id })}>
              {isEn ? 'Open Vue view' : '用 Vue 版查看'}
            </a>
          </dd>
        </>
      )}
    </dl>
  );
}
