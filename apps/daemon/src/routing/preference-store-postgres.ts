import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { routingPreferenceRuleSchema, type RoutingPreferenceRule } from '@ai-pier/core/routing';
import {
  computePreferenceRevision,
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

function parseJsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === 'string') return JSON.parse(value) as T[];
  return [];
}

export class PostgresRoutingPreferenceStore implements RoutingPreferenceStoreLike {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly table: string;
  private readonly metaTable: string;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(db.schema)) {
      throw new Error('Invalid routing PostgreSQL schema identifier');
    }
    this.table = `"${db.schema}"."pier_routing_preferences"`;
    this.metaTable = `"${db.schema}"."pier_routing_preference_meta"`;
  }

  async init(): Promise<void> {
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS ${this.table} (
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
        matcher_key TEXT NOT NULL UNIQUE,
        version INTEGER NOT NULL,
        previous_version INTEGER,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )
    `);
    await this.db.query(
      `CREATE INDEX IF NOT EXISTS pier_routing_preferences_scope_idx ON ${this.table}(scope, scope_id)`,
    );
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS ${this.metaTable} (
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, scope_id)
      )
    `);
  }

  private async bumpScopeSeq(
    tx: PluginSqlExecutor,
    scope: string,
    scopeId: string,
    nowIso: string,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO ${this.metaTable}(scope, scope_id, seq, updated_at)
       VALUES($1, $2, 1, $3)
       ON CONFLICT(scope, scope_id) DO UPDATE
         SET seq = ${this.metaTable}.seq + 1, updated_at = excluded.updated_at`,
      [scope, scopeId, nowIso],
    );
  }

  /**
   * Single-statement CTE snapshot query: executes under one PostgreSQL MVCC
   * snapshot even under READ COMMITTED, eliminating cross-query revision tearing.
   */
  private async readSnapshotTx(
    tx: PluginSqlExecutor,
    scopes: readonly RoutingPreferenceScopeRef[],
  ): Promise<RoutingPreferenceSnapshot> {
    if (scopes.length === 0) return { rules: [], revision: 'pref:0' };
    const scopeNames = scopes.map((s) => s.scope);
    const scopeIds = scopes.map((s) => s.scopeId);
    const { rows } = await tx.query<{ meta_json: unknown; rules_json: unknown }>(
      `WITH target_scopes AS (
         SELECT DISTINCT s.scope, s.scope_id
         FROM UNNEST($1::text[], $2::text[]) AS s(scope, scope_id)
       ),
       meta_rows AS (
         SELECT m.scope, m.scope_id, m.seq
         FROM ${this.metaTable} m
         JOIN target_scopes t ON m.scope = t.scope AND m.scope_id = t.scope_id
       ),
       rule_rows AS (
         SELECT r.*
         FROM ${this.table} r
         JOIN target_scopes t ON r.scope = t.scope AND r.scope_id = t.scope_id
         ORDER BY r.updated_at DESC, r.id ASC
       )
       SELECT
         COALESCE((SELECT json_agg(row_to_json(meta_rows)) FROM meta_rows), '[]'::json) AS meta_json,
         COALESCE((SELECT json_agg(row_to_json(rule_rows)) FROM rule_rows), '[]'::json) AS rules_json`,
      [scopeNames, scopeIds],
    );
    const metaRaw = parseJsonArray<{ scope: string; scope_id: string; seq: number }>(
      rows[0]?.meta_json,
    );
    const rulesRaw = parseJsonArray<Record<string, unknown>>(rows[0]?.rules_json);
    const seqs = metaRaw.map((item) => ({
      scope: String(item.scope),
      scopeId: String(item.scope_id),
      seq: Number(item.seq),
    }));
    const rules = rulesRaw.map((row) => rowToPreferenceRule(row));
    return { rules, revision: computePreferenceRevision(seqs, rules) };
  }

  async list(filter: ListRoutingPreferencesFilter = {}): Promise<RoutingPreferenceRule[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    let index = 1;
    if (filter.scope) {
      clauses.push(`scope = $${index++}`);
      params.push(filter.scope);
    }
    if (filter.scopeId) {
      clauses.push(`scope_id = $${index++}`);
      params.push(filter.scopeId);
    }
    if (filter.scopeIds && filter.scopeIds.length > 0) {
      clauses.push(`scope_id = ANY($${index++}::text[])`);
      params.push([...filter.scopeIds]);
    }
    if (filter.action) {
      clauses.push(`action = $${index++}`);
      params.push(filter.action);
    }
    if (filter.role) {
      clauses.push(`(role IS NULL OR role = $${index++})`);
      params.push(filter.role);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const { rows } = await this.db.query(
      `SELECT * FROM ${this.table} ${where} ORDER BY updated_at DESC, id ASC`,
      params,
    );
    return rows.map((row) => rowToPreferenceRule(row));
  }

  async get(id: string): Promise<RoutingPreferenceRule | undefined> {
    const { rows } = await this.db.query(`SELECT * FROM ${this.table} WHERE id = $1`, [id]);
    return rows[0] ? rowToPreferenceRule(rows[0]) : undefined;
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
    const validated = routingPreferenceRuleSchema.parse({
      id: input.id ?? randomUUID(),
      scope: input.scope,
      scopeId: input.scopeId,
      action: input.action,
      ...(input.role !== undefined && { role: input.role }),
      ...(input.agent !== undefined && { agent: input.agent }),
      ...(input.provider !== undefined && { provider: input.provider }),
      ...(input.model !== undefined && { model: input.model }),
      ...(input.effort !== undefined && { effort: input.effort }),
      ...(input.note !== undefined && { note: input.note }),
      version: 1,
      previousVersion: null,
      updatedAt: nowIso,
      updatedBy: input.updatedBy,
    });
    const baseParams = [
      validated.id,
      validated.scope,
      validated.scopeId,
      validated.action,
      validated.role ?? null,
      validated.agent ?? null,
      validated.provider ?? null,
      validated.model ?? null,
      validated.effort ?? null,
      validated.note ?? null,
      matcherKey,
      validated.updatedAt,
      validated.updatedBy,
    ];

    return this.db.transaction(async (tx) => {
      const upsertByMatcher = async (): Promise<SetRoutingPreferenceResult> => {
        const { rows } = await tx.query<Record<string, unknown>>(
          `INSERT INTO ${this.table} (
            id, scope, scope_id, action, role, agent, provider, model, effort, note,
            matcher_key, version, previous_version, updated_at, updated_by
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, NULL, $12, $13)
          ON CONFLICT(matcher_key) DO UPDATE SET
            note = excluded.note,
            version = ${this.table}.version + 1,
            previous_version = ${this.table}.version,
            updated_at = excluded.updated_at,
            updated_by = excluded.updated_by
          WHERE (${this.table}.note IS DISTINCT FROM excluded.note)
          RETURNING *`,
          baseParams,
        );
        if (rows[0]) {
          const saved = rowToPreferenceRule(rows[0]);
          await this.bumpScopeSeq(tx, saved.scope, saved.scopeId, saved.updatedAt);
          const snap = await this.readSnapshotTx(tx, [
            { scope: saved.scope, scopeId: saved.scopeId },
          ]);
          return { rule: saved, revision: snap.revision };
        }
        const existing = (
          await tx.query<Record<string, unknown>>(
            `SELECT * FROM ${this.table} WHERE matcher_key = $1`,
            [matcherKey],
          )
        ).rows[0]!;
        const rule = rowToPreferenceRule(existing);
        const snap = await this.readSnapshotTx(tx, [{ scope: rule.scope, scopeId: rule.scopeId }]);
        return { rule, revision: snap.revision };
      };

      if (!input.id) {
        return upsertByMatcher();
      }

      // Serialize concurrent mutations targeting the same explicit id without blocking other ids.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [validated.id]);
      const byId = (
        await tx.query<{ id: string }>(`SELECT id FROM ${this.table} WHERE id = $1 FOR UPDATE`, [
          validated.id,
        ])
      ).rows[0];

      // Strict symmetry with SQLite: if explicit `id` does not yet exist, upsert atomically on
      // `matcher_key` so an existing rule with the same matcher keeps its id, preserves monotonic
      // versions, stays idempotent on identical content, and never hits unique-constraint races.
      if (!byId) {
        return upsertByMatcher();
      }

      // Updating an existing rule by its own `id`: remove any different-id row superseded by the
      // updated matcher, then atomically upsert on `id` computing version in-database.
      const replaced = await tx.query<{ scope: string; scope_id: string }>(
        `DELETE FROM ${this.table} WHERE matcher_key = $1 AND id <> $2 RETURNING scope, scope_id`,
        [matcherKey, validated.id],
      );
      const { rows } = await tx.query<Record<string, unknown>>(
        `INSERT INTO ${this.table} (
          id, scope, scope_id, action, role, agent, provider, model, effort, note,
          matcher_key, version, previous_version, updated_at, updated_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, NULL, $12, $13)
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
          version = ${this.table}.version + 1,
          previous_version = ${this.table}.version,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by
        WHERE (
          ${this.table}.scope IS DISTINCT FROM excluded.scope OR
          ${this.table}.scope_id IS DISTINCT FROM excluded.scope_id OR
          ${this.table}.action IS DISTINCT FROM excluded.action OR
          ${this.table}.role IS DISTINCT FROM excluded.role OR
          ${this.table}.agent IS DISTINCT FROM excluded.agent OR
          ${this.table}.provider IS DISTINCT FROM excluded.provider OR
          ${this.table}.model IS DISTINCT FROM excluded.model OR
          ${this.table}.effort IS DISTINCT FROM excluded.effort OR
          ${this.table}.note IS DISTINCT FROM excluded.note
        )
        RETURNING *`,
        baseParams,
      );

      for (const oldRow of replaced.rows) {
        if (oldRow.scope !== validated.scope || oldRow.scope_id !== validated.scopeId) {
          await this.bumpScopeSeq(tx, String(oldRow.scope), String(oldRow.scope_id), nowIso);
        }
      }

      if (rows[0]) {
        const saved = rowToPreferenceRule(rows[0]);
        await this.bumpScopeSeq(tx, saved.scope, saved.scopeId, saved.updatedAt);
        const snap = await this.readSnapshotTx(tx, [
          { scope: saved.scope, scopeId: saved.scopeId },
        ]);
        return { rule: saved, revision: snap.revision };
      }

      const existing = (
        await tx.query<Record<string, unknown>>(`SELECT * FROM ${this.table} WHERE id = $1`, [
          validated.id,
        ])
      ).rows[0]!;
      const rule = rowToPreferenceRule(existing);
      if (replaced.rows.length > 0) {
        await this.bumpScopeSeq(tx, rule.scope, rule.scopeId, nowIso);
      }
      const snap = await this.readSnapshotTx(tx, [{ scope: rule.scope, scopeId: rule.scopeId }]);
      return { rule, revision: snap.revision };
    });
  }

  async delete(id: string): Promise<DeleteRoutingPreferenceResult | undefined> {
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.query(`SELECT * FROM ${this.table} WHERE id = $1 FOR UPDATE`, [id]);
      const existing = rows[0];
      if (!existing) return undefined;
      const rule = rowToPreferenceRule(existing);
      await tx.query(`DELETE FROM ${this.table} WHERE id = $1`, [id]);
      await this.bumpScopeSeq(tx, rule.scope, rule.scopeId, new Date().toISOString());
      const snap = await this.readSnapshotTx(tx, [{ scope: rule.scope, scopeId: rule.scopeId }]);
      return { deleted: rule, revision: snap.revision };
    });
  }

  async reset(input: ResetRoutingPreferencesInput): Promise<ResetRoutingPreferencesResult> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.db.transaction(async (tx) => {
      const res = await tx.query(`DELETE FROM ${this.table} WHERE scope = $1 AND scope_id = $2`, [
        input.scope,
        input.scopeId,
      ]);
      await this.bumpScopeSeq(tx, input.scope, input.scopeId, nowIso);
      const snapshot = await this.readSnapshotTx(tx, [
        { scope: input.scope, scopeId: input.scopeId },
      ]);
      return {
        deletedCount: Number(res.rowCount ?? 0),
        scope: input.scope,
        scopeId: input.scopeId,
        revision: snapshot.revision,
      };
    });
  }

  async snapshotForScopes(
    scopes: readonly RoutingPreferenceScopeRef[],
  ): Promise<RoutingPreferenceSnapshot> {
    if (scopes.length === 0) return { rules: [], revision: 'pref:0' };
    return this.db.transaction((tx) => this.readSnapshotTx(tx, scopes));
  }

  async revision(scopes: readonly RoutingPreferenceScopeRef[]): Promise<string> {
    return (await this.snapshotForScopes(scopes)).revision;
  }

  close(): void {
    // The host owns the managed PostgreSQL connection.
  }
}
