import { randomUUID } from 'node:crypto';
import { PierError, type SessionGroup, type SessionGroupCreateOrJoinInput } from '@ai-pier/core';
import type { PgRunner } from './postgres.ts';
import type { SqlExecutor } from './types.ts';
import {
  AsyncMutex,
  SESSION_GROUP_MAX_HANDOFF_HISTORY,
  assertValidGroupSessionId,
  normalizeGroupTitle,
  normalizeSessionGroupId,
  type SessionGroupAuthorizedScopesByPlugin,
  type SessionGroupBeforeCommitFn,
  type SessionGroupDetachStorageOptions,
  type SessionGroupDetachStorageResult,
  type SessionGroupStorage,
  type SessionGroupSwitchStorageOptions,
  type SessionGroupSwitchStorageResult,
  type SessionGroupSyncIntent,
} from './session-groups-types.ts';
import {
  assertSwitchActivePreconditions,
  hydrateSessionGroup,
  normalizeCreateOrJoinInput,
  normalizeGroupReason,
  normalizeGroupRequestId,
  planDetachTransition,
  resolveCreateOrJoinTargetGroup,
  type StoredGroupRow,
  type StoredHandoffRow,
  type StoredMemberRow,
} from './session-groups-logic.ts';
import {
  assertCreateOrJoinAuthPreconditions,
  buildDissolveSyncIntents,
  collectCreateOrJoinTransitions,
  makeSwitchedIntentRecord,
  syncTransitionKey,
} from './session-groups-sync.ts';
import {
  LockDiscoveryRetryError,
  assertNoPostgresPendingSyncIntents,
  buildSessionGroupsMigration,
  executePostgresCreateOrJoinTx,
  insertPostgresSyncIntents,
  listPostgresPendingSyncIntents,
  markPostgresSyncIntentCompleted,
  updatePostgresSyncIntentCompletedPlugins,
  type PgSessionGroupTables,
} from './postgres-session-groups-intents.ts';

export { buildSessionGroupsMigration };

type PgGroupRow = StoredGroupRow & Record<string, unknown>;
type PgMemberRow = StoredMemberRow & Record<string, unknown>;
type PgHandoffRow = StoredHandoffRow & Record<string, unknown>;

function pgErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

/**
 * PostgreSQL SessionGroup storage enforcing a strict global lock order across all
 * write transactions to prevent cross-connection deadlocks (P1-7):
 *   1. Always lock `session_groups` rows FIRST (`ORDER BY group_id ASC FOR UPDATE`).
 *   2. Always lock/mutate `session_group_members` rows SECOND (`ORDER BY session_id ASC FOR UPDATE`).
 */
export class PostgresSessionGroupStorage implements SessionGroupStorage {
  private readonly runner: PgRunner;
  private readonly mutex = new AsyncMutex();
  private readonly tables: PgSessionGroupTables;

  constructor(runner: PgRunner, tables: PgSessionGroupTables) {
    this.runner = runner;
    this.tables = tables;
  }

  async init(): Promise<void> {}

