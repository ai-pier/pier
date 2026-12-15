import { type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CardHost, type CardReply, type OpenTarget } from '@ai-pier/react';
import type { Detail, SessionList } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { navigate } from './environment.ts';
import { useSessionSend, type Outgoing } from './useSessionSend.ts';

export function SessionCards({
  detail,
  catalog,
  client,
  canReply,
  children,
}: {
  detail: Detail;
  catalog?: SessionList;
  client: PierClient;
  canReply: boolean;
  children: ReactNode;
}) {
  const { id } = detail.session;
  const cache = useQueryClient(),
    send = useSessionSend(detail, client);
  function sessionTarget(target: OpenTarget) {
    if (target.kind !== 'session' || target.mid !== catalog?.machineId) return;
    const matches = catalog.sessions.filter((s) => s.nativeId === target.sid);
    return matches.length === 1 ? matches[0].id : undefined;
  }
  function open(target: OpenTarget) {
    if (target.kind === 'web') {
      window.open(target.url, '_blank', 'noopener,noreferrer');
      return;
    }
    const selected = sessionTarget(target);
    if (!selected) throw new Error('当前工作区未连接到目标会话。');
    navigate(selected);
  }
  async function reply(action: CardReply) {
    if (cache.isMutating({ mutationKey: ['reply', id], exact: true }))
      throw new Error('上一条消息仍在发送。');
    const key = 'ai-pier.card.' + JSON.stringify([id, action.viewId, action.actionId]);
    // A manual repeat after an uncertain receipt must refer to the same journal operation.
    const raw = sessionStorage.getItem(key);
    const prior: Outgoing | undefined = raw ? JSON.parse(raw) : undefined;
    const outgoing =
      prior?.text === action.protocolText
        ? prior
        : { requestId: crypto.randomUUID(), text: action.protocolText };
    sessionStorage.setItem(key, JSON.stringify(outgoing));
    await send.mutateAsync(outgoing);
    sessionStorage.removeItem(key);
  }
  return (
    <CardHost
      onReply={canReply ? reply : undefined}
      onOpen={open}
      canOpen={(target) => target.kind === 'web' || !!sessionTarget(target)}
    >
      {children}
    </CardHost>
  );
}
