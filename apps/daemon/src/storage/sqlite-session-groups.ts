import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  PierError,
  type SessionGroup,
  type SessionGroupCreateOrJoinInput,
  type SessionGroupDetachResult,
} from '@ai-pier/core';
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
    db.exec(`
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
    `);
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
      beforeCommit?: (ctx: SessionGroupBeforeCommitContext) => void | Promise<void>;
    },
  ): Promise<SessionGroup> {
    const norm = normalizeCreateOrJoinInput(input);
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
      if (
        existingGroup &&
        norm.activateSessionId &&
        norm.activateSessionId !== existingGroup.activeSessionId &&
        input.beforeCommit
      ) {
        await input.beforeCommit({
          group: existingGroup,
          fromSessionId: existingGroup.activeSessionId,
          toSessionId: norm.activateSessionId,
        });
      }

      return this.runImmediate((tx) => {
        const now = new Date().toISOString();
        if (existingGroup && targetGroupId) {
          const current = this.readGroupSync(tx, targetGroupId);
          if (!current) throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
          const existingMembers = new Set(current.memberSessionIds);
          let nextOrder = current.members.reduce((max, m) => Math.max(max, m.orderIndex), -1) + 1;
          let mutated = false;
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
            mutated = true;
          }
          const nextActive = norm.activateSessionId ?? current.activeSessionId;
          const activeChanged = nextActive !== current.activeSessionId;
          const titleChanged = norm.title !== undefined && norm.title !== current.title;
          if (mutated || activeChanged || titleChanged) {
            tx.prepare(
              `UPDATE session_groups
               SET active_session_id = ?, title = COALESCE(?, title), revision = revision + 1, updated_at = ?
               WHERE group_id = ?`,
            ).run(nextActive, norm.title ?? null, now, targetGroupId);
            if (activeChanged) {
              tx.prepare(
                `INSERT INTO session_group_handoffs (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
                 VALUES (?, ?, ?, ?, ?, NULL, ?)`,
              ).run(
                randomUUID(),
                targetGroupId,
                current.activeSessionId,
                nextActive,
                norm.reason ?? 'member_joined_active',
                now,
              );
              this.pruneHandoffsSync(tx, targetGroupId);
            }
          }
          return this.readGroupSync(tx, targetGroupId)!;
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
        if (effectiveActiveId !== norm.initialActiveId) {
          tx.prepare(
            `INSERT INTO session_group_handoffs (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?)`,
          ).run(
            randomUUID(),
            newGroupId,
            norm.initialActiveId,
            effectiveActiveId,
            norm.reason ?? 'group_created_active',
            now,
          );
        }
        return this.readGroupSync(tx, newGroupId)!;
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
      if (options?.beforeCommit) {
        await options.beforeCommit({ group: current, fromSessionId, toSessionId });
      }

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
        const now = new Date().toISOString();
        tx.prepare(
          `UPDATE session_groups SET active_session_id = ?, revision = revision + 1, updated_at = ?
           WHERE group_id = ?`,
        ).run(toSessionId, now, cleanGroupId);
        tx.prepare(
          `INSERT INTO session_group_handoffs (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          randomUUID(),
          cleanGroupId,
          fromSessionId,
          toSessionId,
          reason ?? null,
          requestId ?? null,
          now,
        );
        this.pruneHandoffsSync(tx, cleanGroupId);
        return this.readGroupSync(tx, cleanGroupId)!;
      });
      return { group: updated, changed: true, fromSessionId };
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
      const db = this.ensureOpen();
      const plan = planDetachTransition(
        this.readGroupSync(db, cleanGroupId),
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
        const now = new Date().toISOString();
        const remainingAfter = locked.members.filter((m) => m.sessionId !== sessionId);
        if (remainingAfter.length <= 1) {
          tx.prepare('DELETE FROM session_groups WHERE group_id = ?').run(cleanGroupId);
          return {
            dissolved: true,
            ...(plan.promotedSessionId && { promotedSessionId: plan.promotedSessionId }),
            removedSessionId: sessionId,
          };
        }
        if (plan.isDetachingActive && plan.promotedSessionId) {
          tx.prepare(
            `UPDATE session_groups SET active_session_id = ?, revision = revision + 1, updated_at = ?
             WHERE group_id = ?`,
          ).run(plan.promotedSessionId, now, cleanGroupId);
          tx.prepare(
            `INSERT INTO session_group_handoffs (id, group_id, from_session_id, to_session_id, reason, request_id, created_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?)`,
          ).run(
            randomUUID(),
            cleanGroupId,
            sessionId,
            plan.promotedSessionId,
            reason ?? 'member_detached',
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
        return {
          dissolved: false,
          group: this.readGroupSync(tx, cleanGroupId)!,
          ...(plan.promotedSessionId && { promotedSessionId: plan.promotedSessionId }),
          removedSessionId: sessionId,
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
