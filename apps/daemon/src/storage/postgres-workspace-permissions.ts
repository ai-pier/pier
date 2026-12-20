import { statSync } from 'node:fs';
import {
  isWorkspaceDispatchPermissionMode,
  WorkspacePermissionSettingsStore,
  type WorkspaceDispatchPermissionMode,
  type WorkspaceDispatchPermissionModeOption,
  type WorkspacePermissionSettings,
} from '../permission-defaults.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import type { SqlExecutor } from './types.ts';

// Same schema boundary as the Hub's master credential. An explicit clear is a durable decision.
const key = 'workspace:default-dispatch-permission-mode';

export class PostgresWorkspacePermissionSettings implements WorkspacePermissionSettings {
  private readonly db: SqlExecutor;
  private readonly tables: PostgresTableNames;

  constructor(db: SqlExecutor, tables: PostgresTableNames) {
    this.db = db;
    this.tables = tables;
  }

  async init(directory: string): Promise<void> {
    const shared = await this.read();
    const legacy = new WorkspacePermissionSettingsStore(directory);
    // The old file contains neither a Hub identity nor proof of authority over this schema.
    if (shared !== undefined) {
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

  private async read(): Promise<WorkspaceDispatchPermissionModeOption | undefined> {
    const { rows } = await this.db.query<{ value: unknown }>(
      `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1`,
      [key],
    );
    if (!rows.length) return undefined;
    const value = rows[0].value;
    if (value === 'unset' || isWorkspaceDispatchPermissionMode(value)) return value;
    throw new Error('Invalid PostgreSQL workspace dispatch permission default');
  }

  async getDefaultDispatchPermissionMode(): Promise<WorkspaceDispatchPermissionMode | undefined> {
    const mode = await this.read();
    return mode === 'unset' ? undefined : mode;
  }

  async setDefaultDispatchPermissionMode(mode: WorkspaceDispatchPermissionMode | null) {
    if (mode !== null && !isWorkspaceDispatchPermissionMode(mode)) {
      throw new Error('Invalid workspace dispatch permission default');
    }
    const value = mode ?? 'unset';
    const { rows } = await this.db.query<{ value: unknown }>(
      `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value RETURNING value`,
      [key, value],
    );
    if (rows[0]?.value !== value)
      throw new Error('Failed to store workspace dispatch permission default');
    return mode ?? undefined;
  }
}
