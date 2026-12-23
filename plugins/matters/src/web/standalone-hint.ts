import type { Session } from '@ai-pier/core';
import { readStorageString, writeStorageString } from './sidebar-storage.ts';

export const STANDALONE_HINT_DISMISSED_KEY = 'ai-pier.matters.standalone-hint-dismissed';
export const STANDALONE_HINT_MIN_SESSIONS = 5;

export function isActiveStandaloneSession(
  session: Pick<Session, 'id' | 'activity' | 'archived'>,
  boundSessions?: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): boolean {
  if (boundSessions?.has(session.id)) return false;
  if (!session.archived) return true;
  const state = session.activity.state;
  return state === 'running' || state === 'waiting-approval' || state === 'waiting-input';
}

export function countActiveStandaloneSessions(
  sessions: readonly Pick<Session, 'id' | 'activity' | 'archived'>[],
  boundSessions?: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): number {
  let count = 0;
  for (const session of sessions) {
    if (isActiveStandaloneSession(session, boundSessions)) count += 1;
  }
  return count;
}

export function shouldShowStandaloneMatterHint(input: {
  activeMattersCount: number;
  activeStandaloneCount: number;
  dismissed: boolean;
  hasActiveFilter?: boolean;
}): boolean {
  if (input.hasActiveFilter) return false;
  if (input.activeMattersCount > 0) return false;
  if (input.dismissed) return false;
  return input.activeStandaloneCount >= STANDALONE_HINT_MIN_SESSIONS;
}

export function formatStandaloneHintText(count: number, isEn: boolean): string {
  return isEn
    ? `${count} active standalone chats — group them into a Matter with a coordinator`
    : `并发会话较多（${count} 个独立会话），可用事项 + 主控归拢管理`;
}

export function readStandaloneHintDismissed(): boolean {
  return readStorageString(STANDALONE_HINT_DISMISSED_KEY) === '1';
}

export function writeStandaloneHintDismissed(dismissed: boolean): void {
  writeStorageString(STANDALONE_HINT_DISMISSED_KEY, dismissed ? '1' : '');
}
