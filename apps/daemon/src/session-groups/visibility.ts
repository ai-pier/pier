import type { SessionGroup, SessionGroupHandoffRecord } from '@ai-pier/core';

/**
 * Single source of truth for per-principal SessionGroup visibility projection.
 *
 * Enforces strict least-disclosure:
 * - If the caller cannot read `activeSessionId`, the entire group is hidden (`undefined`).
 * - Only members readable by the caller are retained in `memberSessionIds` and `members`.
 * - Only `handoffHistory` entries where BOTH `fromSessionId` and `toSessionId` are readable
 *   by the caller are retained so unauthorized session IDs are never leaked.
 */
export async function projectVisibleSessionGroup(
  group: SessionGroup,
  canReadSession: (sessionId: string) => boolean | Promise<boolean>,
): Promise<SessionGroup | undefined> {
  const authCache = new Map<string, boolean>();
  const isReadable = async (sessionId: string): Promise<boolean> => {
    const cached = authCache.get(sessionId);
    if (cached !== undefined) return cached;
    const allowed = Boolean(await canReadSession(sessionId));
    authCache.set(sessionId, allowed);
    return allowed;
  };

  if (!(await isReadable(group.activeSessionId))) {
    return undefined;
  }

  const visibleMembers = [];
  for (const member of group.members) {
    if (await isReadable(member.sessionId)) {
      visibleMembers.push(member);
    }
  }
  if (visibleMembers.length === 0) {
    return undefined;
  }

  const visibleHistory: SessionGroupHandoffRecord[] = [];
  for (const record of group.handoffHistory) {
    if ((await isReadable(record.fromSessionId)) && (await isReadable(record.toSessionId))) {
      visibleHistory.push(record);
    }
  }

  return {
    ...group,
    memberSessionIds: visibleMembers.map((m) => m.sessionId),
    members: visibleMembers,
    handoffHistory: visibleHistory,
  };
}
