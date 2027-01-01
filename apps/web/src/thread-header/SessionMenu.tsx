import { useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { PierClient } from '@ai-pier/sdk';
import { AgentLogo } from '../AgentLogo.tsx';
import { centerDeviceLabel } from '../DeviceBadge.tsx';
import { DiagnosticCopyButton } from '../DiagnosticCopyButton.tsx';
import { agentName } from '../environment.ts';
import { Icon } from '../Icon.tsx';
import { useLocale } from '../i18n.tsx';
import { HeaderPlugins } from './HeaderPlugins.tsx';
import { SessionInfoList, type SessionInfoProps } from './SessionInfoList.tsx';

interface SessionMenuProps extends SessionInfoProps {
  client?: PierClient;
  title: string;
  turnCount: number;
  context?: 'menu' | 'sheet';
  disconnected: boolean;
  status: ReactNode;
  onOutline(): void;
  onShare?(): void;
  onRename?(): void;
  onAddGroupMember?(): void;
  onDismiss?(): void;
  onNewChat?(): void;
  onCommands?(): void;
  onClose(): void;
}

export function SessionMenu({
  client,
  title,
  turnCount,
  context,
  disconnected,
  status,
  onOutline,
  onShare,
  onRename,
  onAddGroupMember,
  onDismiss,
  onNewChat,
  onCommands,
  onClose,
  onManageProviders,
  ...info
}: SessionMenuProps) {
  const { session } = info;
  const { isEn, locale } = useLocale();
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  async function copyId() {
    try {
      await navigator.clipboard.writeText(session.id);
      setCopied(true);
      setCopyError(false);
    } catch {
      setCopied(false);
      setCopyError(true);
    }
  }
  function run(action: () => void) {
    // Release the sheet history entry before the workspace navigates or opens another dialog.
    flushSync(onClose);
    action();
  }

  return (
    <div className="session-menu" data-testid="session-menu">
      <div className="session-menu-heading">
        <AgentLogo agent={session.agent} label={session.agentLabel} size="md" />
        <strong className="session-menu-title" title={title}>
          {title}
        </strong>
      </div>
      <div className="session-summary">
        {disconnected ? (isEn ? 'Disconnected' : '连接已断开') : status}
        {' · '}
        {agentName(session.agent, session.agentLabel)}
        {' · '}
        {session.device?.name ?? centerDeviceLabel(locale)}
      </div>
      <div className="session-shortcuts">
        <button type="button" disabled={!turnCount} onClick={onOutline}>
          <Icon name="list" size={18} />
          {isEn ? 'Outline' : '对话目录'} {turnCount}
        </button>
        {onShare && (
          <button
            type="button"
            aria-label={isEn ? 'Share session' : '分享会话'}
            onClick={() => run(onShare)}
          >
            <Icon name="share" size={18} />
            {isEn ? 'Share' : '分享'}
          </button>
        )}
        <button type="button" onClick={copyId} aria-live="polite">
          <Icon name="copy" size={18} />
          {copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy ID' : '复制 ID'}
        </button>
      </div>
      {copyError && (
        <p role="alert">
          {isEn
            ? 'Copy failed. Select the session ID below.'
            : '复制失败，请选中下方会话 ID 手动复制。'}
        </p>
      )}
      {onRename && (
        <button
          type="button"
          className="session-command"
          data-testid="session-menu-rename"
          onClick={() => run(onRename)}
        >
          <Icon name="pencil" />
          {isEn ? 'Rename session' : '重命名会话'}
        </button>
      )}
      {onAddGroupMember && (
        <button
          type="button"
          className="session-command"
          data-testid="session-menu-add-group-member"
          onClick={() => run(onAddGroupMember)}
        >
          <Icon name="plus" />
          {isEn ? 'Add another Harness / model session' : '添加其他 Harness / 模型会话'}
        </button>
      )}
      {context && (
        <section className="session-context">
          <h3>{isEn ? 'Session context' : '会话上下文'}</h3>
          <HeaderPlugins session={session} density={context} onSelect={onClose} />
        </section>
      )}
      <section>
        <h3>{isEn ? 'Session details' : '会话信息'}</h3>
        <SessionInfoList
          {...info}
          onManageProviders={onManageProviders && (() => run(onManageProviders))}
        />
      </section>
      {client && (
        <section>
          <h3>{isEn ? 'Diagnostics' : '诊断排查'}</h3>
          <DiagnosticCopyButton
            client={client}
            sessionId={session.id}
            variant="inline"
            showDownload
            testId="session-menu-diagnostic-copy"
          />
        </section>
      )}
      {onDismiss && (
        <button
          type="button"
          className="session-command"
          data-testid="thread-dismiss-attention"
          onClick={() => run(onDismiss)}
        >
          <Icon name="check" />
          {isEn ? 'Clear failure status' : '清理失败状态'}
        </button>
      )}
      {onNewChat && (
        <button type="button" className="session-command" onClick={() => run(onNewChat)}>
          <Icon name="plus" />
          {isEn ? 'New chat from this session' : '基于此会话新建'}
        </button>
      )}
      {onCommands && (
        <button type="button" className="session-command" onClick={() => run(onCommands)}>
          <Icon name="search" />
          {isEn ? 'Search and commands' : '搜索与命令'}
        </button>
      )}
    </div>
  );
}
