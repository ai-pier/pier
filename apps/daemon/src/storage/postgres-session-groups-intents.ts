import { randomUUID } from 'node:crypto';
import { PierError, type SessionGroup } from '@ai-pier/core';
import type { PostgresMigration, PostgresTableNames } from './postgres-schema.ts';
import type { SqlExecutor } from './types.ts';
import {
  resolveCreateOrJoinTargetGroup,
  type NormalizedCreateOrJoin,
} from './session-groups-logic.ts';
import {
  SESSION_GROUP_MAX_COMPLETED_SYNC_INTENTS,
  buildCreateGroupPreview,
  buildCreateSyncIntents,
  buildJoinSyncIntents,
  hydrateSyncIntentRow,
  type StoredSyncIntentRow,
  type SyncIntentInsertRecord,
} from './session-groups-sync.ts';
import type {
  SessionGroupAuthorizedScopesByPlugin,
  SessionGroupSyncIntent,
} from './session-groups-types.ts';

type PgSyncIntentRow = StoredSyncIntentRow & Record<string, unknown>;

export type PgSessionGroupTables = Pick<
  PostgresTableNames,
  'sessionGroups' | 'sessionGroupMembers' | 'sessionGroupHandoffs' | 'sessionGroupSyncIntents'
>;

export class LockDiscoveryRetryError extends Error {}