  private async hydrateRow(exec: SqlExecutor, row: PgGroupRow): Promise<SessionGroup> {
    const [memberRes, handoffRes] = await Promise.all([
      exec.query<PgMemberRow>(
        `SELECT session_id, group_id, joined_at, order_index
         FROM ${this.tables.sessionGroupMembers}
         WHERE group_id = $1
         ORDER BY order_index ASC, joined_at ASC, session_id ASC`,
        [row.group_id],
      ),
      exec.query<PgHandoffRow>(
        `SELECT id, group_id, from_session_id, to_session_id, reason, request_id, created_at
         FROM ${this.tables.sessionGroupHandoffs}
         WHERE group_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        [row.group_id, SESSION_GROUP_MAX_HANDOFF_HISTORY],
      ),
    ]);
    return hydrateSessionGroup(row, memberRes.rows, handoffRes.rows);
  }

  private async readGroup(
    exec: SqlExecutor,
    groupId: string,
    forUpdate = false,
  ): Promise<SessionGroup | undefined> {
    const res = await exec.query<PgGroupRow>(
      `SELECT group_id, title, active_session_id, revision, created_at, updated_at
       FROM ${this.tables.sessionGroups}
       WHERE group_id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [groupId],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    if (forUpdate) {
      await exec.query(
        `SELECT session_id FROM ${this.tables.sessionGroupMembers}
         WHERE group_id = $1
         ORDER BY session_id ASC
         FOR UPDATE`,
        [groupId],
      );
    }
    return this.hydrateRow(exec, row);
  }

  private async pruneHandoffs(exec: SqlExecutor, groupId: string): Promise<void> {
    await exec.query(
      `DELETE FROM ${this.tables.sessionGroupHandoffs}
       WHERE group_id = $1
         AND id NOT IN (
           SELECT id FROM ${this.tables.sessionGroupHandoffs}
           WHERE group_id = $1
           ORDER BY created_at DESC, id DESC
           LIMIT $2
         )`,
      [groupId, SESSION_GROUP_MAX_HANDOFF_HISTORY],
    );
  }

  async getByGroupId(groupId: string): Promise<SessionGroup | undefined> {
    const trimmed = groupId.trim();
    return trimmed ? this.readGroup(this.runner, trimmed) : undefined;
  }

  async getBySessionId(sessionId: string): Promise<SessionGroup | undefined> {
    const trimmed = sessionId.trim();
    if (!trimmed) return undefined;
    const res = await this.runner.query<PgGroupRow>(
      `SELECT g.group_id, g.title, g.active_session_id, g.revision, g.created_at, g.updated_at
       FROM ${this.tables.sessionGroupMembers} m
       JOIN ${this.tables.sessionGroups} g ON g.group_id = m.group_id
       WHERE m.session_id = $1`,
      [trimmed],
    );
    const row = res.rows[0];
    return row ? this.hydrateRow(this.runner, row) : undefined;
  }

  async list(): Promise<SessionGroup[]> {
    const res = await this.runner.query<PgGroupRow>(
      `SELECT group_id, title, active_session_id, revision, created_at, updated_at
       FROM ${this.tables.sessionGroups}
       ORDER BY updated_at DESC, group_id ASC`,
    );
    const out: SessionGroup[] = [];
    for (const row of res.rows) out.push(await this.hydrateRow(this.runner, row));
    return out;
  }

  async createOrJoin(
    input: SessionGroupCreateOrJoinInput & {
      beforeCommit?: SessionGroupBeforeCommitFn;
      expectedSwitchedPluginIds?: readonly string[];
    },
  ): Promise<SessionGroup> {
    const norm = normalizeCreateOrJoinInput(input);
    const requestId = normalizeGroupRequestId(input.requestId);
    const sortedMemberIds = [...norm.orderedMemberIds].sort();

    return this.mutex.run(async () => {
      const preExistingGroupIds = new Set<string>();
      const preMemberRes = await this.runner.query<{ group_id: string }>(
        `SELECT group_id FROM ${this.tables.sessionGroupMembers} WHERE session_id = ANY($1::text[])`,
        [sortedMemberIds],
      );
      for (const row of preMemberRes.rows) preExistingGroupIds.add(row.group_id);
      const preTargetGroupId = resolveCreateOrJoinTargetGroup(
        preExistingGroupIds,
        norm.requestedGroupId,
      );
      const preExistingGroup = preTargetGroupId
        ? await this.readGroup(this.runner, preTargetGroupId)
        : undefined;
      assertCreateOrJoinAuthPreconditions(preExistingGroup, input);
      const prospectiveGroupId = preTargetGroupId ?? normalizeSessionGroupId();
      const plannedTransitions = collectCreateOrJoinTransitions(
        preExistingGroup,
        norm,
        prospectiveGroupId,
        new Date().toISOString(),
      );
      if (preExistingGroup && plannedTransitions.length > 0) {
        await assertNoPostgresPendingSyncIntents(
          this.runner,
          this.tables.sessionGroupSyncIntents,
          preExistingGroup.groupId,
        );
      }
      const authorizedScopesByTransition = new Map<string, SessionGroupAuthorizedScopesByPlugin>();
      if (input.beforeCommit) {
        for (const transition of plannedTransitions) {
          const result = await input.beforeCommit(transition);
          if (result?.authorizedScopesByPlugin) {
            authorizedScopesByTransition.set(
              syncTransitionKey(transition.fromSessionId, transition.toSessionId),
              result.authorizedScopesByPlugin,
            );
          }
        }
      }

      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await this.runner.transaction((tx) =>
            executePostgresCreateOrJoinTx(
              tx,
              this.tables,
              {
                readGroup: (exec, gid, forUpdate) => this.readGroup(exec, gid, forUpdate),
                pruneHandoffs: (exec, gid) => this.pruneHandoffs(exec, gid),
              },
              {
                preExistingGroup,
                norm,
                sortedMemberIds,
                prospectiveGroupId,
                requestId,
                authorizedScopesByTransition,
                expectedSwitchedPluginIds: input.expectedSwitchedPluginIds,
              },
            ),
          );
        } catch (error) {
          const code = pgErrorCode(error);
          if (error instanceof LockDiscoveryRetryError && attempt < maxAttempts) {
            continue;
          }
          if (code === '23505') {
            if (attempt < maxAttempts) continue;
            throw new PierError(
              'session_group_member_conflict',
              '目标会话已归属其他逻辑会话组，单会话最多归属 1 个组。',
              409,
            );
          }
          throw error;
        }
      }
      throw new PierError('session_group_conflict', '逻辑会话组并发冲突，请刷新后重试。', 409);
    });
  }

  async switchActive(
    groupId: string,
    rawToSessionId: string,
    options?: SessionGroupSwitchStorageOptions,
  ): Promise<SessionGroupSwitchStorageResult> {
    const cleanGroupId = groupId.trim();
    const toSessionId = assertValidGroupSessionId(rawToSessionId);
    const reason = normalizeGroupReason(options?.reason);
    const requestId = normalizeGroupRequestId(options?.requestId);

    return this.mutex.run(async () => {
      const rawCurrent = await this.readGroup(this.runner, cleanGroupId);
      if (rawCurrent && requestId) {
        const replayed = await this.runner.query<{
          from_session_id: string;
          to_session_id: string;
        }>(
          `SELECT from_session_id, to_session_id FROM ${this.tables.sessionGroupHandoffs}
           WHERE group_id = $1 AND request_id = $2 ORDER BY created_at DESC LIMIT 1`,
          [cleanGroupId, requestId],
        );
        const row = replayed.rows[0];
        if (
          row &&
          row.to_session_id === toSessionId &&
          rawCurrent.activeSessionId === toSessionId
        ) {
          return { group: rawCurrent, changed: false, fromSessionId: row.from_session_id };
        }
      }
      const current = assertSwitchActivePreconditions(
        rawCurrent,
        cleanGroupId,
        toSessionId,
        options,
      );
      if (current.activeSessionId === toSessionId) {
        return { group: current, changed: false, fromSessionId: toSessionId };
      }
      const fromSessionId = current.activeSessionId;
      await assertNoPostgresPendingSyncIntents(
        this.runner,
        this.tables.sessionGroupSyncIntents,
        cleanGroupId,
      );
      const beforeResult = options?.beforeCommit
        ? await options.beforeCommit({ group: current, fromSessionId, toSessionId })
        : undefined;

      return this.runner.transaction(async (tx) => {
        const locked = await this.readGroup(tx, cleanGroupId, true);
        if (!locked) throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
        if (locked.revision !== current.revision || locked.activeSessionId !== fromSessionId) {
          throw new PierError(
            'session_group_conflict',
            '逻辑会话组在切换期间已被并发修改，请重试。',
            409,
            undefined,
            {
              groupId: cleanGroupId,
              activeSessionId: locked.activeSessionId,
              revision: locked.revision,
            },
          );
        }
        await assertNoPostgresPendingSyncIntents(
          tx,
          this.tables.sessionGroupSyncIntents,
          cleanGroupId,
        );
        const now = new Date().toISOString();
        const handoffId = randomUUID();
        await tx.query(
          `UPDATE ${this.tables.sessionGroups}
           SET active_session_id = $1, revision = revision + 1, updated_at = $2
           WHERE group_id = $3`,
          [toSessionId, now, cleanGroupId],
        );
        await tx.query(
          `INSERT INTO ${this.tables.sessionGroupHandoffs} (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            handoffId,
            cleanGroupId,
            fromSessionId,
            toSessionId,
            reason ?? null,
            requestId ?? null,
            now,
          ],
        );
        await this.pruneHandoffs(tx, cleanGroupId);
        const nextGroup = (await this.readGroup(tx, cleanGroupId))!;
        await insertPostgresSyncIntents(tx, this.tables.sessionGroupSyncIntents, [
          makeSwitchedIntentRecord({
            operationId: requestId ?? handoffId,
            groupId: cleanGroupId,
            fromSessionId,
            toSessionId,
            memberSessionIds: nextGroup.memberSessionIds,
            previousGroup: locked,
            nextGroup,
            reason,
            requestId,
            authorizedScopesByPlugin: beforeResult?.authorizedScopesByPlugin,
            expectedPluginIds: options?.expectedSwitchedPluginIds,
            createdAt: now,
          }),
        ]);
        return { group: nextGroup, changed: true, fromSessionId };
      });
    });
  }

  async detachMember(
    groupId: string,
    rawSessionId: string,
    options?: SessionGroupDetachStorageOptions,
  ): Promise<SessionGroupDetachStorageResult> {
    const cleanGroupId = groupId.trim();
    const sessionId = assertValidGroupSessionId(rawSessionId);
    const reason = normalizeGroupReason(options?.reason);
    const requestId = normalizeGroupRequestId(options?.requestId);

    return this.mutex.run(async () => {
      const plan = planDetachTransition(
        await this.readGroup(this.runner, cleanGroupId),
        cleanGroupId,
        sessionId,
        options,
      );
      if (plan.isDetachingActive && plan.promotedSessionId) {
        await assertNoPostgresPendingSyncIntents(
          this.runner,
          this.tables.sessionGroupSyncIntents,
          cleanGroupId,
        );
      }
      const beforeResult =
        plan.isDetachingActive && plan.promotedSessionId && options?.beforeCommit
          ? await options.beforeCommit({
              group: plan.current,
              fromSessionId: sessionId,
              toSessionId: plan.promotedSessionId,
            })
          : undefined;

      return this.runner.transaction(async (tx) => {
        // Strict lock order: readGroup(..., true) locks session_groups FIRST, then session_group_members ASC.
        const locked = await this.readGroup(tx, cleanGroupId, true);
        if (!locked) throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
        if (locked.revision !== plan.current.revision) {
          throw new PierError(
            'session_group_conflict',
            '逻辑会话组在拆出期间已被并发修改，请重试。',
            409,
            undefined,
            {
              groupId: cleanGroupId,
              activeSessionId: locked.activeSessionId,
              revision: locked.revision,
            },
          );
        }
        if (plan.isDetachingActive && plan.promotedSessionId) {
          await assertNoPostgresPendingSyncIntents(
            tx,
            this.tables.sessionGroupSyncIntents,
            cleanGroupId,
          );
        }
        const now = new Date().toISOString();
        const remainingAfter = locked.members.filter((m) => m.sessionId !== sessionId);
        const effectiveReason = reason ?? 'member_detached';
        if (remainingAfter.length <= 1) {
          await tx.query(`DELETE FROM ${this.tables.sessionGroups} WHERE group_id = $1`, [
            cleanGroupId,
          ]);
          await insertPostgresSyncIntents(
            tx,
            this.tables.sessionGroupSyncIntents,
            buildDissolveSyncIntents({
              groupId: cleanGroupId,
              removedSessionId: sessionId,
              isDetachingActive: plan.isDetachingActive,
              promotedSessionId: plan.promotedSessionId,
              previousGroup: locked,
              remainingMemberIds: remainingAfter.map((m) => m.sessionId),
              reason: effectiveReason,
              requestId,
              authorizedScopesByPlugin: beforeResult?.authorizedScopesByPlugin,
              expectedSwitchedPluginIds: options?.expectedSwitchedPluginIds,
              expectedDissolvedPluginIds: options?.expectedDissolvedPluginIds,
              createdAt: now,
            }),
          );
          return {
            dissolved: true,
            ...(plan.promotedSessionId && { promotedSessionId: plan.promotedSessionId }),
            removedSessionId: sessionId,
            previousGroup: locked,
          };
        }
        let handoffId: string | undefined;
        if (plan.isDetachingActive && plan.promotedSessionId) {
          handoffId = randomUUID();
          await tx.query(
            `UPDATE ${this.tables.sessionGroups}
             SET active_session_id = $1, revision = revision + 1, updated_at = $2
             WHERE group_id = $3`,
            [plan.promotedSessionId, now, cleanGroupId],
          );
          await tx.query(
            `INSERT INTO ${this.tables.sessionGroupHandoffs} (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              handoffId,
              cleanGroupId,
              sessionId,
              plan.promotedSessionId,
              effectiveReason,
              requestId ?? null,
              now,
            ],
          );
          await this.pruneHandoffs(tx, cleanGroupId);
        } else {
          await tx.query(
            `UPDATE ${this.tables.sessionGroups} SET revision = revision + 1, updated_at = $1 WHERE group_id = $2`,
            [now, cleanGroupId],
          );
        }
        await tx.query(
          `DELETE FROM ${this.tables.sessionGroupMembers} WHERE group_id = $1 AND session_id = $2`,
          [cleanGroupId, sessionId],
        );
        const updated = (await this.readGroup(tx, cleanGroupId))!;
        if (plan.isDetachingActive && plan.promotedSessionId) {
          await insertPostgresSyncIntents(tx, this.tables.sessionGroupSyncIntents, [
            makeSwitchedIntentRecord({
              operationId: requestId ?? handoffId,
              groupId: cleanGroupId,
              fromSessionId: sessionId,
              toSessionId: plan.promotedSessionId,
              memberSessionIds: updated.memberSessionIds,
              previousGroup: locked,
              nextGroup: updated,
              reason: effectiveReason,
              requestId,
              authorizedScopesByPlugin: beforeResult?.authorizedScopesByPlugin,
              expectedPluginIds: options?.expectedSwitchedPluginIds,
              createdAt: now,
            }),
          ]);
        }
        return {
          dissolved: false,
          group: updated,
          ...(plan.promotedSessionId && { promotedSessionId: plan.promotedSessionId }),
          removedSessionId: sessionId,
          previousGroup: locked,
        };
      });
    });
  }

