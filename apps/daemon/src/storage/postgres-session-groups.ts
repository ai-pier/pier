import { randomUUID } from 'node:crypto';
import {
  PierError,
  type SessionGroup,
  type SessionGroupCreateOrJoinInput,
  type SessionGroupDetachResult,
} from '@ai-pier/core';
import type { PgRunner } from './postgres.ts';
import type { PostgresMigration, PostgresTableNames } from './postgres-schema.ts';
import type { SqlExecutor } from './types.ts';
import {
  AsyncMutex,
  SESSION_GROUP_MAX_HANDOFF_HISTORY,
  assertValidGroupSessionId,
  normalizeGroupTitle,
  normalizeSessionGroupId,
  type SessionGroupBeforeCommitContext,
  type SessionGroupDetachStorageOptions,
  type SessionGroupStorage,
  type SessionGroupSwitchStorageOptions,
  type SessionGroupSwitchStorageResult,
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

type PgGroupRow = StoredGroupRow & Record<string, unknown>;
type PgMemberRow = StoredMemberRow & Record<string, unknown>;
type PgHandoffRow = StoredHandoffRow & Record<string, unknown>;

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

export class PostgresSessionGroupStorage implements SessionGroupStorage {
  private readonly runner: PgRunner;
  private readonly mutex = new AsyncMutex();
  private readonly tables: Pick<
    PostgresTableNames,
    'sessionGroups' | 'sessionGroupMembers' | 'sessionGroupHandoffs'
  >;

  constructor(
    runner: PgRunner,
    tables: Pick<
      PostgresTableNames,
      'sessionGroups' | 'sessionGroupMembers' | 'sessionGroupHandoffs'
    >,
  ) {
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
    return row ? this.hydrateRow(exec, row) : undefined;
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
      beforeCommit?: (ctx: SessionGroupBeforeCommitContext) => void | Promise<void>;
    },
  ): Promise<SessionGroup> {
    const norm = normalizeCreateOrJoinInput(input);
    return this.mutex.run(async () => {
      const preExistingGroupIds = new Set<string>();
      for (const sid of norm.orderedMemberIds) {
        const res = await this.runner.query<{ group_id: string }>(
          `SELECT group_id FROM ${this.tables.sessionGroupMembers} WHERE session_id = $1`,
          [sid],
        );
        if (res.rows[0]) preExistingGroupIds.add(res.rows[0].group_id);
      }
      const preTargetGroupId = resolveCreateOrJoinTargetGroup(
        preExistingGroupIds,
        norm.requestedGroupId,
      );
      const preExistingGroup = preTargetGroupId
        ? await this.readGroup(this.runner, preTargetGroupId)
        : undefined;
      if (
        preExistingGroup &&
        norm.activateSessionId &&
        norm.activateSessionId !== preExistingGroup.activeSessionId &&
        input.beforeCommit
      ) {
        await input.beforeCommit({
          group: preExistingGroup,
          fromSessionId: preExistingGroup.activeSessionId,
          toSessionId: norm.activateSessionId,
        });
      }

      return this.runner.transaction(async (tx) => {
        const existingGroupIds = new Set<string>();
        for (const sid of norm.orderedMemberIds) {
          const res = await tx.query<{ group_id: string }>(
            `SELECT group_id FROM ${this.tables.sessionGroupMembers} WHERE session_id = $1 FOR UPDATE`,
            [sid],
          );
          if (res.rows[0]) existingGroupIds.add(res.rows[0].group_id);
        }
        const targetGroupId = resolveCreateOrJoinTargetGroup(
          existingGroupIds,
          norm.requestedGroupId,
        );
        const existingGroup = targetGroupId
          ? await this.readGroup(tx, targetGroupId, true)
          : undefined;
        const now = new Date().toISOString();

        if (existingGroup && targetGroupId) {
          const existingMembers = new Set(existingGroup.memberSessionIds);
          let nextOrder =
            existingGroup.members.reduce((max, m) => Math.max(max, m.orderIndex), -1) + 1;
          let mutated = false;
          for (const sid of norm.orderedMemberIds) {
            if (existingMembers.has(sid)) continue;
            await tx.query(
              `INSERT INTO ${this.tables.sessionGroupMembers} (session_id, group_id, joined_at, order_index)
               VALUES ($1, $2, $3, $4)`,
              [sid, targetGroupId, now, nextOrder++],
            );
            mutated = true;
          }
          const nextActive = norm.activateSessionId ?? existingGroup.activeSessionId;
          const activeChanged = nextActive !== existingGroup.activeSessionId;
          const titleChanged = norm.title !== undefined && norm.title !== existingGroup.title;
          if (mutated || activeChanged || titleChanged) {
            await tx.query(
              `UPDATE ${this.tables.sessionGroups}
               SET active_session_id = $1, title = COALESCE($2, title), revision = revision + 1, updated_at = $3
               WHERE group_id = $4`,
              [nextActive, norm.title ?? null, now, targetGroupId],
            );
            if (activeChanged) {
              await tx.query(
                `INSERT INTO ${this.tables.sessionGroupHandoffs} (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
                 VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
                [
                  randomUUID(),
                  targetGroupId,
                  existingGroup.activeSessionId,
                  nextActive,
                  norm.reason ?? 'member_joined_active',
                  now,
                ],
              );
              await this.pruneHandoffs(tx, targetGroupId);
            }
          }
          return (await this.readGroup(tx, targetGroupId))!;
        }

        if (norm.orderedMemberIds.length < 2) {
          throw new PierError(
            'invalid_request',
            '创建逻辑会话组至少需要 2 个不同的会话成员。',
            400,
          );
        }
        const newGroupId = targetGroupId ?? normalizeSessionGroupId();
        const effectiveActiveId = norm.activateSessionId ?? norm.initialActiveId;
        await tx.query(
          `INSERT INTO ${this.tables.sessionGroups} (group_id, title, active_session_id, revision, created_at, updated_at)
           VALUES ($1, $2, $3, 1, $4, $5)`,
          [newGroupId, norm.title ?? null, effectiveActiveId, now, now],
        );
        for (let orderIndex = 0; orderIndex < norm.orderedMemberIds.length; orderIndex++) {
          await tx.query(
            `INSERT INTO ${this.tables.sessionGroupMembers} (session_id, group_id, joined_at, order_index)
             VALUES ($1, $2, $3, $4)`,
            [norm.orderedMemberIds[orderIndex], newGroupId, now, orderIndex],
          );
        }
        if (effectiveActiveId !== norm.initialActiveId) {
          await tx.query(
            `INSERT INTO ${this.tables.sessionGroupHandoffs} (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
             VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
            [
              randomUUID(),
              newGroupId,
              norm.initialActiveId,
              effectiveActiveId,
              norm.reason ?? 'group_created_active',
              now,
            ],
          );
        }
        return (await this.readGroup(tx, newGroupId))!;
      });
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
      if (options?.beforeCommit) {
        await options.beforeCommit({ group: current, fromSessionId, toSessionId });
      }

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
        const now = new Date().toISOString();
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
            randomUUID(),
            cleanGroupId,
            fromSessionId,
            toSessionId,
            reason ?? null,
            requestId ?? null,
            now,
          ],
        );
        await this.pruneHandoffs(tx, cleanGroupId);
        return { group: (await this.readGroup(tx, cleanGroupId))!, changed: true, fromSessionId };
      });
    });
  }

  async detachMember(
    groupId: string,
    rawSessionId: string,
    options?: SessionGroupDetachStorageOptions,
  ): Promise<SessionGroupDetachResult> {
    const cleanGroupId = groupId.trim();
    const sessionId = assertValidGroupSessionId(rawSessionId);
    const reason = normalizeGroupReason(options?.reason);

    return this.mutex.run(async () => {
      const plan = planDetachTransition(
        await this.readGroup(this.runner, cleanGroupId),
        cleanGroupId,
        sessionId,
        options,
      );
      if (plan.isDetachingActive && plan.promotedSessionId && options?.beforeCommit) {
        await options.beforeCommit({
          group: plan.current,
          fromSessionId: sessionId,
          toSessionId: plan.promotedSessionId,
        });
      }

      return this.runner.transaction(async (tx) => {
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
        const now = new Date().toISOString();
        const remainingAfter = locked.members.filter((m) => m.sessionId !== sessionId);
        if (remainingAfter.length <= 1) {
          await tx.query(`DELETE FROM ${this.tables.sessionGroups} WHERE group_id = $1`, [
            cleanGroupId,
          ]);
          return {
            dissolved: true,
            ...(plan.promotedSessionId && { promotedSessionId: plan.promotedSessionId }),
            removedSessionId: sessionId,
          };
        }
        if (plan.isDetachingActive && plan.promotedSessionId) {
          await tx.query(
            `UPDATE ${this.tables.sessionGroups}
             SET active_session_id = $1, revision = revision + 1, updated_at = $2
             WHERE group_id = $3`,
            [plan.promotedSessionId, now, cleanGroupId],
          );
          await tx.query(
            `INSERT INTO ${this.tables.sessionGroupHandoffs} (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
             VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
            [
              randomUUID(),
              cleanGroupId,
              sessionId,
              plan.promotedSessionId,
              reason ?? 'member_detached',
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
        return {
          dissolved: false,
          group: (await this.readGroup(tx, cleanGroupId))!,
          ...(plan.promotedSessionId && { promotedSessionId: plan.promotedSessionId }),
          removedSessionId: sessionId,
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

  async ping(): Promise<boolean> {
    return this.runner.ping();
  }

  async close(): Promise<void> {}
}
