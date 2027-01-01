import { PierError, type SessionGroup, type SessionGroupDetachInput } from '@ai-pier/core';
import type { FastifyRequest } from 'fastify';
import type { ServerContext } from '../server.ts';

// Select from this group's live members only. Bind the decision to the same revision at commit.
export async function detachGroupMember(
  ctx: ServerContext,
  req: FastifyRequest,
  group: SessionGroup,
  sessionId: string,
  options: SessionGroupDetachInput,
) {
  const principal = ctx.principals.get(req);
  const scope = ctx.archiveScopeForPrincipal(principal);
  if (options.expectedRevision !== undefined && options.expectedRevision !== group.revision) {
    throw new PierError(
      'session_group_conflict',
      '逻辑会话组状态已变更，请刷新后重试。',
      409,
      undefined,
      {
        groupId: group.groupId,
        activeSessionId: group.activeSessionId,
        revision: group.revision,
      },
    );
  }
  const expectedRevision = group.revision;
  const detach = (promoteSessionId?: string) =>
    ctx.sessionGroups.detachMember(group.groupId, sessionId, {
      ...options,
      expectedRevision,
      promoteSessionId,
      authRequest: req,
    });
  if (group.activeSessionId !== sessionId || (options.strictPromote && !options.promoteSessionId))
    return detach();
  const requested = options.promoteSessionId;
  if (requested && (requested === sessionId || !group.memberSessionIds.includes(requested))) {
    throw new PierError('invalid_request', '指定的接替活跃成员不在剩余组成员中。', 400);
  }
  for (const id of requested ? [requested] : group.memberSessionIds) {
    if (id === sessionId) continue;
    if (
      principal?.role === 'user' &&
      !(await ctx.checkPrincipalSession(principal, 'reply', id, req))
    )
      continue;
    if (await ctx.journal.isSessionArchived(id, scope)) continue;
    try {
      const { session, access } = await ctx.service.read(id, {
        recentTurns: 1,
        toolBodies: 'on-demand',
      });
      if (session.device && !session.device.online) continue;
      if (
        access.mode !== 'reply' ||
        session.activity.state === 'failed' ||
        session.activity.state === 'unknown'
      )
        continue;
    } catch (error) {
      if (
        error instanceof PierError &&
        ['session_not_found', 'device_offline', 'device_not_found'].includes(error.code)
      )
        continue;
      throw error;
    }
    return detach(id);
  }
  throw new PierError(
    'session_group_promote_required',
    '没有可接替的健康会话，请先恢复或添加可用成员。',
    409,
  );
}
