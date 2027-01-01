import { randomUUID } from 'node:crypto';
import type { SessionGroup } from '@ai-pier/core';
import type { PostgresMigration, PostgresTableNames } from './postgres-schema.ts';
import type { NormalizedCreateOrJoin } from './session-groups-logic.ts';
import type {
  SessionGroupBeforeCommitContext,
  SessionGroupSyncIntent,
  SessionGroupSyncIntentKind,
} from './session-groups-types.ts';

export const SESSION_GROUP_MAX_COMPLETED_SYNC_INTENTS = 200;

export interface StoredSyncIntentRow {
  operation_id: string;
  event_kind: string;
  group_id: string;
  from_session_id: string;
  to_session_id: string | null;
  removed_session_id: string | null;
  promoted_session_id: string | null;
  previous_active_session_id: string | null;
  member_session_ids_json: string;
  previous_group_json: string | null;
  next_group_json: string | null;
  reason: string | null;
  request_id: string | null;
  sync_status: string;
  created_at: string;
  updated_at: string;
}

export const SQLITE_SESSION_GROUP_SYNC_INTENTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS session_group_sync_intents (
    operation_id TEXT PRIMARY KEY,
    event_kind TEXT NOT NULL CHECK (event_kind IN ('switched', 'dissolved')),
    group_id TEXT NOT NULL,
    from_session_id TEXT NOT NULL,
    to_session_id TEXT,
    removed_session_id TEXT,
    promoted_session_id TEXT,
    previous_active_session_id TEXT,
    member_session_ids_json TEXT NOT NULL,
    previous_group_json TEXT,
    next_group_json TEXT,
    reason TEXT,
    request_id TEXT,
    sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending', 'completed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_group_sync_intents_pending_idx
    ON session_group_sync_intents(sync_status, created_at ASC, operation_id ASC);
`;

export function buildSessionGroupSyncIntentsMigration(
  resolveTables: (rawSchema: string) => Pick<PostgresTableNames, 'sessionGroupSyncIntents'>,
): PostgresMigration {
  return {
    version: 26,
    name: '026_session_group_sync_intents',
    statements(rawSchema: string): readonly string[] {
      const t = resolveTables(rawSchema);
      return [
        `CREATE TABLE IF NOT EXISTS ${t.sessionGroupSyncIntents} (
          operation_id TEXT PRIMARY KEY,
          event_kind TEXT NOT NULL CHECK (event_kind IN ('switched', 'dissolved')),
          group_id TEXT NOT NULL,
          from_session_id TEXT NOT NULL,
          to_session_id TEXT,
          removed_session_id TEXT,
          promoted_session_id TEXT,
          previous_active_session_id TEXT,
          member_session_ids_json TEXT NOT NULL,
          previous_group_json TEXT,
          next_group_json TEXT,
          reason TEXT,
          request_id TEXT,
          sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending', 'completed')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS pier_session_group_sync_intents_pending_idx
          ON ${t.sessionGroupSyncIntents}(sync_status, created_at ASC, operation_id ASC)`,
      ];
    },
  };
}

function parseJsonSafe<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  return JSON.parse(raw) as T;
}

export function hydrateSyncIntentRow(row: StoredSyncIntentRow): SessionGroupSyncIntent {
  const eventKind: SessionGroupSyncIntentKind =
    row.event_kind === 'dissolved' ? 'dissolved' : 'switched';
  const memberSessionIds = parseJsonSafe<string[]>(row.member_session_ids_json) ?? [];
  const previousGroup = parseJsonSafe<SessionGroup>(row.previous_group_json);
  const nextGroup = parseJsonSafe<SessionGroup>(row.next_group_json);
  return {
    operationId: row.operation_id,
    eventKind,
    groupId: row.group_id,
    fromSessionId: row.from_session_id,
    ...(row.to_session_id ? { toSessionId: row.to_session_id } : {}),
    ...(row.removed_session_id ? { removedSessionId: row.removed_session_id } : {}),
    ...(row.promoted_session_id ? { promotedSessionId: row.promoted_session_id } : {}),
    ...(row.previous_active_session_id
      ? { previousActiveSessionId: row.previous_active_session_id }
      : {}),
    memberSessionIds,
    ...(previousGroup ? { previousGroup } : {}),
    ...(nextGroup ? { nextGroup } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.request_id ? { requestId: row.request_id } : {}),
    createdAt: row.created_at,
  };
}

export interface SyncIntentInsertRecord {
  readonly operationId: string;
  readonly eventKind: SessionGroupSyncIntentKind;
  readonly groupId: string;
  readonly fromSessionId: string;
  readonly toSessionId: string | null;
  readonly removedSessionId: string | null;
  readonly promotedSessionId: string | null;
  readonly previousActiveSessionId: string | null;
  readonly memberSessionIdsJson: string;
  readonly previousGroupJson: string | null;
  readonly nextGroupJson: string | null;
  readonly reason: string | null;
  readonly requestId: string | null;
  readonly createdAt: string;
}

export function makeSwitchedIntentRecord(input: {
  operationId?: string;
  groupId: string;
  fromSessionId: string;
  toSessionId: string;
  memberSessionIds: readonly string[];
  previousGroup: SessionGroup;
  nextGroup: SessionGroup;
  reason?: string;
  requestId?: string;
  createdAt: string;
}): SyncIntentInsertRecord {
  return {
    operationId: input.operationId ?? randomUUID(),
    eventKind: 'switched',
    groupId: input.groupId,
    fromSessionId: input.fromSessionId,
    toSessionId: input.toSessionId,
    removedSessionId: null,
    promotedSessionId: null,
    previousActiveSessionId: input.previousGroup.activeSessionId,
    memberSessionIdsJson: JSON.stringify(input.memberSessionIds),
    previousGroupJson: JSON.stringify(input.previousGroup),
    nextGroupJson: JSON.stringify(input.nextGroup),
    reason: input.reason ?? null,
    requestId: input.requestId ?? null,
    createdAt: input.createdAt,
  };
}

export function makeDissolvedIntentRecord(input: {
  operationId?: string;
  groupId: string;
  removedSessionId: string;
  promotedSessionId?: string;
  previousGroup: SessionGroup;
  reason?: string;
  requestId?: string;
  createdAt: string;
}): SyncIntentInsertRecord {
  return {
    operationId: input.operationId ?? randomUUID(),
    eventKind: 'dissolved',
    groupId: input.groupId,
    fromSessionId: input.previousGroup.activeSessionId,
    toSessionId: input.promotedSessionId ?? null,
    removedSessionId: input.removedSessionId,
    promotedSessionId: input.promotedSessionId ?? null,
    previousActiveSessionId: input.previousGroup.activeSessionId,
    memberSessionIdsJson: JSON.stringify(input.previousGroup.memberSessionIds),
    previousGroupJson: JSON.stringify(input.previousGroup),
    nextGroupJson: null,
    reason: input.reason ?? null,
    requestId: input.requestId ?? null,
    createdAt: input.createdAt,
  };
}

export function buildCreateGroupPreview(
  groupId: string,
  norm: NormalizedCreateOrJoin,
  now: string,
): SessionGroup {
  return {
    groupId,
    ...(norm.title ? { title: norm.title } : {}),
    activeSessionId: norm.initialActiveId,
    memberSessionIds: norm.orderedMemberIds,
    members: norm.orderedMemberIds.map((sessionId, orderIndex) => ({
      sessionId,
      joinedAt: now,
      orderIndex,
    })),
    handoffHistory: [],
    revision: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export interface PlannedCreateOrJoinTransition extends SessionGroupBeforeCommitContext {
  readonly isPrimaryActiveSwitch: boolean;
}

export function collectCreateOrJoinTransitions(
  existingGroup: SessionGroup | undefined,
  norm: NormalizedCreateOrJoin,
  prospectiveGroupId: string,
  now: string,
): readonly PlannedCreateOrJoinTransition[] {
  const transitions: PlannedCreateOrJoinTransition[] = [];
  if (existingGroup) {
    const nextActive = norm.activateSessionId ?? existingGroup.activeSessionId;
    if (nextActive !== existingGroup.activeSessionId) {
      transitions.push({
        group: existingGroup,
        fromSessionId: existingGroup.activeSessionId,
        toSessionId: nextActive,
        isPrimaryActiveSwitch: true,
      });
    }
    const existingSet = new Set(existingGroup.memberSessionIds);
    for (const sid of norm.orderedMemberIds) {
      if (!existingSet.has(sid) && sid !== nextActive) {
        transitions.push({
          group: existingGroup,
          fromSessionId: sid,
          toSessionId: nextActive,
          isPrimaryActiveSwitch: false,
        });
      }
    }
    return transitions;
  }

  if (norm.orderedMemberIds.length < 2) return transitions;
  const preview = buildCreateGroupPreview(prospectiveGroupId, norm, now);
  const effectiveActiveId = norm.activateSessionId ?? norm.initialActiveId;
  if (effectiveActiveId !== norm.initialActiveId) {
    transitions.push({
      group: preview,
      fromSessionId: norm.initialActiveId,
      toSessionId: effectiveActiveId,
      isPrimaryActiveSwitch: true,
    });
  }
  for (const sid of norm.orderedMemberIds) {
    if (sid !== effectiveActiveId && sid !== norm.initialActiveId) {
      transitions.push({
        group: preview,
        fromSessionId: sid,
        toSessionId: effectiveActiveId,
        isPrimaryActiveSwitch: false,
      });
    }
  }
  return transitions;
}

export function buildJoinSyncIntents(input: {
  groupId: string;
  previousGroup: SessionGroup;
  nextGroup: SessionGroup;
  nextActive: string;
  newlyAddedMembers: readonly string[];
  primaryHandoffId?: string;
  reason?: string;
  requestId?: string;
  createdAt: string;
}): SyncIntentInsertRecord[] {
  const records: SyncIntentInsertRecord[] = [];
  if (input.nextActive !== input.previousGroup.activeSessionId) {
    records.push(
      makeSwitchedIntentRecord({
        operationId: input.requestId ?? input.primaryHandoffId,
        groupId: input.groupId,
        fromSessionId: input.previousGroup.activeSessionId,
        toSessionId: input.nextActive,
        memberSessionIds: input.nextGroup.memberSessionIds,
        previousGroup: input.previousGroup,
        nextGroup: input.nextGroup,
        reason: input.reason ?? 'member_joined_active',
        requestId: input.requestId,
        createdAt: input.createdAt,
      }),
    );
  }
  for (const sid of input.newlyAddedMembers) {
    if (sid === input.nextActive) continue;
    records.push(
      makeSwitchedIntentRecord({
        operationId: input.requestId ? `${input.requestId}:join:${sid}` : randomUUID(),
        groupId: input.groupId,
        fromSessionId: sid,
        toSessionId: input.nextActive,
        memberSessionIds: input.nextGroup.memberSessionIds,
        previousGroup: input.previousGroup,
        nextGroup: input.nextGroup,
        reason: input.reason ?? 'member_joined_inactive',
        requestId: input.requestId,
        createdAt: input.createdAt,
      }),
    );
  }
  return records;
}

export function buildCreateSyncIntents(input: {
  groupId: string;
  norm: NormalizedCreateOrJoin;
  effectiveActiveId: string;
  previewGroup: SessionGroup;
  createdGroup: SessionGroup;
  primaryHandoffId?: string;
  requestId?: string;
  createdAt: string;
}): SyncIntentInsertRecord[] {
  const records: SyncIntentInsertRecord[] = [];
  if (input.effectiveActiveId !== input.norm.initialActiveId) {
    records.push(
      makeSwitchedIntentRecord({
        operationId: input.requestId ?? input.primaryHandoffId,
        groupId: input.groupId,
        fromSessionId: input.norm.initialActiveId,
        toSessionId: input.effectiveActiveId,
        memberSessionIds: input.createdGroup.memberSessionIds,
        previousGroup: input.previewGroup,
        nextGroup: input.createdGroup,
        reason: input.norm.reason ?? 'group_created_active',
        requestId: input.requestId,
        createdAt: input.createdAt,
      }),
    );
  }
  for (const sid of input.norm.orderedMemberIds) {
    if (sid === input.effectiveActiveId || sid === input.norm.initialActiveId) continue;
    records.push(
      makeSwitchedIntentRecord({
        operationId: input.requestId ? `${input.requestId}:init:${sid}` : randomUUID(),
        groupId: input.groupId,
        fromSessionId: sid,
        toSessionId: input.effectiveActiveId,
        memberSessionIds: input.createdGroup.memberSessionIds,
        previousGroup: input.previewGroup,
        nextGroup: input.createdGroup,
        reason: input.norm.reason ?? 'group_created_inactive',
        requestId: input.requestId,
        createdAt: input.createdAt,
      }),
    );
  }
  return records;
}

export function buildDissolveSyncIntents(input: {
  groupId: string;
  removedSessionId: string;
  isDetachingActive: boolean;
  promotedSessionId?: string;
  previousGroup: SessionGroup;
  remainingMemberIds: readonly string[];
  reason: string;
  requestId?: string;
  createdAt: string;
}): SyncIntentInsertRecord[] {
  const records: SyncIntentInsertRecord[] = [];
  if (input.isDetachingActive && input.promotedSessionId) {
    const members = input.previousGroup.members.filter(
      (m) => m.sessionId !== input.removedSessionId,
    );
    records.push(
      makeSwitchedIntentRecord({
        operationId: input.requestId ? `${input.requestId}:switch` : randomUUID(),
        groupId: input.groupId,
        fromSessionId: input.removedSessionId,
        toSessionId: input.promotedSessionId,
        memberSessionIds: input.remainingMemberIds,
        previousGroup: input.previousGroup,
        nextGroup: {
          ...input.previousGroup,
          activeSessionId: input.promotedSessionId,
          memberSessionIds: members.map((m) => m.sessionId),
          members,
          revision: input.previousGroup.revision + 1,
          updatedAt: input.createdAt,
        },
        reason: input.reason,
        requestId: input.requestId,
        createdAt: input.createdAt,
      }),
    );
  }
  records.push(
    makeDissolvedIntentRecord({
      operationId: input.requestId ? `${input.requestId}:dissolve` : randomUUID(),
      groupId: input.groupId,
      removedSessionId: input.removedSessionId,
      promotedSessionId: input.promotedSessionId,
      previousGroup: input.previousGroup,
      reason: input.reason,
      requestId: input.requestId,
      createdAt: input.createdAt,
    }),
  );
  return records;
}