export function buildSessionGroupsMigration(
  resolveTables: (
    rawSchema: string,
  ) => Pick<PostgresTableNames, 'sessionGroups' | 'sessionGroupMembers' | 'sessionGroupHandoffs'>,
): PostgresMigration {
  return {
    version: 25,
    name: '025_session_groups',
    statements(rawSchema: string): readonly string[] {
      const t = resolveTables(rawSchema);
      return [
        `CREATE TABLE IF NOT EXISTS ${t.sessionGroups} (
          group_id TEXT PRIMARY KEY,
          title TEXT,
          active_session_id TEXT NOT NULL UNIQUE,
          revision INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionGroupMembers} (
          session_id TEXT PRIMARY KEY,
          group_id TEXT NOT NULL REFERENCES ${t.sessionGroups}(group_id) ON DELETE CASCADE,
          joined_at TEXT NOT NULL,
          order_index INTEGER NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS pier_session_group_members_group_order_idx
          ON ${t.sessionGroupMembers}(group_id, order_index)`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionGroupHandoffs} (
          id TEXT PRIMARY KEY,
          group_id TEXT NOT NULL REFERENCES ${t.sessionGroups}(group_id) ON DELETE CASCADE,
          from_session_id TEXT NOT NULL,
          to_session_id TEXT NOT NULL,
          reason TEXT,
          request_id TEXT,
          created_at TEXT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS pier_session_group_handoffs_group_created_idx
          ON ${t.sessionGroupHandoffs}(group_id, created_at DESC, id DESC)`,
      ];
    },
  };
}

export async function insertPostgresSyncIntents(
  exec: SqlExecutor,
  table: string,
  records: readonly SyncIntentInsertRecord[],
): Promise<void> {
  for (const record of records) {
    await exec.query(
      `INSERT INTO ${table} (
         operation_id, event_kind, group_id, from_session_id, to_session_id,
         removed_session_id, promoted_session_id, previous_active_session_id,
         member_session_ids_json, previous_group_json, next_group_json,
         reason, request_id, authorized_scopes_json, expected_plugins_json, completed_plugins_json,
         sync_status, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'pending', $17, $18)
       ON CONFLICT (operation_id) DO NOTHING`,
      [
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
        record.authorizedScopesJson,
        record.expectedPluginsJson,
        record.completedPluginsJson,
        record.createdAt,
        record.createdAt,
      ],
    );
  }
}

export async function listPostgresPendingSyncIntents(
  exec: SqlExecutor,
  table: string,
  groupId?: string,
): Promise<SessionGroupSyncIntent[]> {
  const baseSelect = `SELECT operation_id, event_kind, group_id, from_session_id, to_session_id,
            removed_session_id, promoted_session_id, previous_active_session_id,
            member_session_ids_json, previous_group_json, next_group_json,
            reason, request_id, authorized_scopes_json, expected_plugins_json, completed_plugins_json,
            sync_status, created_at, updated_at
     FROM ${table}`;
  const res = groupId
    ? await exec.query<PgSyncIntentRow>(
        `${baseSelect}
         WHERE sync_status = 'pending' AND group_id = $1
         ORDER BY created_at ASC, seq ASC, operation_id ASC`,
        [groupId.trim()],
      )
    : await exec.query<PgSyncIntentRow>(
        `${baseSelect}
         WHERE sync_status = 'pending'
         ORDER BY created_at ASC, seq ASC, operation_id ASC`,
      );
  return res.rows.map(hydrateSyncIntentRow);
}

export async function updatePostgresSyncIntentCompletedPlugins(
  exec: SqlExecutor,
  table: string,
  operationId: string,
  completedPluginIds: readonly string[],
): Promise<void> {
  const now = new Date().toISOString();
  const deduped = [...new Set(completedPluginIds.map((id) => id.trim()).filter(Boolean))];
  await exec.query(
    `UPDATE ${table}
     SET completed_plugins_json = $1, updated_at = $2
     WHERE operation_id = $3`,
    [JSON.stringify(deduped), now, operationId],
  );
}

export async function markPostgresSyncIntentCompleted(
  exec: SqlExecutor,
  table: string,
  operationId: string,
): Promise<void> {
  const now = new Date().toISOString();
  await exec.query(
    `UPDATE ${table}
     SET sync_status = 'completed', updated_at = $1
     WHERE operation_id = $2`,
    [now, operationId],
  );
  await exec.query(
    `DELETE FROM ${table}
     WHERE sync_status = 'completed'
       AND operation_id NOT IN (
         SELECT operation_id FROM ${table}
         WHERE sync_status = 'completed'
         ORDER BY updated_at DESC, operation_id DESC
         LIMIT $1
       )`,
    [SESSION_GROUP_MAX_COMPLETED_SYNC_INTENTS],
  );
}

/**
 * Execute `createOrJoin` inside a PostgreSQL transaction using the strict global lock order:
 *   1. Unlocked candidate discovery on `session_group_members`.
 *   2. Lock `session_groups` FIRST (`ORDER BY group_id ASC FOR UPDATE`).
 *   3. Lock `session_group_members` SECOND (`ORDER BY session_id ASC FOR UPDATE`).
 */
export async function assertNoPostgresPendingSyncIntents(
  exec: SqlExecutor,
  table: string,
  groupId: string,
): Promise<void> {
  const res = await exec.query<{ operation_id: string }>(
    `SELECT operation_id FROM ${table}
     WHERE group_id = $1 AND sync_status = 'pending' LIMIT 1`,
    [groupId],
  );
  if (res.rows[0]) {
    throw new PierError(
      'session_group_sync_pending',
      '该逻辑会话组存在尚未完成的跨模块同步交接，请等待前序同步收敛后再切换。',
      409,
      undefined,
      { groupId, pendingOperationId: res.rows[0].operation_id },
    );
  }
}

export async function executePostgresCreateOrJoinTx(
  tx: SqlExecutor,
  tables: PgSessionGroupTables,
  deps: {
    readGroup(
      exec: SqlExecutor,
      groupId: string,
      forUpdate?: boolean,
    ): Promise<SessionGroup | undefined>;
    pruneHandoffs(exec: SqlExecutor, groupId: string): Promise<void>;
  },
  params: {
    preExistingGroup: SessionGroup | undefined;
    norm: NormalizedCreateOrJoin;
    sortedMemberIds: readonly string[];
    prospectiveGroupId: string;
    requestId?: string;
    authorizedScopesByTransition?: ReadonlyMap<string, SessionGroupAuthorizedScopesByPlugin>;
    expectedSwitchedPluginIds?: readonly string[];
  },
): Promise<SessionGroup> {
  const {
    preExistingGroup,
    norm,
    sortedMemberIds,
    prospectiveGroupId,
    requestId,
    authorizedScopesByTransition,
    expectedSwitchedPluginIds,
  } = params;
  const candidateRes = await tx.query<{ session_id: string; group_id: string }>(
    `SELECT session_id, group_id
     FROM ${tables.sessionGroupMembers}
     WHERE session_id = ANY($1::text[])`,
    [sortedMemberIds],
  );
  const candidateGroupSet = new Set<string>();
  for (const row of candidateRes.rows) candidateGroupSet.add(row.group_id);
  if (norm.requestedGroupId) candidateGroupSet.add(norm.requestedGroupId);
  if (preExistingGroup) candidateGroupSet.add(preExistingGroup.groupId);
  const orderedGroupIds = [...candidateGroupSet].sort();

  if (orderedGroupIds.length > 0) {
    await tx.query(
      `SELECT group_id
       FROM ${tables.sessionGroups}
       WHERE group_id = ANY($1::text[])
       ORDER BY group_id ASC
       FOR UPDATE`,
      [orderedGroupIds],
    );
  }

  const lockedMembersRes = await tx.query<{ session_id: string; group_id: string }>(
    `SELECT session_id, group_id
     FROM ${tables.sessionGroupMembers}
     WHERE session_id = ANY($1::text[])
     ORDER BY session_id ASC
     FOR UPDATE`,
    [sortedMemberIds],
  );
  const existingGroupIds = new Set<string>();
  for (const row of lockedMembersRes.rows) {
    existingGroupIds.add(row.group_id);
    if (!candidateGroupSet.has(row.group_id)) {
      throw new LockDiscoveryRetryError('New group appeared during candidate lock');
    }
  }

  const targetGroupId = resolveCreateOrJoinTargetGroup(existingGroupIds, norm.requestedGroupId);
  const existingGroup = targetGroupId ? await deps.readGroup(tx, targetGroupId, false) : undefined;

  // Enforce strict precheck-to-commit consistency (P0-1): never bypass precheck authorization
  // if group existence or revision diverged between precheck and locked write transaction.
  if (preExistingGroup !== undefined) {
    if (
      !existingGroup ||
      existingGroup.groupId !== preExistingGroup.groupId ||
      existingGroup.revision !== preExistingGroup.revision
    ) {
      throw new PierError(
        'session_group_conflict',
        '逻辑会话组在预检后已被并发修改，请刷新后重试。',
        409,
        undefined,
        existingGroup
          ? {
              groupId: existingGroup.groupId,
              activeSessionId: existingGroup.activeSessionId,
              revision: existingGroup.revision,
            }
          : { groupId: preExistingGroup.groupId },
      );
    }
  } else if (existingGroup !== undefined || existingGroupIds.size > 0) {
    throw new PierError(
      'session_group_conflict',
      '逻辑会话组在预检后已被并发创建，请刷新后重试。',
      409,
      undefined,
      existingGroup
        ? {
            groupId: existingGroup.groupId,
            activeSessionId: existingGroup.activeSessionId,
            revision: existingGroup.revision,
          }
        : undefined,
    );
  }

  const now = new Date().toISOString();

  if (existingGroup && targetGroupId) {
    const existingMembers = new Set(existingGroup.memberSessionIds);
    let nextOrder = existingGroup.members.reduce((max, m) => Math.max(max, m.orderIndex), -1) + 1;
    let mutated = false;
    const newlyAddedMembers: string[] = [];
    for (const sid of norm.orderedMemberIds) {
      if (existingMembers.has(sid)) continue;
      await tx.query(
        `INSERT INTO ${tables.sessionGroupMembers} (session_id, group_id, joined_at, order_index)
         VALUES ($1, $2, $3, $4)`,
        [sid, targetGroupId, now, nextOrder++],
      );
      newlyAddedMembers.push(sid);
      mutated = true;
    }
    const nextActive = norm.activateSessionId ?? existingGroup.activeSessionId;
    const activeChanged = nextActive !== existingGroup.activeSessionId;
    if (activeChanged || newlyAddedMembers.some((sid) => sid !== nextActive)) {
      await assertNoPostgresPendingSyncIntents(tx, tables.sessionGroupSyncIntents, targetGroupId);
    }
    const titleChanged = norm.title !== undefined && norm.title !== existingGroup.title;
    let primaryHandoffId: string | undefined;
    if (mutated || activeChanged || titleChanged) {
      await tx.query(
        `UPDATE ${tables.sessionGroups}
         SET active_session_id = $1, title = COALESCE($2, title), revision = revision + 1, updated_at = $3
         WHERE group_id = $4`,
        [nextActive, norm.title ?? null, now, targetGroupId],
      );
      if (activeChanged) {
        primaryHandoffId = randomUUID();
        await tx.query(
          `INSERT INTO ${tables.sessionGroupHandoffs} (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            primaryHandoffId,
            targetGroupId,
            existingGroup.activeSessionId,
            nextActive,
            norm.reason ?? 'member_joined_active',
            requestId ?? null,
            now,
          ],
        );
        await deps.pruneHandoffs(tx, targetGroupId);
      }
    }
    const updated = (await deps.readGroup(tx, targetGroupId))!;
    await insertPostgresSyncIntents(
      tx,
      tables.sessionGroupSyncIntents,
      buildJoinSyncIntents({
        groupId: targetGroupId,
        previousGroup: existingGroup,
        nextGroup: updated,
        nextActive,
        newlyAddedMembers,
        primaryHandoffId,
        reason: norm.reason,
        requestId,
        authorizedScopesByTransition,
        expectedPluginIds: expectedSwitchedPluginIds,
        createdAt: now,
      }),
    );
    return updated;
  }

  if (norm.orderedMemberIds.length < 2) {
    throw new PierError('invalid_request', '创建逻辑会话组至少需要 2 个不同的会话成员。', 400);
  }
  const newGroupId = targetGroupId ?? prospectiveGroupId;
  const effectiveActiveId = norm.activateSessionId ?? norm.initialActiveId;
  const previewGroup = buildCreateGroupPreview(newGroupId, norm, now);
  await tx.query(
    `INSERT INTO ${tables.sessionGroups} (group_id, title, active_session_id, revision, created_at, updated_at)
     VALUES ($1, $2, $3, 1, $4, $5)`,
    [newGroupId, norm.title ?? null, effectiveActiveId, now, now],
  );
  const orderByMember = new Map(norm.orderedMemberIds.map((sid, idx) => [sid, idx]));
  for (const sid of sortedMemberIds) {
    await tx.query(
      `INSERT INTO ${tables.sessionGroupMembers} (session_id, group_id, joined_at, order_index)
       VALUES ($1, $2, $3, $4)`,
      [sid, newGroupId, now, orderByMember.get(sid) ?? 0],
    );
  }
  let primaryHandoffId: string | undefined;
  if (effectiveActiveId !== norm.initialActiveId) {
    primaryHandoffId = randomUUID();
    await tx.query(
      `INSERT INTO ${tables.sessionGroupHandoffs} (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        primaryHandoffId,
        newGroupId,
        norm.initialActiveId,
        effectiveActiveId,
        norm.reason ?? 'group_created_active',
        requestId ?? null,
        now,
      ],
    );
  }
  const created = (await deps.readGroup(tx, newGroupId))!;
  await insertPostgresSyncIntents(
    tx,
    tables.sessionGroupSyncIntents,
    buildCreateSyncIntents({
      groupId: newGroupId,
      norm,
      effectiveActiveId,
      previewGroup,
      createdGroup: created,
      primaryHandoffId,
      requestId,
      authorizedScopesByTransition,
      expectedPluginIds: expectedSwitchedPluginIds,
      createdAt: now,
    }),
  );
  return created;
}
