import type { PluginStateRecord } from '@ai-pier/core';
import type { PgRunner } from './postgres.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import {
  createPluginStateConflictError,
  normalizeExpectedRevision,
  normalizePluginStateId,
  normalizePluginStatePrincipal,
  parseStoredPluginState,
  validateAndSerializePluginState,
  type PluginStateSetOptions,
  type PluginStateStore,
} from './plugin-state-store.ts';

export class PostgresPluginStateStore implements PluginStateStore {
  private readonly runner: PgRunner;
  private readonly tables: PostgresTableNames;

  constructor(runner: PgRunner, tables: PostgresTableNames) {
    this.runner = runner;
    this.tables = tables;
  }

  async get(principalId: string, pluginId: string): Promise<PluginStateRecord> {
    const principal = normalizePluginStatePrincipal(principalId);
    const id = normalizePluginStateId(pluginId);
    const res = await this.runner.query<{
      state_json: string;
      updated_at: string;
      revision: number | string;
    }>(
      `SELECT state_json, updated_at, revision
       FROM ${this.tables.pluginStateKv}
       WHERE principal_id = $1 AND plugin_id = $2`,
      [principal, id],
    );
    const row = res.rows[0];
    if (!row) {
      return { state: null, updatedAt: null };
    }
    return {
      state: parseStoredPluginState(row.state_json),
      updatedAt: row.updated_at,
      revision: Number(row.revision),
    };
  }

  async set(
    principalId: string,
    pluginId: string,
    state: Record<string, unknown>,
    options?: PluginStateSetOptions,
  ): Promise<PluginStateRecord> {
    const principal = normalizePluginStatePrincipal(principalId);
    const id = normalizePluginStateId(pluginId);
    const expectedRevision = normalizeExpectedRevision(options?.expectedRevision);
    const { json, sanitized } = validateAndSerializePluginState(state);
    const now = new Date().toISOString();

    if (expectedRevision === undefined) {
      const res = await this.runner.query<{ updated_at: string; revision: number | string }>(
        `INSERT INTO ${this.tables.pluginStateKv} (principal_id, plugin_id, state_json, updated_at, revision)
         VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (principal_id, plugin_id)
         DO UPDATE SET
           state_json = EXCLUDED.state_json,
           updated_at = EXCLUDED.updated_at,
           revision = ${this.tables.pluginStateKv}.revision + 1
         RETURNING updated_at, revision`,
        [principal, id, json, now],
      );
      const row = res.rows[0];
      return {
        state: sanitized,
        updatedAt: row?.updated_at ?? now,
        revision: row ? Number(row.revision) : 1,
      };
    }

    if (expectedRevision === 0) {
      const res = await this.runner.query<{ updated_at: string; revision: number | string }>(
        `INSERT INTO ${this.tables.pluginStateKv} (principal_id, plugin_id, state_json, updated_at, revision)
         VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (principal_id, plugin_id) DO NOTHING
         RETURNING updated_at, revision`,
        [principal, id, json, now],
      );
      const row = res.rows[0];
      if (!row) {
        const current = await this.get(principal, id);
        throw createPluginStateConflictError(current);
      }
      return {
        state: sanitized,
        updatedAt: row.updated_at ?? now,
        revision: Number(row.revision),
      };
    }

    const res = await this.runner.query<{ updated_at: string; revision: number | string }>(
      `UPDATE ${this.tables.pluginStateKv}
       SET state_json = $3, updated_at = $4, revision = revision + 1
       WHERE principal_id = $1 AND plugin_id = $2 AND revision = $5
       RETURNING updated_at, revision`,
      [principal, id, json, now, expectedRevision],
    );
    const row = res.rows[0];
    if (!row) {
      const current = await this.get(principal, id);
      throw createPluginStateConflictError(current);
    }
    return {
      state: sanitized,
      updatedAt: row.updated_at ?? now,
      revision: Number(row.revision),
    };
  }
}
