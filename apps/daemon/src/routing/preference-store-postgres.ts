import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { routingPreferenceRuleSchema, type RoutingPreferenceRule } from '@ai-pier/core/routing';
import {
  computePreferenceRevision,
  isPreferenceRuleContentEqual,
  preferenceMatcherKey,
  rowToPreferenceRule,
  type ListRoutingPreferencesFilter,
  type ResetRoutingPreferencesInput,
  type ResetRoutingPreferencesResult,
  type RoutingPreferenceScopeRef,
  type RoutingPreferenceSnapshot,
  type RoutingPreferenceStoreLike,
  type SetRoutingPreferenceInput,
} from './preference-store-types.ts';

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

  private async readSnapshotTx(
    tx: PluginSqlExecutor,
    scopes: readonly RoutingPreferenceScopeRef[],
  ): Promise<RoutingPreferenceSnapshot> {
    if (scopes.length === 0) return { rules: [], revision: 'pref:0' };
    const seqs: Array<{ scope: string; scopeId: string; seq: number }> = [];
    const rules: RoutingPreferenceRule[] = [];
    for (const ref of scopes) {
      const meta = await tx.query(
        `SELECT seq FROM ${this.metaTable} WHERE scope = $1 AND scope_id = $2`,
        [ref.scope, ref.scopeId],
      );
      if (meta.rows[0]?.seq !== undefined) {
        seqs.push({ scope: ref.scope, scopeId: ref.scopeId, seq: Number(meta.rows[0].seq) });
      }
      const res = await tx.query(
        `SELECT * FROM ${this.table} WHERE scope = $1 AND scope_id = $2 ORDER BY updated_at DESC, id ASC`,
        [ref.scope, ref.scopeId],
      );
      for (const row of res.rows) rules.push(rowToPreferenceRule(row));
    }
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

  async set(input: SetRoutingPreferenceInput): Promise<RoutingPreferenceRule> {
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
    return this.db.transaction(async (tx) => {
      // Atomic upsert on `matcher_key` when `input.id` is omitted avoids concurrent
      // check-then-insert unique-constraint races and guarantees monotonic versions.
      if (!input.id) {
        const candidateId = randomUUID();
        const candidateRule = routingPreferenceRuleSchema.parse({
          id: candidateId,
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
          [
            candidateRule.id,
            candidateRule.scope,
            candidateRule.scopeId,
            candidateRule.action,
            candidateRule.role ?? null,
            candidateRule.agent ?? null,
            candidateRule.provider ?? null,
            candidateRule.model ?? null,
            candidateRule.effort ?? null,
            candidateRule.note ?? null,
            matcherKey,
            candidateRule.updatedAt,
            candidateRule.updatedBy,
          ],
        );
        if (rows[0]) {
          const saved = rowToPreferenceRule(rows[0]);
          await this.bumpScopeSeq(tx, saved.scope, saved.scopeId, saved.updatedAt);
          return saved;
        }
        // Content was identical (WHERE skipped the update): return existing row unchanged (idempotent).
        const existing = (
          await tx.query<Record<string, unknown>>(
            `SELECT * FROM ${this.table} WHERE matcher_key = $1`,
            [matcherKey],
          )
        ).rows[0]!;
        return rowToPreferenceRule(existing);
      }

      const byId = (
        await tx.query(`SELECT * FROM ${this.table} WHERE id = $1 FOR UPDATE`, [input.id])
      ).rows[0];
      const byMatcher = (
        await tx.query(`SELECT * FROM ${this.table} WHERE matcher_key = $1 FOR UPDATE`, [
          matcherKey,
        ])
      ).rows[0];

      const existingRow = byId ?? byMatcher;
      if (existingRow && (!byId || !byMatcher || String(byId.id) === String(byMatcher.id))) {
        const existingRule = rowToPreferenceRule(existingRow);
        if (isPreferenceRuleContentEqual(existingRule, input)) {
          return existingRule;
        }
      }

      if (byId && byMatcher && String(byId.id) !== String(byMatcher.id)) {
        await tx.query(`DELETE FROM ${this.table} WHERE id = $1`, [String(byMatcher.id)]);
      }
      const id = existingRow ? String(existingRow.id) : input.id;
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

      await tx.query(
        `INSERT INTO ${this.table} (
          id, scope, scope_id, action, role, agent, provider, model, effort, note,
          matcher_key, version, previous_version, updated_at, updated_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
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
        [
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
        ],
      );
      await this.bumpScopeSeq(tx, rule.scope, rule.scopeId, nowIso);
      return rule;
    });
  }

  async delete(id: string): Promise<RoutingPreferenceRule | undefined> {
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.query(`SELECT * FROM ${this.table} WHERE id = $1 FOR UPDATE`, [id]);
      const existing = rows[0];
      if (!existing) return undefined;
      const rule = rowToPreferenceRule(existing);
      await tx.query(`DELETE FROM ${this.table} WHERE id = $1`, [id]);
      await this.bumpScopeSeq(tx, rule.scope, rule.scopeId, new Date().toISOString());
      return rule;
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
