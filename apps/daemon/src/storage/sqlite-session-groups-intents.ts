import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PierError, type SessionGroup } from '@ai-pier/core';
import type { NormalizedCreateOrJoin } from './session-groups-logic.ts';
import {
  SESSION_GROUP_MAX_COMPLETED_SYNC_INTENTS,
  SQLITE_SESSION_GROUP_SYNC_INTENTS_SCHEMA,
  buildCreateGroupPreview,
  buildCreateSyncIntents,
  buildJoinSyncIntents,
  hydrateSyncIntentRow,
  type StoredSyncIntentRow,
  type SyncIntentInsertRecord,
} from './session-groups-sync.ts';
import type { SessionGroupSyncIntent } from './session-groups-types.ts';

export const SQLITE_SESSION_GROUPS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS session_groups (
    group_id TEXT PRIMARY KEY,
    title TEXT,
    active_session_id TEXT NOT NULL UNIQUE,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_group_members (
    session_id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES session_groups(group_id) ON DELETE CASCADE,
    joined_at TEXT NOT NULL,
    order_index INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_group_members_group_order_idx
    ON session_group_members(group_id, order_index);
  CREATE TABLE IF NOT EXISTS session_group_handoffs (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES session_groups(group_id) ON DELETE CASCADE,
    from_session_id TEXT NOT NULL,
    to_session_id TEXT NOT NULL,
    reason TEXT,
    request_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_group_handoffs_group_created_idx
    ON session_group_handoffs(group_id, created_at DESC, id DESC);
  ${SQLITE_SESSION_GROUP_SYNC_INTENTS_SCHEMA}
`;

export function insertSqliteSyncIntents(
  db: DatabaseSync,
  records: readonly SyncIntentInsertRecord[],
): void {
  if (records.length === 0) return;
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO session_group_sync_intents (
       operation_id, event_kind, group_id, from_session_id, to_session_id,
       removed_session_id, promoted_session_id, previous_active_session_id,
       member_session_ids_json, previous_group_json, next_group_json,
       reason, request_id, sync_status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  );
  for (const record of records) {
    stmt.run(
      record.operationId,
      record.eventKind,
      record.groupId,
      record.fromSessionId,
      record.toSessionId,
      record.removedSessionId,
      record.promotedSessionId,
      record.previousActiveSessionId,
      record.memberSessionIdsJson,
      record.previousGroupJson,
      record.nextGroupJson,
      record.reason,
      record.requestId,
      record.createdAt,
      record.createdAt,
    );
  }
}

export function listSqlitePendingSyncIntents(
  db: DatabaseSync,
  groupId?: string,
): SessionGroupSyncIntent[] {
  const baseSelect = `SELECT operation_id, event_kind, group_id, from_session_id, to_session_id,
            removed_session_id, promoted_session_id, previous_active_session_id,
            member_session_ids_json, previous_group_json, next_group_json,
            reason, request_id, sync_status, created_at, updated_at
     FROM session_group_sync_intents`;
  const rows = groupId
    ? (db
        .prepare(
          `${baseSelect}
           WHERE sync_status = 'pending' AND group_id = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(groupId.trim()) as unknown as StoredSyncIntentRow[])
    : (db
        .prepare(
          `${baseSelect}
           WHERE sync_status = 'pending'
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all() as unknown as StoredSyncIntentRow[]);
  return rows.map(hydrateSyncIntentRow);
}

export function markSqliteSyncIntentCompleted(db: DatabaseSync, operationId: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE session_group_sync_intents
     SET sync_status = 'completed', updated_at = ?
     WHERE operation_id = ?`,
  ).run(now, operationId);
  db.prepare(
    `DELETE FROM session_group_sync_intents
     WHERE sync_status = 'completed'
       AND operation_id NOT IN (
         SELECT operation_id FROM session_group_sync_intents
         WHERE sync_status = 'completed'
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?
       )`,
  ).run(SESSION_GROUP_MAX_COMPLETED_SYNC_INTENTS);
}

export function executeSqliteCreateOrJoinTx(
  tx: DatabaseSync,
  deps: {
    readGroupSync(db: DatabaseSync, groupId: string): SessionGroup | undefined;
    pruneHandoffsSync(db: DatabaseSync, groupId: string): void;
  },
  params: {
    existingGroup: SessionGroup | undefined;
    targetGroupId: string | undefined;
    prospectiveGroupId: string;
    norm: NormalizedCreateOrJoin;
    requestId?: string;
  },
): SessionGroup {
  const { existingGroup, targetGroupId, prospectiveGroupId, norm, requestId } = params;
  const now = new Date().toISOString();
  if (existingGroup && targetGroupId) {
    const current = deps.readGroupSync(tx, targetGroupId);
    if (!current) throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
    const existingMembers = new Set(current.memberSessionIds);
    let nextOrder = current.members.reduce((max, m) => Math.max(max, m.orderIndex), -1) + 1;
    let mutated = false;
    const newlyAddedMembers: string[] = [];
    for (const sid of norm.orderedMemberIds) {
      if (existingMembers.has(sid)) continue;
      const conflict = tx
        .prepare('SELECT group_id FROM session_group_members WHERE session_id = ?')
        .get(sid) as { group_id: string } | undefined;
      if (conflict && conflict.group_id !== targetGroupId) {
        throw new PierError(
          'session_group_member_conflict',
          '目标会话已归属其他逻辑会话组，单会话最多归属 1 个组。',
          409,
        );
      }
      tx.prepare(
        `INSERT INTO session_group_members (session_id, group_id, joined_at, order_index)
         VALUES (?, ?, ?, ?)`,
      ).run(sid, targetGroupId, now, nextOrder++);
      newlyAddedMembers.push(sid);
      mutated = true;
    }
    const nextActive = norm.activateSessionId ?? current.activeSessionId;
    const activeChanged = nextActive !== current.activeSessionId;
    const titleChanged = norm.title !== undefined && norm.title !== current.title;
    let primaryHandoffId: string | undefined;
    if (mutated || activeChanged || titleChanged) {
      tx.prepare(
        `UPDATE session_groups
         SET active_session_id = ?, title = COALESCE(?, title), revision = revision + 1, updated_at = ?
         WHERE group_id = ?`,
      ).run(nextActive, norm.title ?? null, now, targetGroupId);
      if (activeChanged) {
        primaryHandoffId = randomUUID();
        tx.prepare(
          `INSERT INTO session_group_handoffs (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          primaryHandoffId,
          targetGroupId,
          current.activeSessionId,
          nextActive,
          norm.reason ?? 'member_joined_active',
          requestId ?? null,
          now,
        );
        deps.pruneHandoffsSync(tx, targetGroupId);
      }
    }
    const updated = deps.readGroupSync(tx, targetGroupId)!;
    insertSqliteSyncIntents(
      tx,
      buildJoinSyncIntents({
        groupId: targetGroupId,
        previousGroup: current,
        nextGroup: updated,
        nextActive,
        newlyAddedMembers,
        primaryHandoffId,
        reason: norm.reason,
        requestId,
        createdAt: now,
      }),
    );
    return updated;
  }

  if (norm.orderedMemberIds.length < 2) {
    throw new PierError('invalid_request', '创建逻辑会话组至少需要 2 个不同的会话成员。', 400);
  }
  const newGroupId = prospectiveGroupId;
  const effectiveActiveId = norm.activateSessionId ?? norm.initialActiveId;
  const previewGroup = buildCreateGroupPreview(newGroupId, norm, now);
  tx.prepare(
    `INSERT INTO session_groups (group_id, title, active_session_id, revision, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?)`,
  ).run(newGroupId, norm.title ?? null, effectiveActiveId, now, now);
  norm.orderedMemberIds.forEach((sid, orderIndex) => {
    tx.prepare(
      `INSERT INTO session_group_members (session_id, group_id, joined_at, order_index)
       VALUES (?, ?, ?, ?)`,
    ).run(sid, newGroupId, now, orderIndex);
  });
  let primaryHandoffId: string | undefined;
  if (effectiveActiveId !== norm.initialActiveId) {
    primaryHandoffId = randomUUID();
    tx.prepare(
      `INSERT INTO session_group_handoffs (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      primaryHandoffId,
      newGroupId,
      norm.initialActiveId,
      effectiveActiveId,
      norm.reason ?? 'group_created_active',
      requestId ?? null,
      now,
    );
  }
  const created = deps.readGroupSync(tx, newGroupId)!;
  insertSqliteSyncIntents(
    tx,
    buildCreateSyncIntents({
      groupId: newGroupId,
      norm,
      effectiveActiveId,
      previewGroup,
      createdGroup: created,
      primaryHandoffId,
      requestId,
      createdAt: now,
    }),
  );
  return created;
}
