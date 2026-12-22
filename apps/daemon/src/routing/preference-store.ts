import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import { routingPreferenceRuleSchema, type RoutingPreferenceRule } from '@ai-pier/core/routing';
import {
  computePreferenceRevision,
  isPreferenceRuleContentEqual,
  preferenceMatcherKey,
  rowToPreferenceRule,
  type DeleteRoutingPreferenceResult,
  type ListRoutingPreferencesFilter,
  type ResetRoutingPreferencesInput,
  type ResetRoutingPreferencesResult,
  type RoutingPreferenceScopeRef,
  type RoutingPreferenceSnapshot,
  type RoutingPreferenceStoreLike,
  type SetRoutingPreferenceInput,
  type SetRoutingPreferenceResult,
} from './preference-store-types.ts';

export class SqliteRoutingPreferenceStore implements RoutingPreferenceStoreLike {
  private readonly db: DatabaseSync;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const file = join(stateDir, 'routing-preferences.sqlite');
    this.db = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
    } catch {
      /* ignore chmod errors on non-POSIX filesystems */
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS routing_preferences (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        action TEXT NOT NULL,
        role TEXT,
        agent TEXT,
        provider TEXT,
        model TEXT,
        effort TEXT,
        note TEXT,
        matcher_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        previous_version INTEGER,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS routing_preferences_scope_idx
        ON routing_preferences(scope, scope_id);
      CREATE UNIQUE INDEX IF NOT EXISTS routing_preferences_matcher_idx
        ON routing_preferences(matcher_key);
      CREATE TABLE IF NOT EXISTS routing_preference_meta (
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, scope_id)
      );
    `);
  }

  private bumpScopeSeqSync(scope: string, scopeId: string, nowIso: string): number {
    const existing = this.db
      .prepare('SELECT seq FROM routing_preference_meta WHERE scope = ? AND scope_id = ?')
      .get(scope, scopeId) as { seq?: number } | undefined;
    const next = (existing?.seq ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO routing_preference_meta(scope, scope_id, seq, updated_at)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(scope, scope_id) DO UPDATE SET seq = excluded.seq, updated_at = excluded.updated_at`,
      )
      .run(scope, scopeId, next, nowIso);
    return next;
  }

  async list(filter: ListRoutingPreferencesFilter = {}): Promise<RoutingPreferenceRule[]> {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.scope) {
      clauses.push('scope = ?');
      params.push(filter.scope);
    }
    if (filter.scopeId) {
      clauses.push('scope_id = ?');
      params.push(filter.scopeId);
    }
    if (filter.scopeIds && filter.scopeIds.length > 0) {
      clauses.push(`scope_id IN (${filter.scopeIds.map(() => '?').join(',')})`);
      params.push(...filter.scopeIds);
    }
    if (filter.action) {
      clauses.push('action = ?');
      params.push(filter.action);
    }
    if (filter.role) {
      clauses.push('(role IS NULL OR role = ?)');
      params.push(filter.role);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM routing_preferences ${where} ORDER BY updated_at DESC, id ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(rowToPreferenceRule);
  }

  async get(id: string): Promise<RoutingPreferenceRule | undefined> {
    const row = this.db.prepare('SELECT * FROM routing_preferences WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToPreferenceRule(row) : undefined;
  }

  async set(input: SetRoutingPreferenceInput): Promise<SetRoutingPreferenceResult> {
    if (!input.agent && !input.provider && !input.model && !input.effort) {
      throw new PierError(
        'invalid_request',
        'Preference rule must specify at least one of agent, provider, model, or effort.',
        400,
      );
    }
    if (input.action === 'capEffort' && !input.effort) {
      throw new PierError('invalid_request', 'capEffort rule must specify effort ceiling.', 400);
    }
    const nowIso = input.nowIso ?? new Date().toISOString();
    const matcherKey = preferenceMatcherKey(input);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const byId = input.id
        ? (this.db.prepare('SELECT * FROM routing_preferences WHERE id = ?').get(input.id) as
            | Record<string, unknown>
            | undefined)
        : undefined;
      const byMatcher = this.db
        .prepare('SELECT * FROM routing_preferences WHERE matcher_key = ?')
        .get(matcherKey) as Record<string, unknown> | undefined;

      const existingRow = byId ?? byMatcher;
      if (existingRow && (!byId || !byMatcher || String(byId.id) === String(byMatcher.id))) {
        const existingRule = rowToPreferenceRule(existingRow);
        if (isPreferenceRuleContentEqual(existingRule, input)) {
          const snap = this.readSnapshotSync([
            { scope: existingRule.scope, scopeId: existingRule.scopeId },
          ]);
          this.db.exec('COMMIT');
          return { rule: existingRule, revision: snap.revision };
        }
      }

      if (byId && byMatcher && String(byId.id) !== String(byMatcher.id)) {
        this.db.prepare('DELETE FROM routing_preferences WHERE id = ?').run(String(byMatcher.id));
      }
      const id = existingRow ? String(existingRow.id) : (input.id ?? randomUUID());
      const previousVersion = existingRow ? Number(existingRow.version) : null;
      const version = previousVersion === null ? 1 : previousVersion + 1;

      const rule = routingPreferenceRuleSchema.parse({
        id,
        scope: input.scope,
        scopeId: input.scopeId,
        action: input.action,
        ...(input.role !== undefined && { role: input.role }),
        ...(input.agent !== undefined && { agent: input.agent }),
        ...(input.provider !== undefined && { provider: input.provider }),
        ...(input.model !== undefined && { model: input.model }),
        ...(input.effort !== undefined && { effort: input.effort }),
        ...(input.note !== undefined && { note: input.note }),
        version,
        previousVersion,
        updatedAt: nowIso,
        updatedBy: input.updatedBy,
      });

      this.db
        .prepare(
          `INSERT INTO routing_preferences (
            id, scope, scope_id, action, role, agent, provider, model, effort, note,
            matcher_key, version, previous_version, updated_at, updated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            scope = excluded.scope,
            scope_id = excluded.scope_id,
            action = excluded.action,
            role = excluded.role,
            agent = excluded.agent,
            provider = excluded.provider,
            model = excluded.model,
            effort = excluded.effort,
            note = excluded.note,
            matcher_key = excluded.matcher_key,
            version = excluded.version,
            previous_version = excluded.previous_version,
            updated_at = excluded.updated_at,
            updated_by = excluded.updated_by`,
        )
        .run(
          rule.id,
          rule.scope,
          rule.scopeId,
          rule.action,
          rule.role ?? null,
          rule.agent ?? null,
          rule.provider ?? null,
          rule.model ?? null,
          rule.effort ?? null,
          rule.note ?? null,
          matcherKey,
          rule.version,
          rule.previousVersion,
          rule.updatedAt,
          rule.updatedBy,
        );
      this.bumpScopeSeqSync(rule.scope, rule.scopeId, nowIso);
      const snap = this.readSnapshotSync([{ scope: rule.scope, scopeId: rule.scopeId }]);
      this.db.exec('COMMIT');
      return { rule, revision: snap.revision };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async delete(id: string): Promise<DeleteRoutingPreferenceResult | undefined> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare('SELECT * FROM routing_preferences WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      if (!existing) {
        this.db.exec('COMMIT');
        return undefined;
      }
      const rule = rowToPreferenceRule(existing);
      this.db.prepare('DELETE FROM routing_preferences WHERE id = ?').run(id);
      this.bumpScopeSeqSync(rule.scope, rule.scopeId, new Date().toISOString());
      const snap = this.readSnapshotSync([{ scope: rule.scope, scopeId: rule.scopeId }]);
      this.db.exec('COMMIT');
      return { deleted: rule, revision: snap.revision };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async reset(input: ResetRoutingPreferencesInput): Promise<ResetRoutingPreferencesResult> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const deleted = this.db
        .prepare('DELETE FROM routing_preferences WHERE scope = ? AND scope_id = ?')
        .run(input.scope, input.scopeId);
      this.bumpScopeSeqSync(input.scope, input.scopeId, nowIso);
      const snapshot = this.readSnapshotSync([{ scope: input.scope, scopeId: input.scopeId }]);
      this.db.exec('COMMIT');
      return {
        deletedCount: Number(deleted.changes ?? 0),
        scope: input.scope,
        scopeId: input.scopeId,
        revision: snapshot.revision,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private readSnapshotSync(
    scopes: readonly RoutingPreferenceScopeRef[],
  ): RoutingPreferenceSnapshot {
    if (scopes.length === 0) return { rules: [], revision: 'pref:0' };
    const seqs: Array<{ scope: string; scopeId: string; seq: number }> = [];
    const rules: RoutingPreferenceRule[] = [];
    for (const ref of scopes) {
      const meta = this.db
        .prepare('SELECT seq FROM routing_preference_meta WHERE scope = ? AND scope_id = ?')
        .get(ref.scope, ref.scopeId) as { seq?: number } | undefined;
      if (meta?.seq !== undefined) {
        seqs.push({ scope: ref.scope, scopeId: ref.scopeId, seq: Number(meta.seq) });
      }
      const rows = this.db
        .prepare(
          'SELECT * FROM routing_preferences WHERE scope = ? AND scope_id = ? ORDER BY updated_at DESC, id ASC',
        )
        .all(ref.scope, ref.scopeId) as Record<string, unknown>[];
      for (const row of rows) rules.push(rowToPreferenceRule(row));
    }
    return { rules, revision: computePreferenceRevision(seqs, rules) };
  }

  async snapshotForScopes(
    scopes: readonly RoutingPreferenceScopeRef[],
  ): Promise<RoutingPreferenceSnapshot> {
    if (scopes.length === 0) return { rules: [], revision: 'pref:0' };
    this.db.exec('BEGIN');
    try {
      const snap = this.readSnapshotSync(scopes);
      this.db.exec('COMMIT');
      return snap;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async revision(scopes: readonly RoutingPreferenceScopeRef[]): Promise<string> {
    return (await this.snapshotForScopes(scopes)).revision;
  }

  close(): void {
    this.db.close();
  }
}
