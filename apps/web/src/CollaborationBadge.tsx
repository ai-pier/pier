import type { PierMcpAccess } from '@ai-pier/core';
import { useLocale } from './i18n.tsx';

export function CollaborationBadge({ access }: { access?: PierMcpAccess }) {
  const { isEn } = useLocale();
  if (!access) return null;
  const canSend = access === 'read-write';
  return (
    <span
      className={'collaboration-badge' + (canSend ? ' is-rw' : ' is-ro')}
      data-testid="session-collaboration"
      title={
        canSend
          ? isEn
            ? 'Can discover devices, search sessions, and message peers via MCP'
            : '可查看工作区设备、检索会话并发送消息'
          : isEn
            ? 'Can inspect workspace devices and sessions (read-only)'
            : '可查看工作区设备和会话'
      }
    >
      {canSend ? (isEn ? 'Collab' : '可协作') : isEn ? 'Read-Only' : '工作区只读'}
    </span>
  );
}
