import {
  canAdvanceInputBindingState,
  isValidImageAssetKey,
  PierError,
  type ControlledAssetRef,
  type InputBinding,
  type InputBindingProofKind,
  type InputBindingState,
} from '@ai-pier/core';
import type { PgRunner } from '../postgres.ts';
import { qualifiedTable, type PostgresTableNames } from '../postgres-schema.ts';
import type { SqlExecutor } from '../types.ts';
import {
  DEFAULT_LEGACY_ALIAS_TTL_MS,
  computeDurableAssetId,
  deleteControlledAssetFile,
  mapInputBindingRow,
  readControlledAssetFile,
  writeControlledAssetFile,
} from './assets.ts';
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
  InputBindingRow,
  RecordReceiptBindingInput,
  RegisterControlledAssetInput,
  RegisterLegacyAssetAliasInput,
  StageInputBindingInput,
} from './types.ts';

function isPgUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

export class PostgresInputBindingStore implements DaemonInputBindingStore {
  private readonly runner: PgRunner;
  private readonly stateDir: string;
  private readonly bindingsTable: string;
  private readonly assetsTable: string;
  private readonly aliasesTable: string;
  private initialized = false;

  constructor(runner: PgRunner, tables: Pick<PostgresTableNames, 'schema'>, stateDir: string) {
    this.runner = runner;
    this.stateDir = stateDir;
    this.bindingsTable = qualifiedTable(tables.schema, 'pier_input_bindings');
    this.assetsTable = qualifiedTable(tables.schema, 'pier_controlled_assets');
    this.aliasesTable = qualifiedTable(tables.schema, 'pier_controlled_asset_aliases');
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.runner.query(`
      CREATE TABLE IF NOT EXISTS ${this.bindingsTable} (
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
      )
    `);
    await this.runner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS pier_input_bindings_unique_native_group_idx
        ON ${this.bindingsTable}(workspace_id, source, native_session_id, native_group_id)
        WHERE native_group_id IS NOT NULL
    `);
    await this.runner.query(`
      CREATE INDEX IF NOT EXISTS pier_input_bindings_session_idx
        ON ${this.bindingsTable}(session_id, updated_at DESC)
    `);
    await this.runner.query(`
      CREATE TABLE IF NOT EXISTS ${this.assetsTable} (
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
        state TEXT NOT NULL CHECK (state IN ('staged', 'readable', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (session_id, asset_id)
      )
    `);
    await this.runner.query(`
      CREATE INDEX IF NOT EXISTS pier_controlled_assets_operation_idx
        ON ${this.assetsTable}(operation_id)
    `);
    await this.runner.query(`
      CREATE TABLE IF NOT EXISTS ${this.aliasesTable} (
        session_id TEXT NOT NULL,
        legacy_key TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, legacy_key)
      )
    `);
    await this.runner.query(`
      CREATE INDEX IF NOT EXISTS pier_controlled_asset_aliases_expires_idx
        ON ${this.aliasesTable}(expires_at)
    `);
    this.initialized = true;
  }

  private async ensureInit(): Promise<void> {
    if (!this.initialized) await this.init();
  }

  private async selectRowForUpdate(
    tx: SqlExecutor,
    operationId: string,
    ordinal: number,
  ): Promise<InputBindingRow | undefined> {
    const res = await tx.query<InputBindingRow & Record<string, unknown>>(
      `SELECT * FROM ${this.bindingsTable} WHERE operation_id = $1 AND ordinal = $2 FOR UPDATE`,
      [operationId, ordinal],
    );
    return res.rows[0];
  }

  private async assertNativeGroupFree(
    tx: SqlExecutor,
    workspaceId: string,
    source: string,
    nativeSessionId: string,
    nativeGroupId: string,
    operationId: string,
    ordinal: number,
  ): Promise<void> {
    const res = await tx.query<{ operation_id: string; ordinal: number | string }>(
      `SELECT operation_id, ordinal FROM ${this.bindingsTable}
        WHERE workspace_id = $1 AND source = $2 AND native_session_id = $3 AND native_group_id = $4`,
      [workspaceId, source, nativeSessionId, nativeGroupId],
    );
    const conflict = res.rows[0];
    if (
      conflict &&
      (conflict.operation_id !== operationId || Number(conflict.ordinal) !== ordinal)
    ) {
      throw inputBindingConflictError();
    }
  }

  private async runConflictGuarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (isPgUniqueViolation(error)) throw inputBindingConflictError();
      throw error;
    }
  }

  async stage(input: StageInputBindingInput): Promise<InputBinding> {
    await this.ensureInit();
    const workspaceId = input.workspaceId?.trim() || 'local';
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();
    const initialState: InputBindingState = input.state ?? 'submitted';
    const initialProof: InputBindingProofKind = input.proofKind ?? 'provisional';

    return this.runner.transaction(async (tx) => {
      const existingRow = await this.selectRowForUpdate(tx, input.operationId, ordinal);
      if (existingRow) {
        const next = computeStageUpdate(mapInputBindingRow(existingRow), input, initialState);
        const updated = await tx.query<InputBindingRow & Record<string, unknown>>(
          `UPDATE ${this.bindingsTable}
              SET client_message_id = $1, assets_json = $2, baseline_json = $3,
                  state = $4, revision = $5, updated_at = $6
            WHERE operation_id = $7 AND ordinal = $8
          RETURNING *`,
          [
            next.nextClientId,
            next.nextAssetsJson,
            next.nextBaselineJson,
            next.nextState,
            next.nextRevision,
            now,
            input.operationId,
            ordinal,
          ],
        );
        return mapInputBindingRow(updated.rows[0]!);
      }

      const inserted = await tx.query<InputBindingRow & Record<string, unknown>>(
        `INSERT INTO ${this.bindingsTable} (
          workspace_id, source, session_id, native_session_id, operation_id, ordinal,
          client_message_id, native_group_id, native_turn_id, native_input_ids_json,
          assets_json, baseline_json, proof_kind, state, revision, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, NULL, $8, $9, $10, $11, 1, $12, $13)
        RETURNING *`,
        [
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
        ],
      );
      return mapInputBindingRow(inserted.rows[0]!);
    });
  }

  async recordReceipt(input: RecordReceiptBindingInput): Promise<InputBinding | undefined> {
    await this.ensureInit();
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();

    return this.runner.transaction(async (tx) => {
      const row = await this.selectRowForUpdate(tx, input.operationId, ordinal);
      if (!row) return undefined;
      const existing = mapInputBindingRow(row);
      const next = computeReceiptTransition(existing, input);
      if (next.skip) return existing;
      if (next.requiresNativeGroupCheck) {
        await this.assertNativeGroupFree(
          tx,
          existing.workspaceId,
          existing.source,
          existing.nativeSessionId,
          next.requiresNativeGroupCheck,
          existing.operationId,
          existing.ordinal,
        );
      }
      const updated = await this.runConflictGuarded(() =>
        tx.query<InputBindingRow & Record<string, unknown>>(
          `UPDATE ${this.bindingsTable}
              SET client_message_id = $1, native_group_id = $2, native_turn_id = $3,
                  native_input_ids_json = $4, proof_kind = $5, state = $6,
                  revision = $7, updated_at = $8
            WHERE operation_id = $9 AND ordinal = $10
          RETURNING *`,
          [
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
          ],
        ),
      );
      return mapInputBindingRow(updated.rows[0]!);
    });
  }

  async confirmNativeBinding(input: ConfirmNativeBindingInput): Promise<InputBinding> {
    await this.ensureInit();
    const workspaceId = input.workspaceId?.trim() || 'local';
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();
    const targetState: InputBindingState = input.state ?? 'bound';

    return this.runner.transaction(async (tx) => {
      await this.assertNativeGroupFree(
        tx,
        workspaceId,
        input.source,
        input.nativeSessionId,
        input.nativeGroupId,
        input.operationId,
        ordinal,
      );
      const row = await this.selectRowForUpdate(tx, input.operationId, ordinal);
      if (!row) {
        const inserted = await this.runConflictGuarded(() =>
          tx.query<InputBindingRow & Record<string, unknown>>(
            `INSERT INTO ${this.bindingsTable} (
              workspace_id, source, session_id, native_session_id, operation_id, ordinal,
              client_message_id, native_group_id, native_turn_id, native_input_ids_json,
              assets_json, baseline_json, proof_kind, state, revision, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, $11, $12, 1, $13, $14)
            RETURNING *`,
            [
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
            ],
          ),
        );
        return mapInputBindingRow(inserted.rows[0]!);
      }

      const existing = mapInputBindingRow(row);
      const next = computeConfirmTransition(existing, input, targetState);
      if (next.skip) return existing;
      const updated = await this.runConflictGuarded(() =>
        tx.query<InputBindingRow & Record<string, unknown>>(
          `UPDATE ${this.bindingsTable}
              SET client_message_id = $1, native_group_id = $2, native_turn_id = $3,
                  native_input_ids_json = $4, proof_kind = $5, state = $6,
                  revision = $7, updated_at = $8
            WHERE operation_id = $9 AND ordinal = $10
          RETURNING *`,
          [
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
          ],
        ),
      );
      return mapInputBindingRow(updated.rows[0]!);
    });
  }

  async markUnconfirmed(input: {
    operationId: string;
    ordinal?: number;
  }): Promise<InputBinding | undefined> {
    await this.ensureInit();
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();
    return this.runner.transaction(async (tx) => {
      const row = await this.selectRowForUpdate(tx, input.operationId, ordinal);
      if (!row) return undefined;
      const existing = mapInputBindingRow(row);
      if (!canAdvanceInputBindingState(existing.state, 'unconfirmed')) return existing;
      const updated = await tx.query<InputBindingRow & Record<string, unknown>>(
        `UPDATE ${this.bindingsTable}
            SET proof_kind = $1, state = 'unconfirmed', revision = $2, updated_at = $3
          WHERE operation_id = $4 AND ordinal = $5
        RETURNING *`,
        [
          computeUnconfirmedProof(existing),
          existing.revision + 1,
          now,
          existing.operationId,
          existing.ordinal,
        ],
      );
      return mapInputBindingRow(updated.rows[0]!);
    });
  }

  async markTerminal(input: {
    operationId: string;
    ordinal?: number;
    state: 'failed' | 'cancelled';
  }): Promise<InputBinding | undefined> {
    await this.ensureInit();
    const ordinal = input.ordinal ?? 0;
    const now = new Date().toISOString();
    return this.runner.transaction(async (tx) => {
      const row = await this.selectRowForUpdate(tx, input.operationId, ordinal);
      if (!row) return undefined;
      const existing = mapInputBindingRow(row);
      if (!canAdvanceInputBindingState(existing.state, input.state)) return existing;
      const updated = await tx.query<InputBindingRow & Record<string, unknown>>(
        `UPDATE ${this.bindingsTable}
            SET state = $1, revision = $2, updated_at = $3
          WHERE operation_id = $4 AND ordinal = $5
        RETURNING *`,
        [input.state, existing.revision + 1, now, existing.operationId, existing.ordinal],
      );
      return mapInputBindingRow(updated.rows[0]!);
    });
  }

  async getByOperation(operationId: string, ordinal = 0): Promise<InputBinding | undefined> {
    await this.ensureInit();
    const res = await this.runner.query<InputBindingRow & Record<string, unknown>>(
      `SELECT * FROM ${this.bindingsTable} WHERE operation_id = $1 AND ordinal = $2`,
      [operationId, ordinal],
    );
    return res.rows[0] ? mapInputBindingRow(res.rows[0]) : undefined;
  }

  async listBySession(sessionId: string): Promise<InputBinding[]> {
    await this.ensureInit();
    const res = await this.runner.query<InputBindingRow & Record<string, unknown>>(
      `SELECT * FROM ${this.bindingsTable} WHERE session_id = $1 ORDER BY created_at ASC, ordinal ASC`,
      [sessionId],
    );
    return res.rows.map(mapInputBindingRow);
  }

  async registerAsset(input: RegisterControlledAssetInput): Promise<ControlledAssetRef> {
    await this.ensureInit();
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
    await this.runner.query(
      `INSERT INTO ${this.assetsTable} (
        asset_id, session_id, source, native_session_id, operation_id, ordinal,
        media_type, sha256, byte_length, relative_location, state, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'readable', $11, $12)
      ON CONFLICT (session_id, asset_id) DO UPDATE SET
        media_type = EXCLUDED.media_type,
        sha256 = EXCLUDED.sha256,
        byte_length = EXCLUDED.byte_length,
        relative_location = EXCLUDED.relative_location,
        state = 'readable',
        updated_at = EXCLUDED.updated_at`,
      [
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
      ],
    );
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

  async registerLegacyAssetAlias(input: RegisterLegacyAssetAliasInput): Promise<void> {
    await this.ensureInit();
    if (!isValidImageAssetKey(input.legacyKey) || !isValidImageAssetKey(input.assetId)) {
      throw new PierError('invalid_request', '图片别名键格式无效。', 400);
    }
    const nowMs = Date.now();
    const expiresAt = nowMs + Math.max(1_000, input.ttlMs ?? DEFAULT_LEGACY_ALIAS_TTL_MS);
    await this.runner.transaction(async (tx) => {
      await tx.query(`DELETE FROM ${this.aliasesTable} WHERE expires_at <= $1`, [nowMs]);
      await tx.query(
        `INSERT INTO ${this.aliasesTable} (session_id, legacy_key, asset_id, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (session_id, legacy_key) DO UPDATE SET
           asset_id = EXCLUDED.asset_id,
           expires_at = EXCLUDED.expires_at`,
        [input.sessionId, input.legacyKey, input.assetId, expiresAt, new Date(nowMs).toISOString()],
      );
    });
  }

  async resolveReadableAsset(sessionId: string, key: string): Promise<Uint8Array | undefined> {
    await this.ensureInit();
    if (!isValidImageAssetKey(key)) return undefined;
    let res = await this.runner.query<ControlledAssetRow & Record<string, unknown>>(
      `SELECT * FROM ${this.assetsTable} WHERE session_id = $1 AND asset_id = $2`,
      [sessionId, key],
    );
    let row = res.rows[0];
    if (!row) {
      const alias = await this.runner.query<{ asset_id: string }>(
        `SELECT asset_id FROM ${this.aliasesTable}
          WHERE session_id = $1 AND legacy_key = $2 AND expires_at > $3`,
        [sessionId, key, Date.now()],
      );
      const targetAssetId = alias.rows[0]?.asset_id;
      if (!targetAssetId) return undefined;
      res = await this.runner.query<ControlledAssetRow & Record<string, unknown>>(
        `SELECT * FROM ${this.assetsTable} WHERE session_id = $1 AND asset_id = $2`,
        [sessionId, targetAssetId],
      );
      row = res.rows[0];
      if (!row) return undefined;
    }
    if (row.state !== 'readable') {
      throw new PierError('image_unavailable', '图片资源尚未就绪或已失效。', 404);
    }
    return readControlledAssetFile(this.stateDir, row.relative_location, row.sha256);
  }

  async cleanupUnreferencedStagedAssets(operationId: string): Promise<number> {
    await this.ensureInit();
    const removedLocations: string[] = [];
    await this.runner.transaction(async (tx) => {
      const res = await tx.query<{
        asset_id: string;
        session_id: string;
        relative_location: string;
      }>(
        `SELECT asset_id, session_id, relative_location FROM ${this.assetsTable} WHERE operation_id = $1`,
        [operationId],
      );
      if (!res.rows.length) return;
      await tx.query(`DELETE FROM ${this.assetsTable} WHERE operation_id = $1`, [operationId]);
      for (const row of res.rows) {
        await tx.query(`DELETE FROM ${this.aliasesTable} WHERE session_id = $1 AND asset_id = $2`, [
          row.session_id,
          row.asset_id,
        ]);
        const ref = await tx.query<{ ok: number }>(
          `SELECT 1 AS ok FROM ${this.assetsTable} WHERE relative_location = $1 LIMIT 1`,
          [row.relative_location],
        );
        if (!ref.rows.length) removedLocations.push(row.relative_location);
      }
    });
    for (const loc of removedLocations) {
      deleteControlledAssetFile(this.stateDir, loc);
    }
    return removedLocations.length;
  }

  async pruneExpiredAliases(nowMs = Date.now()): Promise<number> {
    await this.ensureInit();
    const res = await this.runner.query(`DELETE FROM ${this.aliasesTable} WHERE expires_at <= $1`, [
      nowMs,
    ]);
    return res.rowCount ?? 0;
  }
}
