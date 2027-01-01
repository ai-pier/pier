import { randomUUID } from 'node:crypto';
import {
  PierError,
  SESSION_GROUP_MAX_HANDOFF_HISTORY,
  hasUnsafePathSegment,
  isValidSessionGroupId,
  safeSessionIdPattern,
  type SessionGroup,
  type SessionGroupCreateOrJoinInput,
  type SessionGroupDetachInput,
  type SessionGroupDetachResult,
  type SessionGroupMember,
  type SessionGroupSwitchInput,
} from '@ai-pier/core';

export { SESSION_GROUP_MAX_HANDOFF_HISTORY };

export interface SessionGroupBeforeCommitContext {
  readonly group: SessionGroup;
  readonly fromSessionId: string;
  readonly toSessionId: string;
}

export type SessionGroupAuthorizedScopesByPlugin = Readonly<
  Record<string, Readonly<Record<string, unknown>>>
>;

export interface SessionGroupBeforeCommitResult {
  readonly authorizedScopesByPlugin?: SessionGroupAuthorizedScopesByPlugin;
}

export type SessionGroupBeforeCommitFn = (
  ctx: SessionGroupBeforeCommitContext,
) => void | SessionGroupBeforeCommitResult | Promise<void | SessionGroupBeforeCommitResult>;

export type SessionGroupSyncIntentKind = 'switched' | 'dissolved';

export interface SessionGroupSyncIntent {
  readonly operationId: string;
  readonly eventKind: SessionGroupSyncIntentKind;
  readonly groupId: string;
  readonly fromSessionId: string;
  readonly toSessionId?: string;
  readonly removedSessionId?: string;
  readonly promotedSessionId?: string;
  readonly previousActiveSessionId?: string;
  readonly memberSessionIds: readonly string[];
  readonly previousGroup?: SessionGroup;
  readonly nextGroup?: SessionGroup;
  readonly reason?: string;
  readonly requestId?: string;
  readonly authorizedScopesByPlugin?: SessionGroupAuthorizedScopesByPlugin;
  readonly expectedPluginIds?: readonly string[];
  readonly completedPluginIds?: readonly string[];
  readonly createdAt: string;
}

export interface SessionGroupSwitchStorageOptions extends SessionGroupSwitchInput {
  readonly beforeCommit?: SessionGroupBeforeCommitFn;
  readonly expectedSwitchedPluginIds?: readonly string[];
}

export interface SessionGroupSwitchStorageResult {
  readonly group: SessionGroup;
  readonly changed: boolean;
  readonly fromSessionId: string;
}

export interface SessionGroupDetachStorageOptions extends SessionGroupDetachInput {
  readonly beforeCommit?: SessionGroupBeforeCommitFn;
  readonly expectedSwitchedPluginIds?: readonly string[];
  readonly expectedDissolvedPluginIds?: readonly string[];
}

export interface SessionGroupDetachStorageResult extends SessionGroupDetachResult {
  readonly previousGroup: SessionGroup;
}

export interface SessionGroupStorage {
  init(): Promise<void>;
  getByGroupId(groupId: string): Promise<SessionGroup | undefined>;
  getBySessionId(sessionId: string): Promise<SessionGroup | undefined>;
  list(): Promise<SessionGroup[]>;
  createOrJoin(
    input: SessionGroupCreateOrJoinInput & {
      beforeCommit?: SessionGroupBeforeCommitFn;
      expectedSwitchedPluginIds?: readonly string[];
    },
  ): Promise<SessionGroup>;
  switchActive(
    groupId: string,
    toSessionId: string,
    options?: SessionGroupSwitchStorageOptions,
  ): Promise<SessionGroupSwitchStorageResult>;
  detachMember(
    groupId: string,
    sessionId: string,
    options?: SessionGroupDetachStorageOptions,
  ): Promise<SessionGroupDetachStorageResult>;
  updateTitle(groupId: string, title: string | null): Promise<SessionGroup | undefined>;
  listPendingSyncIntents(groupId?: string): Promise<SessionGroupSyncIntent[]>;
  updateSyncIntentCompletedPlugins(
    operationId: string,
    completedPluginIds: readonly string[],
  ): Promise<void>;
  markSyncIntentCompleted(operationId: string): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export function normalizeSessionGroupId(raw?: string): string {
  if (raw === undefined) return randomUUID();
  const trimmed = raw.trim();
  if (!isValidSessionGroupId(trimmed)) {
    throw new PierError('invalid_request', '逻辑会话组 ID 格式无效。', 400);
  }
  return trimmed;
}

export function assertValidGroupSessionId(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (
    !trimmed ||
    trimmed.length > 200 ||
    hasUnsafePathSegment(trimmed) ||
    !safeSessionIdPattern.test(trimmed)
  ) {
    throw new PierError('invalid_request', `会话 ID 无效：${String(raw).slice(0, 64)}`, 400);
  }
  return trimmed;
}

export function normalizeGroupTitle(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, 160).join('').trim() || undefined;
}

export function normalizeGroupReason(raw?: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, 240).join('').trim() || undefined;
}

export function normalizeGroupRequestId(raw?: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  return trimmed;
}

export function selectFallbackPromotionMember(
  remaining: readonly SessionGroupMember[],
): string | undefined {
  if (remaining.length === 0) return undefined;
  // Prefer the most recently joined member (highest orderIndex, then latest joinedAt).
  const sorted = [...remaining].sort((a, b) => {
    if (a.orderIndex !== b.orderIndex) return b.orderIndex - a.orderIndex;
    return b.joinedAt.localeCompare(a.joinedAt);
  });
  return sorted[0]?.sessionId;
}

export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
