import { statSync } from 'node:fs';
import {
  isWorkspaceDispatchPermissionMode,
  WorkspacePermissionSettingsStore,
  type WorkspaceDispatchPermissionMode,
  type WorkspaceDispatchPermissionModeOption,
  type WorkspacePermissionDefaultState,
  type WorkspacePermissionDefaultWriteResult,
  type WorkspacePermissionSettings,
} from '../permission-defaults.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import type { SqlExecutor } from './types.ts';

// Same schema boundary as the Hub's master credential. An explicit clear is a durable decision.
const key = 'workspace:default-dispatch-permission-mode';
const revisionKey = 'workspace:default-dispatch-permission-mode:revision';

function parseRevision(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export class PostgresWorkspacePermissionSettings implements WorkspacePermissionSettings {
  private readonly db: SqlExecutor;
  private readonly tables: PostgresTableNames;

  constructor(db: SqlExecutor, tables: PostgresTableNames) {
    this.db = db;
    this.tables = tables;
  }

  async init(directory: string): Promise<void> {
    const shared = await this.readRow();
    const legacy = new WorkspacePermissionSettingsStore(directory);
    // The old file contains neither a Hub identity nor proof of authority over this schema.
    if (shared.present) {
      if (statSync(legacy.file, { throwIfNoEntry: false })) {
        process.emitWarning(
          'PostgreSQL owns the workspace dispatch default. Archive the ignored workspace-settings.json after review.',
          { code: 'PIER_LEGACY_WORKSPACE_SETTINGS' },
        );
      }
      return;
    }
    if (legacy.getDefaultDispatchPermissionMode() !== undefined) {
      throw new Error(
        'Unconfirmed workspace-settings.json. Review all replicas and have a workspace admin set or unset the dispatch default via /api/workspace/permission-default on an isolated Hub with a clean state directory before serving traffic.',
      );
    }
  }

  private async readRow(): Promise<{
    present: boolean;
    option: WorkspaceDispatchPermissionModeOption | undefined;
    revision: number;
  }> {
    const { rows } = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM ${this.tables.journalSettings} WHERE key IN ($1, $2)`,
      [key, revisionKey],
    );
    let rawMode: unknown;
    let present = false;
    let rawRevision: unknown;
    for (const row of rows) {
      if (row.key === key) {
        present = true;
        rawMode = row.value;
      } else if (row.key === revisionKey) {
        rawRevision = row.value;
      }
    }
    if (!present) {
      return { present: false, option: undefined, revision: parseRevision(rawRevision) };
    }
    if (rawMode === 'unset' || isWorkspaceDispatchPermissionMode(rawMode)) {
      const revision = parseRevision(rawRevision);
      return {
        present: true,
        option: rawMode,
        revision: revision === 0 && rawMode !== 'unset' ? 1 : revision,
      };
    }
    throw new Error('Invalid PostgreSQL workspace dispatch permission default');
  }

  async getDefaultDispatchPermissionState(): Promise<WorkspacePermissionDefaultState> {
    const row = await this.readRow();
    return {
      mode: row.option === 'unset' ? undefined : row.option,
      revision: row.revision,
    };
  }

  async getDefaultDispatchPermissionMode(): Promise<WorkspaceDispatchPermissionMode | undefined> {
    const state = await this.getDefaultDispatchPermissionState();
    return state.mode;
  }

  async setDefaultDispatchPermissionModeWithRevision(
    mode: WorkspaceDispatchPermissionMode | null,
  ): Promise<WorkspacePermissionDefaultWriteResult> {
    if (mode !== null && !isWorkspaceDispatchPermissionMode(mode)) {
      throw new Error('Invalid workspace dispatch permission default');
    }
    const value = mode ?? 'unset';
    const table = this.tables.journalSettings;
    const { rows } = await this.db.query<{
      value: unknown;
      changed: boolean;
      revision: unknown;
    }>(
      `WITH prev AS (
         SELECT
           MAX(CASE WHEN key = $1 THEN value END) AS prev_mode,
           MAX(CASE WHEN key = $3 THEN value END) AS prev_rev
         FROM ${table}
         WHERE key IN ($1, $3)
       ),
       state AS (
         SELECT
           (COALESCE((SELECT prev_mode FROM prev), 'unset') IS DISTINCT FROM $2) AS changed,
           CASE
             WHEN (SELECT prev_rev FROM prev) ~ '^[0-9]+$'
              AND ((SELECT prev_rev FROM prev))::BIGINT > 0
               THEN ((SELECT prev_rev FROM prev))::BIGINT
             WHEN (SELECT prev_mode FROM prev) IS NOT NULL
              AND (SELECT prev_mode FROM prev) <> 'unset'
               THEN 1::BIGINT
             ELSE 0::BIGINT
           END AS base_rev
       ),
       upsert_mode AS (
         INSERT INTO ${table} (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
         RETURNING value
       ),
       upsert_rev AS (
         INSERT INTO ${table} (key, value)
         SELECT $3,
           CASE
             WHEN (SELECT changed FROM state)
               THEN ((SELECT base_rev FROM state) + 1)::TEXT
             ELSE (SELECT base_rev FROM state)::TEXT
           END
         ON CONFLICT (key) DO UPDATE
           SET value = CASE
             WHEN (SELECT changed FROM state)
               THEN (
                 GREATEST(
                   CASE
                     WHEN ${table}.value ~ '^[0-9]+$' THEN ${table}.value::BIGINT
                     ELSE 0::BIGINT
                   END,
                   (SELECT base_rev FROM state)
                 ) + 1
               )::TEXT
             ELSE GREATEST(
               CASE
                 WHEN ${table}.value ~ '^[0-9]+$' THEN ${table}.value::BIGINT
                 ELSE 0::BIGINT
               END,
               (SELECT base_rev FROM state)
             )::TEXT
           END
         RETURNING value
       )
       SELECT
         (SELECT value FROM upsert_mode) AS value,
         (SELECT changed FROM state) AS changed,
         (SELECT value FROM upsert_rev) AS revision`,
      [key, value, revisionKey],
    );
    const row = rows[0];
    if (!row || row.value !== value) {
      throw new Error('Failed to store workspace dispatch permission default');
    }
    return {
      mode: mode ?? undefined,
      revision: parseRevision(row.revision),
      changed: Boolean(row.changed),
    };
  }

  async setDefaultDispatchPermissionMode(mode: WorkspaceDispatchPermissionMode | null) {
    const res = await this.setDefaultDispatchPermissionModeWithRevision(mode);
    return res.mode;
  }
}
