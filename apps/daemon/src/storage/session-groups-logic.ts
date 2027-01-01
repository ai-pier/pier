import {
  PierError,
  type SessionGroup,
  type SessionGroupHandoffRecord,
  type SessionGroupMember,
} from '@ai-pier/core';
import {
  assertValidGroupSessionId,
  normalizeGroupReason,
  normalizeGroupRequestId,
  normalizeGroupTitle,
  normalizeSessionGroupId,
  selectFallbackPromotionMember,
  type SessionGroupDetachStorageOptions,
  type SessionGroupSwitchStorageOptions,
} from './session-groups-types.ts';

export interface StoredGroupRow {
  group_id: string;
  title: string | null;
  active_session_id: string;
  revision: number | string;
  created_at: string;
  updated_at: string;
}

export interface StoredMemberRow {
  session_id: string;
  group_id: string;
  joined_at: string;
  order_index: number | string;
}

export interface StoredHandoffRow {
  id: string;
  group_id: string;
  from_session_id: string;
  to_session_id: string;
  reason: string | null;
  request_id: string | null;
  created_at: string;
}

export function hydrateSessionGroup(
  row: StoredGroupRow,
  memberRows: readonly StoredMemberRow[],
  handoffRowsDesc: readonly StoredHandoffRow[],
): SessionGroup {
  const members: SessionGroupMember[] = memberRows.map((m) => ({
    sessionId: m.session_id,
    joinedAt: m.joined_at,
    orderIndex: Number(m.order_index),
  }));
  const handoffHistory: SessionGroupHandoffRecord[] = [...handoffRowsDesc].reverse().map((h) => ({
    id: h.id,
    groupId: h.group_id,
    fromSessionId: h.from_session_id,
    toSessionId: h.to_session_id,
    ...(h.reason ? { reason: h.reason } : {}),
    createdAt: h.created_at,
  }));
  return {
    groupId: row.group_id,
    ...(row.title ? { title: row.title } : {}),
    activeSessionId: row.active_session_id,
    memberSessionIds: members.map((m) => m.sessionId),
    members,
    handoffHistory,
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface NormalizedCreateOrJoin {
  readonly initialActiveId: string;
  readonly activateSessionId?: string;
  readonly title?: string;
  readonly reason?: string;
  readonly orderedMemberIds: readonly string[];
  readonly requestedGroupId?: string;
}

export function normalizeCreateOrJoinInput(input: {
  groupId?: string;
  title?: string;
  activeSessionId: string;
  memberSessionIds: readonly string[];
  activateSessionId?: string;
  reason?: string;
}): NormalizedCreateOrJoin {
  const initialActiveId = assertValidGroupSessionId(input.activeSessionId);
  const activateSessionId = input.activateSessionId
    ? assertValidGroupSessionId(input.activateSessionId)
    : undefined;
  const title = normalizeGroupTitle(input.title);
  const reason = normalizeGroupReason(input.reason);
  const memberSet = new Set<string>([initialActiveId]);
  for (const rawMember of input.memberSessionIds) {
    memberSet.add(assertValidGroupSessionId(rawMember));
  }
  if (activateSessionId) memberSet.add(activateSessionId);
  return {
    initialActiveId,
    activateSessionId,
    title,
    reason,
    orderedMemberIds: [...memberSet],
    requestedGroupId: input.groupId ? normalizeSessionGroupId(input.groupId) : undefined,
  };
}

export function resolveCreateOrJoinTargetGroup(
  existingGroupIds: ReadonlySet<string>,
  requestedGroupId?: string,
): string | undefined {
  if (existingGroupIds.size > 1) {
    throw new PierError(
      'session_group_member_conflict',
      '所选会话已分属不同的逻辑会话组，请先拆出后再合并。',
      409,
    );
  }
  if (existingGroupIds.size === 1) {
    const [onlyGroupId] = [...existingGroupIds];
    if (requestedGroupId && requestedGroupId !== onlyGroupId) {
      throw new PierError(
        'session_group_member_conflict',
        '目标会话已归属其他逻辑会话组，单会话最多归属 1 个组。',
        409,
      );
    }
    return onlyGroupId;
  }
  return requestedGroupId;
}

export function assertSwitchActivePreconditions(
  current: SessionGroup | undefined,
  cleanGroupId: string,
  toSessionId: string,
  options?: SessionGroupSwitchStorageOptions,
): SessionGroup {
  if (!current) {
    throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
  }
  if (!current.memberSessionIds.includes(toSessionId)) {
    throw new PierError(
      'session_group_member_not_found',
      '目标会话不属于该逻辑会话组。',
      404,
      undefined,
      { groupId: cleanGroupId, sessionId: toSessionId },
    );
  }
  if (
    options?.expectedActiveSessionId !== undefined &&
    current.activeSessionId !== options.expectedActiveSessionId
  ) {
    throw new PierError(
      'session_group_conflict',
      '逻辑会话组当前活跃成员已变更，请刷新后重试。',
      409,
      undefined,
      {
        groupId: cleanGroupId,
        activeSessionId: current.activeSessionId,
        revision: current.revision,
      },
    );
  }
  assertGroupRevision(current, cleanGroupId, options?.expectedRevision);
  return current;
}

function assertGroupRevision(
  current: SessionGroup,
  cleanGroupId: string,
  expectedRevision?: number,
) {
  if (expectedRevision !== undefined && current.revision !== expectedRevision) {
    throw new PierError(
      'session_group_conflict',
      '逻辑会话组版本已更新，请刷新后重试。',
      409,
      undefined,
      {
        groupId: cleanGroupId,
        activeSessionId: current.activeSessionId,
        revision: current.revision,
      },
    );
  }
}

export function planDetachTransition(
  current: SessionGroup | undefined,
  cleanGroupId: string,
  sessionId: string,
  options?: SessionGroupDetachStorageOptions,
): {
  current: SessionGroup;
  remaining: readonly SessionGroupMember[];
  isDetachingActive: boolean;
  promotedSessionId?: string;
} {
  if (!current) {
    throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
  }
  if (!current.memberSessionIds.includes(sessionId)) {
    throw new PierError(
      'session_group_member_not_found',
      '目标会话不属于该逻辑会话组。',
      404,
      undefined,
      { groupId: cleanGroupId, sessionId },
    );
  }
  assertGroupRevision(current, cleanGroupId, options?.expectedRevision);
  const remaining = current.members.filter((m) => m.sessionId !== sessionId);
  const isDetachingActive = current.activeSessionId === sessionId;
  let promotedSessionId: string | undefined;

  if (isDetachingActive && remaining.length > 0) {
    const requestedPromote = options?.promoteSessionId
      ? assertValidGroupSessionId(options.promoteSessionId)
      : undefined;
    if (requestedPromote) {
      if (!remaining.some((m) => m.sessionId === requestedPromote)) {
        throw new PierError(
          'invalid_request',
          '指定的接替活跃成员不在剩余组成员中。',
          400,
          undefined,
          { groupId: cleanGroupId, promoteSessionId: requestedPromote },
        );
      }
      promotedSessionId = requestedPromote;
    } else if (options?.strictPromote) {
      throw new PierError(
        'session_group_promote_required',
        '拆出当前活跃成员前必须显式指定 promoteSessionId。',
        409,
        undefined,
        {
          groupId: cleanGroupId,
          activeSessionId: sessionId,
          candidateSessionIds: remaining.map((m) => m.sessionId),
        },
      );
    } else {
      promotedSessionId = selectFallbackPromotionMember(remaining);
    }
  }

  return { current, remaining, isDetachingActive, promotedSessionId };
}

export { normalizeGroupReason, normalizeGroupRequestId };
