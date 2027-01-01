import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PierError, type SessionGroup, type SessionGroupCreateOrJoinInput } from '@ai-pier/core';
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
  SQLITE_SESSION_GROUPS_SCHEMA,
  assertNoSqlitePendingSyncIntents,
  ensureSqliteSyncIntentsColumns,
  executeSqliteCreateOrJoinTx,
  insertSqliteSyncIntents,
  listSqlitePendingSyncIntents,
  markSqliteSyncIntentCompleted,
  updateSqliteSyncIntentCompletedPlugins,
} from './sqlite-session-groups-intents.ts';

export class SqliteSessionGroupStorage implements SessionGroupStorage {
  private readonly dbPath: string;
  private db: DatabaseSync | undefined;
  private readonly mutex = new AsyncMutex();
  private closed = false;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.dbPath = join(stateDir, 'session-groups.sqlite');
    this.ensureOpen();
  }

  private ensureOpen(): DatabaseSync {
    if (this.closed) throw new Error('SqliteSessionGroupStorage is closed');
    if (this.db) return this.db;
    const db = new DatabaseSync(this.dbPath);
    try {
      chmodSync(this.dbPath, 0o600);
    } catch {
      /* best-effort POSIX permissions */
    }
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(SQLITE_SESSION_GROUPS_SCHEMA);
    ensureSqliteSyncIntentsColumns(db);
    this.db = db;
    return db;
  }

  async init(): Promise<void> {
    this.ensureOpen();
  }

  private runImmediate<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.ensureOpen();
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn(db);
      db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw error;
    }
  }

  private hydrateRow(db: DatabaseSync, row: StoredGroupRow): SessionGroup {
    const members = db
      .prepare(
        `SELECT session_id, group_id, joined_at, order_index
         FROM session_group_members
         WHERE group_id = ?
         ORDER BY order_index ASC, joined_at ASC, session_id ASC`,
      )
      .all(row.group_id) as unknown as StoredMemberRow[];
    const handoffs = db
      .prepare(
        `SELECT id, group_id, from_session_id, to_session_id, reason, request_id, created_at
         FROM session_group_handoffs
         WHERE group_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(row.group_id, SESSION_GROUP_MAX_HANDOFF_HISTORY) as unknown as StoredHandoffRow[];
    return hydrateSessionGroup(row, members, handoffs);
  }

  private readGroupSync(db: DatabaseSync, groupId: string): SessionGroup | undefined {
    const row = db
      .prepare(
        `SELECT group_id, title, active_session_id, revision, created_at, updated_at
         FROM session_groups WHERE group_id = ?`,
      )
      .get(groupId) as unknown as StoredGroupRow | undefined;
    return row ? this.hydrateRow(db, row) : undefined;
  }

  private pruneHandoffsSync(db: DatabaseSync, groupId: string): void {
    db.prepare(
      `DELETE FROM session_group_handoffs
       WHERE group_id = ?
         AND id NOT IN (
           SELECT id FROM session_group_handoffs
           WHERE group_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?
         )`,
    ).run(groupId, groupId, SESSION_GROUP_MAX_HANDOFF_HISTORY);
  }

  async getByGroupId(groupId: string): Promise<SessionGroup | undefined> {
    const trimmed = groupId.trim();
    return trimmed ? this.readGroupSync(this.ensureOpen(), trimmed) : undefined;
  }

  async getBySessionId(sessionId: string): Promise<SessionGroup | undefined> {
    const trimmed = sessionId.trim();
    if (!trimmed) return undefined;
    const db = this.ensureOpen();
    const row = db
      .prepare(
        `SELECT g.group_id, g.title, g.active_session_id, g.revision, g.created_at, g.updated_at
         FROM session_group_members m
         JOIN session_groups g ON g.group_id = m.group_id
         WHERE m.session_id = ?`,
      )
      .get(trimmed) as unknown as StoredGroupRow | undefined;
    return row ? this.hydrateRow(db, row) : undefined;
  }

  async list(): Promise<SessionGroup[]> {
    const db = this.ensureOpen();
    const rows = db
      .prepare(
        `SELECT group_id, title, active_session_id, revision, created_at, updated_at
         FROM session_groups ORDER BY updated_at DESC, group_id ASC`,
      )
      .all() as unknown as StoredGroupRow[];
    return rows.map((row) => this.hydrateRow(db, row));
  }

  async createOrJoin(
    input: SessionGroupCreateOrJoinInput & {
      beforeCommit?: SessionGroupBeforeCommitFn;
      expectedSwitchedPluginIds?: readonly string[];
    },
  ): Promise<SessionGroup> {
    const norm = normalizeCreateOrJoinInput(input);
    const requestId = normalizeGroupRequestId(input.requestId);
    return this.mutex.run(async () => {
      const db = this.ensureOpen();
      const existingGroupIds = new Set<string>();
      for (const sid of norm.orderedMemberIds) {
        const found = db
          .prepare('SELECT group_id FROM session_group_members WHERE session_id = ?')
          .get(sid) as { group_id: string } | undefined;
        if (found) existingGroupIds.add(found.group_id);
      }
      const targetGroupId = resolveCreateOrJoinTargetGroup(existingGroupIds, norm.requestedGroupId);
      const existingGroup = targetGroupId ? this.readGroupSync(db, targetGroupId) : undefined;
      assertCreateOrJoinAuthPreconditions(existingGroup, input);
      const prospectiveGroupId = targetGroupId ?? normalizeSessionGroupId();
      const plannedTransitions = collectCreateOrJoinTransitions(
        existingGroup,
        norm,
        prospectiveGroupId,
        new Date().toISOString(),
      );
      if (existingGroup && plannedTransitions.length > 0) {
        assertNoSqlitePendingSyncIntents(db, existingGroup.groupId);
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

      return this.runImmediate((tx) =>
        executeSqliteCreateOrJoinTx(
          tx,
          {
            readGroupSync: (dbTx, gid) => this.readGroupSync(dbTx, gid),
            pruneHandoffsSync: (dbTx, gid) => this.pruneHandoffsSync(dbTx, gid),
          },
          {
            existingGroup,
            targetGroupId,
            prospectiveGroupId,
            norm,
            requestId,
            authorizedScopesByTransition,
            expectedSwitchedPluginIds: input.expectedSwitchedPluginIds,
          },
        ),
      );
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
      const db = this.ensureOpen();
      const rawCurrent = this.readGroupSync(db, cleanGroupId);
      if (rawCurrent && requestId) {
        const replayed = db
          .prepare(
            `SELECT from_session_id, to_session_id FROM session_group_handoffs
             WHERE group_id = ? AND request_id = ? ORDER BY created_at DESC LIMIT 1`,
          )
          .get(cleanGroupId, requestId) as
          | { from_session_id: string; to_session_id: string }
          | undefined;
        if (
          replayed &&
          replayed.to_session_id === toSessionId &&
          rawCurrent.activeSessionId === toSessionId
        ) {
          return { group: rawCurrent, changed: false, fromSessionId: replayed.from_session_id };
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
      assertNoSqlitePendingSyncIntents(db, cleanGroupId);
      const beforeResult = options?.beforeCommit
        ? await options.beforeCommit({ group: current, fromSessionId, toSessionId })
        : undefined;

      const updated = this.runImmediate((tx) => {
        const locked = this.readGroupSync(tx, cleanGroupId);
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
        assertNoSqlitePendingSyncIntents(tx, cleanGroupId);
        const now = new Date().toISOString();
        const handoffId = randomUUID();
        tx.prepare(
          `UPDATE session_groups SET active_session_id = ?, revision = revision + 1, updated_at = ?
           WHERE group_id = ?`,
        ).run(toSessionId, now, cleanGroupId);
        tx.prepare(
          `INSERT INTO session_group_handoffs (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          handoffId,
          cleanGroupId,
          fromSessionId,
          toSessionId,
          reason ?? null,
          requestId ?? null,
          now,
        );
        this.pruneHandoffsSync(tx, cleanGroupId);
        const nextGroup = this.readGroupSync(tx, cleanGroupId)!;
        insertSqliteSyncIntents(tx, [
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
        return nextGroup;
      });
      return { group: updated, changed: true, fromSessionId };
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
      const db = this.ensureOpen();
      const plan = planDetachTransition(
        this.readGroupSync(db, cleanGroupId),
        cleanGroupId,
        sessionId,
        options,
      );
      if (plan.isDetachingActive && plan.promotedSessionId) {
        assertNoSqlitePendingSyncIntents(db, cleanGroupId);
      }
      const beforeResult =
        plan.isDetachingActive && plan.promotedSessionId && options?.beforeCommit
          ? await options.beforeCommit({
              group: plan.current,
              fromSessionId: sessionId,
              toSessionId: plan.promotedSessionId,
            })
          : undefined;

      return this.runImmediate((tx) => {
        const locked = this.readGroupSync(tx, cleanGroupId);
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
          assertNoSqlitePendingSyncIntents(tx, cleanGroupId);
        }
        const now = new Date().toISOString();
        const remainingAfter = locked.members.filter((m) => m.sessionId !== sessionId);
        const effectiveReason = reason ?? 'member_detached';
        if (remainingAfter.length <= 1) {
          tx.prepare('DELETE FROM session_groups WHERE group_id = ?').run(cleanGroupId);
          insertSqliteSyncIntents(
            tx,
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
          tx.prepare(
            `UPDATE session_groups SET active_session_id = ?, revision = revision + 1, updated_at = ?
             WHERE group_id = ?`,
          ).run(plan.promotedSessionId, now, cleanGroupId);
          tx.prepare(
            `INSERT INTO session_group_handoffs (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            handoffId,
            cleanGroupId,
            sessionId,
            plan.promotedSessionId,
            effectiveReason,
            requestId ?? null,
            now,
          );
          this.pruneHandoffsSync(tx, cleanGroupId);
        } else {
          tx.prepare(
            `UPDATE session_groups SET revision = revision + 1, updated_at = ? WHERE group_id = ?`,
          ).run(now, cleanGroupId);
        }
        tx.prepare('DELETE FROM session_group_members WHERE group_id = ? AND session_id = ?').run(
          cleanGroupId,
          sessionId,
        );
        const updated = this.readGroupSync(tx, cleanGroupId)!;
        if (plan.isDetachingActive && plan.promotedSessionId) {
          insertSqliteSyncIntents(tx, [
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
    return this.mutex.run(async () =>
      this.runImmediate((tx) => {
        if (!this.readGroupSync(tx, cleanGroupId)) return undefined;
        tx.prepare(
          `UPDATE session_groups SET title = ?, revision = revision + 1, updated_at = ?
           WHERE group_id = ?`,
        ).run(normalized ?? null, new Date().toISOString(), cleanGroupId);
        return this.readGroupSync(tx, cleanGroupId);
      }),
    );
  }

  async listPendingSyncIntents(groupId?: string): Promise<SessionGroupSyncIntent[]> {
    return listSqlitePendingSyncIntents(this.ensureOpen(), groupId);
  }

  async updateSyncIntentCompletedPlugins(
    operationId: string,
    completedPluginIds: readonly string[],
  ): Promise<void> {
    updateSqliteSyncIntentCompletedPlugins(this.ensureOpen(), operationId, completedPluginIds);
  }

  async markSyncIntentCompleted(operationId: string): Promise<void> {
    markSqliteSyncIntentCompleted(this.ensureOpen(), operationId);
  }

  async ping(): Promise<boolean> {
    if (this.closed) return false;
    try {
      const row = this.ensureOpen().prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db?.close();
    } finally {
      this.db = undefined;
    }
  }
}