  async updateTitle(groupId: string, title: string | null): Promise<SessionGroup | undefined> {
    const cleanGroupId = groupId.trim();
    const normalized = normalizeGroupTitle(title);
    return this.runner.transaction(async (tx) => {
      if (!(await this.readGroup(tx, cleanGroupId, true))) return undefined;
      await tx.query(
        `UPDATE ${this.tables.sessionGroups}
         SET title = $1, revision = revision + 1, updated_at = $2
         WHERE group_id = $3`,
        [normalized ?? null, new Date().toISOString(), cleanGroupId],
      );
      return this.readGroup(tx, cleanGroupId);
    });
  }

  async listPendingSyncIntents(groupId?: string): Promise<SessionGroupSyncIntent[]> {
    return listPostgresPendingSyncIntents(
      this.runner,
      this.tables.sessionGroupSyncIntents,
      groupId,
    );
  }

  async updateSyncIntentCompletedPlugins(
    operationId: string,
    completedPluginIds: readonly string[],
  ): Promise<void> {
    await updatePostgresSyncIntentCompletedPlugins(
      this.runner,
      this.tables.sessionGroupSyncIntents,
      operationId,
      completedPluginIds,
    );
  }

  async markSyncIntentCompleted(operationId: string): Promise<void> {
    await markPostgresSyncIntentCompleted(
      this.runner,
      this.tables.sessionGroupSyncIntents,
      operationId,
    );
  }

  async ping(): Promise<boolean> {
    return this.runner.ping();
  }

  async close(): Promise<void> {}
}
