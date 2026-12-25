import type { DatabaseSync } from 'node:sqlite';
import type { PluginStateRecord } from '@ai-pier/core';
import {
  normalizePluginStateId,
  normalizePluginStatePrincipal,
  parseStoredPluginState,
  validateAndSerializePluginState,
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
  ): Promise<PluginStateRecord> {
    const principal = normalizePluginStatePrincipal(principalId);
    const id = normalizePluginStateId(pluginId);
    const { json, sanitized } = validateAndSerializePluginState(state);
    const now = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(`SELECT revision FROM plugin_state_kv WHERE principal_id = ? AND plugin_id = ?`)
        .get(principal, id) as { revision?: number } | undefined;
      const nextRevision = (existing?.revision ? Number(existing.revision) : 0) + 1;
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
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
