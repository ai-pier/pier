import type { DatabaseSync } from 'node:sqlite';
import {
  canAdvanceInputBindingState,
  isValidImageAssetKey,
  PierError,
  type ControlledAssetRef,
  type InputBinding,
  type InputBindingProofKind,
  type InputBindingState,
} from '@ai-pier/core';
import {
  DEFAULT_LEGACY_ALIAS_TTL_MS,
  computeDurableAssetId,
  deleteControlledAssetFile,
  mapInputBindingRow,
  readControlledAssetFile,
  writeControlledAssetFile,
} from './assets.ts';
import {
  DEFAULT_INPUT_BINDING_MAINTENANCE_INTERVAL_MS,
  pruneSqliteInputBindingRetention,
} from './retention.ts';
import {
  computeConfirmTransition,
  computeReceiptTransition,
  computeStageUpdate,
  computeUnconfirmedProof,
  inputBindingConflictError,
} from './transitions.ts';
import type {
  ConfirmNativeBindingInput,
  ControlledAssetRow,
  DaemonInputBindingStore,
  InputBindingRetentionOptions,
  InputBindingRetentionResult,
  InputBindingRow,
  RecordReceiptBindingInput,
  RegisterControlledAssetInput,
  RegisterLegacyAssetAliasInput,
  StageInputBindingInput,
} from './types.ts';

