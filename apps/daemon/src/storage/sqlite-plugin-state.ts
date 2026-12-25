import type { DatabaseSync } from 'node:sqlite';
import type { PluginStateRecord } from '@ai-pier/core';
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

export class SqlitePluginStateStore implements PluginStateStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_state_kv (
        principal_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (principal_id, plugin_id)
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_state_kv_principal_updated
        ON plugin_state_kv(principal_id, updated_at);
    `);
  }

  async get(principalId: string, pluginId: string): Promise<PluginStateRecord> {
    const principal = normalizePluginStatePrincipal(principalId);
    const id = normalizePluginStateId(pluginId);
    const row = this.db
      .prepare(
        `SELECT state_json, updated_at, revision
         FROM plugin_state_kv
         WHERE principal_id = ? AND plugin_id = ?`,
      )
      .get(principal, id) as
      | { state_json: string; updated_at: string; revision: number }
      | undefined;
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

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          `SELECT state_json, updated_at, revision
           FROM plugin_state_kv
           WHERE principal_id = ? AND plugin_id = ?`,
        )
        .get(principal, id) as
        | { state_json: string; updated_at: string; revision: number }
        | undefined;
      const currentRevision = existing ? Number(existing.revision) : 0;
      if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
        const currentRecord: PluginStateRecord = existing
          ? {
              state: parseStoredPluginState(existing.state_json),
              updatedAt: existing.updated_at,
              revision: currentRevision,
            }
          : { state: null, updatedAt: null, revision: 0 };
        throw createPluginStateConflictError(currentRecord);
      }
      const nextRevision = currentRevision + 1;
      this.db
        .prepare(
          `INSERT INTO plugin_state_kv (principal_id, plugin_id, state_json, updated_at, revision)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (principal_id, plugin_id)
           DO UPDATE SET
             state_json = excluded.state_json,
             updated_at = excluded.updated_at,
             revision = excluded.revision`,
        )
        .run(principal, id, json, now, nextRevision);
      this.db.exec('COMMIT');
      return {
        state: sanitized,
        updatedAt: now,
        revision: nextRevision,
      };
    } catch (error) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK');
      }
      throw error;
    }
  }
}
