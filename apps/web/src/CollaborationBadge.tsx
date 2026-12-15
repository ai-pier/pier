import type { PierMcpAccess } from '@ai-pier/core';

export function CollaborationBadge({ access }: { access?: PierMcpAccess }) {
  if (!access) return null;
  const canSend = access === 'read-write';
  return (
    <span
      className={'collaboration-badge' + (canSend ? ' is-rw' : ' is-ro')}
      data-testid="session-collaboration"
      title={canSend ? '可查看工作区设备、检索会话并发送消息' : '可查看工作区设备和会话'}
    >
      {canSend ? '可协作' : '工作区只读'}
    </span>
  );
}