export function initSqliteInputBindingSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS input_bindings (
      workspace_id TEXT NOT NULL DEFAULT 'local',
      source TEXT NOT NULL,
      session_id TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL DEFAULT 0,
      client_message_id TEXT,
      native_group_id TEXT,
      native_turn_id TEXT,
      native_input_ids_json TEXT,
      assets_json TEXT,
      baseline_json TEXT,
      proof_kind TEXT NOT NULL,
      state TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (operation_id, ordinal)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS input_bindings_unique_native_group
      ON input_bindings(workspace_id, source, native_session_id, native_group_id)
      WHERE native_group_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS input_bindings_session_idx
      ON input_bindings(session_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS input_bindings_updated_idx
      ON input_bindings(updated_at ASC);
    CREATE TABLE IF NOT EXISTS controlled_assets (
      asset_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL DEFAULT 0,
      media_type TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      relative_location TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('staged', 'readable', 'failed')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, asset_id)
    );
    CREATE INDEX IF NOT EXISTS controlled_assets_operation_idx
      ON controlled_assets(operation_id);
    CREATE INDEX IF NOT EXISTS controlled_assets_updated_idx
      ON controlled_assets(updated_at ASC);
    CREATE TABLE IF NOT EXISTS controlled_asset_aliases (
      session_id TEXT NOT NULL,
      legacy_key TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, legacy_key)
    );
    CREATE INDEX IF NOT EXISTS controlled_asset_aliases_expires_idx
      ON controlled_asset_aliases(expires_at);
  `);
}

function isSqliteUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes('UNIQUE constraint failed') ||
      ('errcode' in error && (error.errcode === 2067 || error.errcode === 1555)))
  );
}

export class SqliteInputBindingStore implements DaemonInputBindingStore {
  private readonly db: DatabaseSync;
  private readonly stateDir: string;
  private readonly maintenanceIntervalMs: number;
  private lastMaintenanceAtMs: number;

  constructor(
    db: DatabaseSync,
    stateDir: string,
    options: { maintenanceIntervalMs?: number } = {},
  ) {
    this.db = db;
    this.stateDir = stateDir;
    this.maintenanceIntervalMs = Math.max(
      1,
      Math.trunc(options.maintenanceIntervalMs ?? DEFAULT_INPUT_BINDING_MAINTENANCE_INTERVAL_MS),
    );
    this.lastMaintenanceAtMs = Date.now();
  }

  private maybeMaintain(nowMs = Date.now()): void {
    if (nowMs - this.lastMaintenanceAtMs < this.maintenanceIntervalMs) return;
    this.lastMaintenanceAtMs = nowMs;
    try {
      this.pruneRetention({ nowMs });
    } catch (error) {
      console.warn(
        'pier.input_binding.sqlite_maintenance_failed',
        error instanceof Error ? error.name : 'unknown',
      );
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private runConflictGuarded<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (isSqliteUniqueConstraintError(error)) throw inputBindingConflictError();
      throw error;
    }
  }

  private selectRow(operationId: string, ordinal = 0): InputBindingRow | undefined {
    return this.db
      .prepare('SELECT * FROM input_bindings WHERE operation_id=? AND ordinal=?')
      .get(operationId, ordinal) as unknown as InputBindingRow | undefined;
  }

  private assertNativeGroupFree(
    workspaceId: string,
    source: string,
    nativeSessionId: string,
    nativeGroupId: string,
    operationId: string,
    ordinal: number,
  ): void {
    const conflict = this.db
      .prepare(
        `SELECT operation_id, ordinal FROM input_bindings
         WHERE workspace_id=? AND source=? AND native_session_id=? AND native_group_id=?`,
      )
      .get(workspaceId, source, nativeSessionId, nativeGroupId) as unknown as
      | { operation_id: string; ordinal: number }
      | undefined;
    if (conflict && (conflict.operation_id !== operationId || conflict.ordinal !== ordinal)) {
      throw inputBindingConflictError();
    }
  }

  stage(input: StageInputBindingInput): InputBinding {
    const workspaceId = input.workspaceId?.trim() || 'local';
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();
    const initialState: InputBindingState = input.state ?? 'submitted';
    const initialProof: InputBindingProofKind = input.proofKind ?? 'provisional';

    const result = this.transaction(() => {
      const existingRow = this.selectRow(input.operationId, ordinal);
      if (existingRow) {
        const next = computeStageUpdate(mapInputBindingRow(existingRow), input, initialState);
        this.db
          .prepare(
            `UPDATE input_bindings
             SET client_message_id=?, assets_json=?, baseline_json=?, state=?, revision=?, updated_at=?
             WHERE operation_id=? AND ordinal=?`,
          )
          .run(
            next.nextClientId,
            next.nextAssetsJson,
            next.nextBaselineJson,
            next.nextState,
            next.nextRevision,
            now,
            input.operationId,
            ordinal,
          );
        return mapInputBindingRow(this.selectRow(input.operationId, ordinal)!);
      }

      this.db
        .prepare(
          `INSERT INTO input_bindings(
            workspace_id, source, session_id, native_session_id, operation_id, ordinal,
            client_message_id, native_group_id, native_turn_id, native_input_ids_json,
            assets_json, baseline_json, proof_kind, state, revision, created_at, updated_at
          ) VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL,?,?,?,?,1,?,?)`,
        )
        .run(
          workspaceId,
          input.source,
          input.sessionId,
          input.nativeSessionId,
          input.operationId,
          ordinal,
          input.clientMessageId ?? null,
          input.assets?.length ? JSON.stringify(input.assets) : null,
          input.baseline ? JSON.stringify(input.baseline) : null,
          initialProof,
          initialState,
          now,
          now,
        );
      return mapInputBindingRow(this.selectRow(input.operationId, ordinal)!);
    });
    this.maybeMaintain();
    return result;
  }

  recordReceipt(input: RecordReceiptBindingInput): InputBinding | undefined {
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();
    return this.transaction(() => {
      const row = this.selectRow(input.operationId, ordinal);
      if (!row) return undefined;
      const existing = mapInputBindingRow(row);
      const next = computeReceiptTransition(existing, input);
      if (next.skip) return existing;
      if (next.requiresNativeGroupCheck) {
        this.assertNativeGroupFree(
          existing.workspaceId,
          existing.source,
          existing.nativeSessionId,
          next.requiresNativeGroupCheck,
          existing.operationId,
          existing.ordinal,
        );
      }
      this.runConflictGuarded(() =>
        this.db
          .prepare(
            `UPDATE input_bindings
             SET client_message_id=?, native_group_id=?, native_turn_id=?, native_input_ids_json=?,
                 proof_kind=?, state=?, revision=?, updated_at=?
             WHERE operation_id=? AND ordinal=?`,
          )
          .run(
            next.nextClientId,
            next.nextNativeGroupId,
            next.nextTurnId,
            next.nextInputIdsJson,
            next.nextProof,
            next.nextState,
            next.nextRevision,
            now,
            existing.operationId,
            existing.ordinal,
          ),
      );
      return mapInputBindingRow(this.selectRow(existing.operationId, existing.ordinal)!);
    });
  }

  confirmNativeBinding(input: ConfirmNativeBindingInput): InputBinding {
    const workspaceId = input.workspaceId?.trim() || 'local';
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();
    const targetState: InputBindingState = input.state ?? 'bound';

    return this.transaction(() => {
      this.assertNativeGroupFree(
        workspaceId,
        input.source,
        input.nativeSessionId,
        input.nativeGroupId,
        input.operationId,
        ordinal,
      );
      const row = this.selectRow(input.operationId, ordinal);
      if (!row) {
        this.runConflictGuarded(() =>
          this.db
            .prepare(
              `INSERT INTO input_bindings(
                workspace_id, source, session_id, native_session_id, operation_id, ordinal,
                client_message_id, native_group_id, native_turn_id, native_input_ids_json,
                assets_json, baseline_json, proof_kind, state, revision, created_at, updated_at
              ) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,1,?,?)`,
            )
            .run(
              workspaceId,
              input.source,
              input.sessionId,
              input.nativeSessionId,
              input.operationId,
              ordinal,
              input.clientMessageId ?? null,
              input.nativeGroupId,
              input.nativeTurnId ?? null,
              input.nativeInputIds?.length
                ? JSON.stringify([...new Set(input.nativeInputIds)])
                : null,
              input.proofKind,
              targetState,
              now,
              now,
            ),
        );
        return mapInputBindingRow(this.selectRow(input.operationId, ordinal)!);
      }

      const existing = mapInputBindingRow(row);
      const next = computeConfirmTransition(existing, input, targetState);
      if (next.skip) return existing;
      this.runConflictGuarded(() =>
        this.db
          .prepare(
            `UPDATE input_bindings
             SET client_message_id=?, native_group_id=?, native_turn_id=?, native_input_ids_json=?,
                 proof_kind=?, state=?, revision=?, updated_at=?
             WHERE operation_id=? AND ordinal=?`,
          )
          .run(
            next.nextClientId,
            input.nativeGroupId,
            next.nextTurnId,
            next.nextInputIdsJson,
            input.proofKind,
            next.nextState,
            next.nextRevision,
            now,
            existing.operationId,
            existing.ordinal,
          ),
      );
      return mapInputBindingRow(this.selectRow(existing.operationId, existing.ordinal)!);
    });
  }

  markUnconfirmed(input: { operationId: string; ordinal?: number }): InputBinding | undefined {
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();
    return this.transaction(() => {
      const row = this.selectRow(input.operationId, ordinal);
      if (!row) return undefined;
      const existing = mapInputBindingRow(row);
      if (!canAdvanceInputBindingState(existing.state, 'unconfirmed')) return existing;
      this.db
        .prepare(
          `UPDATE input_bindings SET proof_kind=?, state='unconfirmed', revision=?, updated_at=?
           WHERE operation_id=? AND ordinal=?`,
        )
        .run(
          computeUnconfirmedProof(existing),
          existing.revision + 1,
          now,
          existing.operationId,
          existing.ordinal,
        );
      return mapInputBindingRow(this.selectRow(existing.operationId, existing.ordinal)!);
    });
  }

  markTerminal(input: {
    operationId: string;
    ordinal?: number;
    state: 'failed' | 'cancelled';
  }): InputBinding | undefined {
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();
    return this.transaction(() => {
      const row = this.selectRow(input.operationId, ordinal);
      if (!row) return undefined;
      const existing = mapInputBindingRow(row);
      if (!canAdvanceInputBindingState(existing.state, input.state)) return existing;
      this.db
        .prepare(
          `UPDATE input_bindings SET state=?, revision=?, updated_at=?
           WHERE operation_id=? AND ordinal=?`,
        )
        .run(input.state, existing.revision + 1, now, existing.operationId, existing.ordinal);
      return mapInputBindingRow(this.selectRow(existing.operationId, existing.ordinal)!);
    });
  }

  getByOperation(operationId: string, ordinal = 0): InputBinding | undefined {
    const row = this.selectRow(operationId, ordinal);
    return row ? mapInputBindingRow(row) : undefined;
  }

  listBySession(sessionId: string): InputBinding[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM input_bindings WHERE session_id=? ORDER BY created_at ASC, ordinal ASC',
      )
      .all(sessionId) as unknown as InputBindingRow[];
    return rows.map(mapInputBindingRow);
  }

  registerAsset(input: RegisterControlledAssetInput): ControlledAssetRef {
    const assetId = computeDurableAssetId({
      source: input.source,
      nativeSessionId: input.nativeSessionId,
      operationId: input.operationId,
      ordinal: input.ordinal,
      sha256: input.sha256,
    });
    const { relativeLocation, byteLength } = writeControlledAssetFile(
      this.stateDir,
      assetId,
      input.bytes,
      input.sha256,
    );
    const now = new Date().toISOString();
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO controlled_assets(
            asset_id, session_id, source, native_session_id, operation_id, ordinal,
            media_type, sha256, byte_length, relative_location, state, created_at, updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,'readable',?,?)
          ON CONFLICT(session_id, asset_id) DO UPDATE SET
            media_type=excluded.media_type,
            sha256=excluded.sha256,
            byte_length=excluded.byte_length,
            relative_location=excluded.relative_location,
            state='readable',
            updated_at=excluded.updated_at`,
        )
        .run(
          assetId,
          input.sessionId,
          input.source,
          input.nativeSessionId,
          input.operationId,
          input.ordinal,
          input.mediaType,
          input.sha256,
          byteLength,
          relativeLocation,
          now,
          now,
        );
    });
    this.maybeMaintain();
    return {
      assetId,
      ordinal: input.ordinal,
      mediaType: input.mediaType,
      sha256: input.sha256,
      byteLength,
      relativeLocation,
      state: 'readable',
    };
  }

  registerLegacyAssetAlias(input: RegisterLegacyAssetAliasInput): void {
    if (!isValidImageAssetKey(input.legacyKey) || !isValidImageAssetKey(input.assetId)) {
      throw new PierError('invalid_request', '图片别名键格式无效。', 400);
    }
    const nowMs = Date.now();
    const expiresAt = nowMs + Math.max(1_000, input.ttlMs ?? DEFAULT_LEGACY_ALIAS_TTL_MS);
    this.transaction(() => {
      this.db.prepare('DELETE FROM controlled_asset_aliases WHERE expires_at <= ?').run(nowMs);
      this.db
        .prepare(
          `INSERT INTO controlled_asset_aliases(session_id, legacy_key, asset_id, expires_at, created_at)
           VALUES(?,?,?,?,?)
           ON CONFLICT(session_id, legacy_key) DO UPDATE SET
             asset_id=excluded.asset_id,
             expires_at=excluded.expires_at`,
        )
        .run(
          input.sessionId,
          input.legacyKey,
          input.assetId,
          expiresAt,
          new Date(nowMs).toISOString(),
        );
    });
  }

  resolveReadableAsset(sessionId: string, key: string): Uint8Array | undefined {
    if (!isValidImageAssetKey(key)) return undefined;
    let row = this.db
      .prepare('SELECT * FROM controlled_assets WHERE session_id=? AND asset_id=?')
      .get(sessionId, key) as unknown as ControlledAssetRow | undefined;
    if (!row) {
      const alias = this.db
        .prepare(
          'SELECT asset_id FROM controlled_asset_aliases WHERE session_id=? AND legacy_key=? AND expires_at > ?',
        )
        .get(sessionId, key, Date.now()) as unknown as { asset_id: string } | undefined;
      if (!alias) return undefined;
      row = this.db
        .prepare('SELECT * FROM controlled_assets WHERE session_id=? AND asset_id=?')
        .get(sessionId, alias.asset_id) as unknown as ControlledAssetRow | undefined;
      if (!row) return undefined;
    }
    if (row.state !== 'readable') {
      throw new PierError('image_unavailable', '图片资源尚未就绪或已失效。', 404);
    }
    return readControlledAssetFile(this.stateDir, row.relative_location, row.sha256);
  }

  cleanupUnreferencedStagedAssets(operationId: string): number {
    const removedLocations: string[] = [];
    this.transaction(() => {
      const rows = this.db
        .prepare(
          'SELECT asset_id, session_id, relative_location FROM controlled_assets WHERE operation_id=?',
        )
        .all(operationId) as unknown as Array<{
        asset_id: string;
        session_id: string;
        relative_location: string;
      }>;
      if (!rows.length) return;
      this.db.prepare('DELETE FROM controlled_assets WHERE operation_id=?').run(operationId);
      for (const row of rows) {
        this.db
          .prepare('DELETE FROM controlled_asset_aliases WHERE session_id=? AND asset_id=?')
          .run(row.session_id, row.asset_id);
        const stillReferenced = this.db
          .prepare('SELECT 1 FROM controlled_assets WHERE relative_location=? LIMIT 1')
          .get(row.relative_location);
        if (!stillReferenced) removedLocations.push(row.relative_location);
      }
    });
    for (const loc of removedLocations) {
      deleteControlledAssetFile(this.stateDir, loc);
    }
    return removedLocations.length;
  }

  pruneExpiredAliases(nowMs = Date.now()): number {
    const result = this.db
      .prepare('DELETE FROM controlled_asset_aliases WHERE expires_at <= ?')
      .run(nowMs);
    return Number(result.changes ?? 0);
  }

  pruneRetention(options?: InputBindingRetentionOptions): InputBindingRetentionResult {
    return pruneSqliteInputBindingRetention(
      this.db,
      this.stateDir,
      (work) => this.transaction(work),
      options,
    );
  }
}
