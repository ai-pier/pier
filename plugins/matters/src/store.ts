import { assertPresetVersion, parseLibrary, type PresetWrite } from './preset-store.ts';
import { migrateSettingsSqlite } from './settings-migration.ts';
import type { ProgressCommit, ProgressCheckpoint } from './store-types.ts';
import {
  loadSettlementInputsSqlite,
  settleDelegationChildInSqliteTx,
  UNASSIGN_CANCEL_DEFAULT_SUMMARY,
} from './store-delegation-settlement.ts';
import { readTopologySnapshotSqlite, type MatterTopologySnapshot } from './store-topology.ts';
import {
  intakeSQL,
  coordinatorColumns,
  coordinatorValues,
  readCoordinator,
  requireSingle,
  type CoordinatorState,
  manualOverrideSQL,
  mapIntake,
  mapRoot,
  mapRootBinding,
  requireUndoable,
  stale,
  intakeValues,
  undone,
  sqliteTables,
} from './store-intake.ts';
import type { IntakePlacement } from './store-types.ts';
import type { MatterIntakeRecord } from './model.ts';
import {
  CallbackReleases,
  callbackAfterEdit,
  claimable,
  transition,
  type CallbackBatch,
} from './callback-state.ts';
import { extractLegacyHandledRequestIds } from './rearm-meta.ts';
import {
  ensureBootstrapOpsTableSqlite,
  getBootstrapOperationSqlite,
  upsertBootstrapOperationSqlite,
} from './store-bootstrap-ops.ts';
import {
  ensureSessionGroupSyncTableSqlite,
  listPendingSessionGroupSyncsSqlite,
  markSessionGroupSyncCompletedSqlite,
  recordPendingSessionGroupSyncSqlite,
} from './store-session-group-sync.ts';
import {
  claimDelegationEscalationAlertSqlite,
  ensureEscalationAlertColumnSqlite,
  listClaimedEscalationAlertsSqlite,
  listUnalertedSystemEscalationsSqlite,
  markDelegationEscalationAlertDeliveredSqlite,
  markDelegationEscalationAlertFailedSqlite,
  releaseDelegationEscalationAlertSqlite,
  type EscalationAlertClaimResult,
} from './store-escalation-alerts.ts';
import type {
  AtomicAssignSessionResult,
  DelegationRow,
  StoredDelegationInput,
  DelegationTransitionPatch,
  MatterDelegationFilter,
  MatterHabitLearningRecord,
  SourceGroupScope,
} from './store-types.ts';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import { mergeDoneWhenOnUpdate, normalizeDoneWhenInput } from './done-when.ts';
import {
  advanceStallProgress,
  clampDelegationStallTimeoutMs,
  initialStallWatchdogState,
} from './stall-watchdog.ts';
import {
  compareMatterTimestamps,
  delegationStatuses,
  matterDefaultPermissionModes,
  matterGrantModes,
  progressMemoryKey,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionWorkStates,
  type UpdateMatterSessionIndexInput,
  matterStatuses,
  type AssignMatterSessionInput,
  type CreateMatterInput,
  type DelegationStatus,
  type EffectiveMatterMemory,
  type InheritedMemoryGroup,
  type IssueMatterGrantInput,
  type IssuedMatterGrant,
  type Matter,
  type MatterContextMode,
  type MatterDefaultPermissionMode,
  type DelegationInput,
  type MatterDelegation,
  type MatterEscalation,
  type MatterGrantMode,
  type MatterGrantSummary,
  type MatterMemoryEntry,
  type MatterSettings,
  type MatterPolicy,
  type MatterSessionBinding,
  type MatterSessionRole,
  type MatterStatus,
  type MatterWorkspaceSnapshot,
  type UpdateDelegationInput,
  type UpdateMatterInput,
  type CreateMatterMemoryInput,
  type UpsertMatterMemoryInput,
} from './model.ts';
import { requirePrivateStateDirectory } from '@ai-pier/core/local';
import {
  assertArchivable,
  memoryKeyCandidate,
  parseSettings,
  mergeSettings,
  mapDelegationInput,
  delegationInputValues,
  dispatchValues,
  type DelegationInputRow,
  mapBinding,
  mapDelegation,
  mapMatter,
  buildEscalationClaimToken,
  isSameEscalationDecision,
  parseEscalationClaimToken,
  resolveAssignSessionBinding,
  resolveEscalationDecision,
} from './store-logic.ts';
import { MATTER_FIXED_ORDER_SQL, reorderMattersSqlite } from './store-order.ts';
import {
  mutateContextPackSqlite,
  prepareCreateMatterValues,
  prepareSessionIndexUpdateValues,
  prepareUpdateMatterValues,
} from './store-context-packs.ts';
import { normalizeDeliveryReceipt } from './delivery-receipt.ts';
import { callbackAttempt } from './callback-attempt.ts';
import { handoverCoordinatorSqlite } from './store-handover.ts';
import {
  deleteMatterIfUnusedSqlite,
  type AtomicUndoDeleteGuard,
  type AtomicUndoDeleteResult,
} from './store-undo-delete.ts';
import {
  assignSessionIfEligibleSqlite,
  claimHabitLearningSqlite,
  findHabitLearningBySessionSqlite,
  findMatterBySourceGroupSqlite,
  findOrCreateMatterBySourceGroupSqlite,
  getHabitLearningSqlite,
  markHabitLearningRunningSqlite,
  settleHabitLearningSqlite,
} from './store-native-groups.ts';
import {
  claimDirectoryCallSqlite,
  countRecentPairSentCallsSqlite,
  createExternalCoordinatorSqlite,
  deleteExternalCoordinatorSqlite,
  ensureDirectoryTablesSqlite,
  getDirectoryCallByRequestIdSqlite,
  getDirectoryCallClaimSqlite,
  getExternalCoordinatorSqlite,
  listDirectoryCallsSqlite,
  listExternalCoordinatorsSqlite,
  recordDirectoryCallAndSettleClaimSqlite,
  recordDirectoryCallSqlite,
  releaseDirectoryCallClaimSqlite,
  takeoverDirectoryCallClaimSqlite,
  updateDirectoryCallClaimProgressSqlite,
  updateExternalCoordinatorSqlite,
} from './store-directory.ts';
import {
  getEventCursorSqlite,
  saveEventCursorSqlite,
  type MatterEventCursor,
} from './store-event-cursor.ts';
import {
  countActiveGlobalMemoriesSqlite,
  deleteGlobalMemorySqlite,
  ensureGlobalMemoryTablesSqlite,
  getGlobalMemoryRevisionSqlite,
  getGlobalMemorySqlite,
  getSessionGlobalMemorySyncSqlite,
  listGlobalMemoriesSqlite,
  listGlobalMemoryChangesSinceSqlite,
  listSessionGlobalMemorySyncSqlite,
  markSessionGlobalMemorySeenSqlite,
  upsertGlobalMemorySqlite,
} from './store-global-memory.ts';
import {
  ensureCompactAndAttentionIndexesSqlite,
  loadCompactDelegationsSqlite,
} from './store-compact-snapshot.ts';
import type {
  GlobalMemoryEntry,
  GlobalMemorySyncState,
  ListGlobalMemoriesFilter,
  UpsertGlobalMemoryInput,
} from './global-memory-model.ts';
import type {
  CreateExternalCoordinatorInput,
  DirectoryCallAudit,
  ExternalCoordinatorEntry,
  ListDirectoryCallsFilter,
  ListExternalCoordinatorsFilter,
  RecordDirectoryCallInput,
  UpdateExternalCoordinatorInput,
} from './directory-model.ts';
import type {
  StoreHandoverCoordinatorInput,
  StoreHandoverCoordinatorResult,
} from './handover-types.ts';

const sql = intakeSQL(sqliteTables);
export const mattersDatabase = 'matters.sqlite';

/** Pluggable memory persistence contract so external/custom memory backends can replace SQLite. */
export interface MatterMemoryStore {
  list(matterId: string): MatterMemoryEntry[];
  create?(matterId: string, input: CreateMatterMemoryInput): MatterMemoryEntry;
  upsert(matterId: string, input: UpsertMatterMemoryInput): MatterMemoryEntry;
  remove(matterId: string, key: string): boolean;
  countByMatter(): Record<string, number>;
}

const activeDelegationSet = new Set<DelegationStatus>([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

interface MatterRow {
  id: string;
  parent_id: string | null;
  title: string;
  summary: string;
  status: string;
  sort_order?: number | null;
  owner_id: string | null;
  scope_key: string | null;
  source_group_key?: string | null;
  default_max_auto_rounds: number;
  auto_wake_supervisors: number;
  default_permission_mode: string | null;
  callback_batch_window_ms?: number | null;
  default_stall_timeout_ms?: number | null;
  stall_escalation_alerts?: number | null;
  context_packs_json?: string | null;
  created_at: string;
  updated_at: string;
}

interface MatterGrantRow {
  id: string;
  matter_id: string;
  mode: string;
  subject: string | null;
  issued_by: string | null;
  expires: number;
  created_at: string;
}

interface BindingRow {
  session_id: string;
  matter_id: string;
  role: string;
  context_mode: string;
  summary: string | null;
  tags_json: string | null;
  receipt_json?: string | null;
  work_state: MatterSessionBinding['workState'];
  last_digest: string | null;
  last_reply_at: string | null;
  last_reply_preview: string | null;
  indexed_session_updated_at: string | null;
  indexed_at: string | null;
  indexed_by: string | null;
  introduced_signature: string | null;
  introduced_request_id: string | null;
  pending_hint_addon?: string | null;
  handed_over_to?: string | null;
  joined_at: string;
  updated_at: string;
}

interface MemoryRow {
  id: string;
  matter_id: string;
  key: string;
  title: string;
  content: string;
  updated_by: string | null;
  updated_at: string;
}

function clampRounds(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > matterLimits.maxAutoRounds) {
    throw new PierError(
      'invalid_request',
      `自动推进轮次上限必须是 0 到 ${matterLimits.maxAutoRounds} 的整数。`,
      400,
    );
  }
  return value;
}

function cleanRequired(value: string, label: string, maxChars: number): string {
  const trimmed = value.trim();
  if (!trimmed) throw new PierError('invalid_request', `${label}不能为空。`, 400);
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字。`, 400);
  }
  return trimmed;
}

function cleanOptional(value: string | undefined, label: string, maxChars: number): string {
  const trimmed = (value ?? '').trim();
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字。`, 400);
  }
  return trimmed;
}

function cleanDefaultPermissionMode(
  value: MatterDefaultPermissionMode | null | undefined,
  fallback?: MatterDefaultPermissionMode,
): MatterDefaultPermissionMode | undefined {
  if (value === undefined) return fallback;
  if (value === null) return undefined;
  if (!matterDefaultPermissionModes.includes(value)) {
    throw new PierError('invalid_request', '事项默认权限模式无效。', 400);
  }
  return value;
}

function cleanOptionalId(
  value: string | null | undefined,
  label: string,
  maxChars = 128,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字符。`, 400);
  }
  return trimmed;
}

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

function mapMatterGrant(row: MatterGrantRow): MatterGrantSummary {
  return {
    grantId: row.id,
    matterId: row.matter_id,
    mode: (matterGrantModes.includes(row.mode as MatterGrantMode)
      ? row.mode
      : 'read-only') as MatterGrantMode,
    ...(row.subject && { subject: row.subject }),
    ...(row.issued_by && { issuedBy: row.issued_by }),
    expiresAt: new Date(row.expires).toISOString(),
    createdAt: row.created_at,
  };
}

function mapMemory(row: MemoryRow): MatterMemoryEntry {
  return {
    id: row.id,
    matterId: row.matter_id,
    key: row.key,
    title: row.title,
    content: row.content,
    ...(row.updated_by && { updatedBy: row.updated_by }),
    updatedAt: row.updated_at,
  };
}

export class SqliteMatterMemoryStore implements MatterMemoryStore {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  list(matterId: string): MatterMemoryEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM matter_memory WHERE matter_id = ? ORDER BY updated_at DESC, key ASC')
      .all(matterId) as unknown as MemoryRow[];
    return rows.map(mapMemory);
  }

  create(matterId: string, input: CreateMatterMemoryInput): MatterMemoryEntry {
    const title = cleanRequired(input.title, '记忆标题', matterLimits.memoryTitleChars);
    const content = cleanRequired(input.content, '记忆内容', matterLimits.memoryContentChars);
    const id = randomUUID();
    const now = new Date().toISOString();

    const insert = this.db
      .prepare(`INSERT INTO matter_memory(id,matter_id,key,title,content,updated_by,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(matter_id,key) DO NOTHING RETURNING *`);
    for (let index = 1; ; index++) {
      const row = insert.get(
        id,
        matterId,
        memoryKeyCandidate(title, index),
        title,
        content,
        input.updatedBy?.trim() || null,
        now,
      ) as MemoryRow | undefined;
      if (row) return mapMemory(row);
    }
  }

  upsert(matterId: string, input: UpsertMatterMemoryInput): MatterMemoryEntry {
    const key = input.key.trim().toLowerCase();
    if (!matterMemoryKeyPattern.test(key)) {
      throw new PierError(
        'invalid_request',
        '记忆键仅支持小写字母、数字、点、横线或下划线（1-64 字符）。',
        400,
      );
    }
    const title = cleanRequired(input.title, '记忆标题', matterLimits.memoryTitleChars);
    const content = cleanRequired(input.content, '记忆内容', matterLimits.memoryContentChars);
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT id FROM matter_memory WHERE matter_id = ? AND key = ?')
      .get(matterId, key) as { id: string } | undefined;
    const id = existing?.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO matter_memory(id, matter_id, key, title, content, updated_by, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(matter_id, key) DO UPDATE SET
           title = excluded.title,
           content = excluded.content,
           progress_json = NULL,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(id, matterId, key, title, content, input.updatedBy?.trim() || null, now);
    const row = this.db
      .prepare('SELECT * FROM matter_memory WHERE matter_id = ? AND key = ?')
      .get(matterId, key) as unknown as MemoryRow;
    return mapMemory(row);
  }

  remove(matterId: string, key: string): boolean {
    const res = this.db
      .prepare('DELETE FROM matter_memory WHERE matter_id = ? AND key = ?')
      .run(matterId, key.trim().toLowerCase());
    return Number(res.changes) > 0;
  }

  countByMatter(): Record<string, number> {
    const rows = this.db
      .prepare('SELECT matter_id, COUNT(*) AS cnt FROM matter_memory GROUP BY matter_id')
      .all() as unknown as Array<{ matter_id: string; cnt: number }>;
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.matter_id] = Number(row.cnt);
    return counts;
  }
}

// SQLite cannot drop an inline UNIQUE or replace a primary key. Preserve every
// column (including older installations' column order), index and root reference.
function migrateCoordinatorKeys(db: DatabaseSync) {
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  try {
    for (const name of ['matter_sessions', 'matter_intakes']) {
      const schema = db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE tbl_name=? AND sql IS NOT NULL ORDER BY (type='table') DESC",
        )
        .all(name);
      const [table, ...indexes] = schema;
      const ddl = String(table.sql).replace(name, name + '_new');
      const next =
        name === 'matter_sessions'
          ? ddl
              .replace(/\bsession_id\s+TEXT\s+PRIMARY KEY/i, 'session_id TEXT NOT NULL')
              .replace(/\)\s*$/, ', PRIMARY KEY(session_id,matter_id))')
          : ddl.replace(/\bsession_id\s+TEXT\s+UNIQUE/i, 'session_id TEXT');
      if (next === ddl && name === 'matter_intakes') continue;
      if (next === ddl) throw new Error('Unexpected schema for ' + name);
      db.exec(next);
      db.exec(`INSERT INTO ${name}_new SELECT * FROM ${name};
        DROP TABLE ${name}; ALTER TABLE ${name}_new RENAME TO ${name};`);
      for (const index of indexes) db.exec(String(index.sql));
    }
    db.exec('ALTER TABLE matter_sessions ADD COLUMN focused INTEGER NOT NULL DEFAULT 1');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Invalid matter references');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
  }
}

export class MattersStore {
  readonly callbackReleases = new CallbackReleases();
  private readonly db: DatabaseSync;
  private readonly grantSigningKey: string;
  readonly memory: MatterMemoryStore;
  private rev = 1;

  constructor(stateDir: string, customMemoryStore?: MatterMemoryStore) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    requirePrivateStateDirectory(stateDir);
    this.db = new DatabaseSync(join(stateDir, mattersDatabase));
    this.db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS matter_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS matters (
        id TEXT PRIMARY KEY,
        parent_id TEXT REFERENCES matters(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
        sort_order INTEGER,
        owner_id TEXT,
        scope_key TEXT,
        default_max_auto_rounds INTEGER NOT NULL DEFAULT ${matterLimits.defaultMaxAutoRounds},
        auto_wake_supervisors INTEGER NOT NULL DEFAULT 1,
        default_permission_mode TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS matters_parent ON matters(parent_id);
      CREATE TABLE IF NOT EXISTS matter_grants (
        id TEXT PRIMARY KEY,
        digest TEXT UNIQUE NOT NULL,
        matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
        mode TEXT NOT NULL CHECK(mode IN ('read-only','collaborate')),
        subject TEXT,
        issued_by TEXT,
        expires INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS matter_grants_matter ON matter_grants(matter_id);
      CREATE TABLE IF NOT EXISTS matter_coordinators (${coordinatorColumns});
      CREATE TABLE IF NOT EXISTS matter_sessions (
        session_id TEXT NOT NULL, focused INTEGER NOT NULL DEFAULT 1,
        matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member','coordinator')),
        context_mode TEXT NOT NULL DEFAULT 'organize' CHECK(context_mode IN ('organize','collaborate')),
        introduced_signature TEXT,
        introduced_request_id TEXT,
        joined_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, PRIMARY KEY(session_id,matter_id)
      );
      CREATE INDEX IF NOT EXISTS matter_sessions_matter ON matter_sessions(matter_id);
      CREATE TABLE IF NOT EXISTS matter_memory (
        id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        updated_by TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE(matter_id, key)
      );
      CREATE INDEX IF NOT EXISTS matter_memory_matter ON matter_memory(matter_id);
      CREATE TABLE IF NOT EXISTS matter_delegations (
        id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
        supervisor_session_id TEXT NOT NULL,
        child_session_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        acceptance_criteria TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','reviewing','waiting-approval','needs-human','paused-by-human','completed','cancelled')),
        auto_rounds INTEGER NOT NULL DEFAULT 0,
        max_auto_rounds INTEGER NOT NULL DEFAULT ${matterLimits.defaultMaxAutoRounds},
        last_child_activity TEXT,
        last_summary TEXT,
        escalation_json TEXT,
        escalation_revision INTEGER NOT NULL DEFAULT 0,
        escalation_claim_request_id TEXT,
        pending_callback INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS matter_delegations_matter ON matter_delegations(matter_id);
      CREATE INDEX IF NOT EXISTS matter_delegations_supervisor ON matter_delegations(supervisor_session_id);
      CREATE INDEX IF NOT EXISTS matter_delegations_child ON matter_delegations(child_session_id);
      CREATE TABLE IF NOT EXISTS matter_project_roots (
        matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
        root_key TEXT NOT NULL, display_path TEXT NOT NULL, added_at TEXT NOT NULL,
        added_by_request_id TEXT, PRIMARY KEY(matter_id, root_key)
      );
      CREATE INDEX IF NOT EXISTS matter_root_lookup ON matter_project_roots(root_key);
      CREATE TABLE IF NOT EXISTS matter_intakes (
        request_id TEXT PRIMARY KEY, session_id TEXT, cwd TEXT NOT NULL, root_key TEXT, initial_role_version TEXT,
        decision TEXT, pending_json TEXT, target_matter_id TEXT, duplicate_session_id TEXT,
        created_matter_id TEXT, created_title TEXT, created_summary TEXT, suggestion_json TEXT, suggestion_shown_at TEXT,
        suggestion_dismissed_at TEXT, undone_at TEXT, locked_standalone INTEGER NOT NULL DEFAULT 0,
        input_rev INTEGER NOT NULL DEFAULT 0, manual_override INTEGER NOT NULL DEFAULT 0,
        pending_wakeup_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS matter_intake_roots (
        request_id TEXT NOT NULL REFERENCES matter_intakes(request_id) ON DELETE CASCADE,
        matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
        root_key TEXT NOT NULL, PRIMARY KEY(request_id, matter_id, root_key)
      );
      CREATE INDEX IF NOT EXISTS matter_intake_created ON matter_intakes(created_matter_id);
      CREATE INDEX IF NOT EXISTS matter_intake_refs ON matter_intake_roots(matter_id,root_key);
      CREATE INDEX IF NOT EXISTS matter_intake_active ON matter_intakes(updated_at)
        WHERE NOT manual_override AND undone_at IS NULL AND decision IS NOT NULL;
      CREATE TABLE IF NOT EXISTS matter_delegation_inputs (
        delegation_id TEXT NOT NULL REFERENCES matter_delegations(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL, state TEXT NOT NULL, delivery TEXT, turn_id TEXT,
        queued_id TEXT, client_message_id TEXT, text_preview TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY(delegation_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS matter_delegation_handled_requests (
        delegation_id TEXT NOT NULL REFERENCES matter_delegations(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        handled_at TEXT NOT NULL,
        PRIMARY KEY(delegation_id, request_id)
      );`);
    // Safe idempotent migration for pre-existing matters.sqlite databases.
    const intakeCols = this.db.prepare("PRAGMA table_info('matter_intakes')").all();
    if (!intakeCols.some((c) => c.name === 'initial_role_version'))
      this.db.exec('ALTER TABLE matter_intakes ADD COLUMN initial_role_version TEXT');
    if (!intakeCols.some((c) => c.name === 'created_summary')) {
      this.db.exec('ALTER TABLE matter_intakes ADD COLUMN created_summary TEXT');
    }
    const matterCols = new Set(
      (this.db.prepare("PRAGMA table_info('matters')").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!matterCols.has('default_permission_mode')) {
      this.db.exec('ALTER TABLE matters ADD COLUMN default_permission_mode TEXT');
    }
    if (!matterCols.has('owner_id')) {
      this.db.exec('ALTER TABLE matters ADD COLUMN owner_id TEXT');
    }
    if (!matterCols.has('scope_key')) {
      this.db.exec('ALTER TABLE matters ADD COLUMN scope_key TEXT');
    }
    if (!matterCols.has('callback_batch_window_ms')) {
      this.db.exec(
        'ALTER TABLE matters ADD COLUMN callback_batch_window_ms INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!matterCols.has('default_stall_timeout_ms')) {
      this.db.exec(
        'ALTER TABLE matters ADD COLUMN default_stall_timeout_ms INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!matterCols.has('stall_escalation_alerts')) {
      this.db.exec('ALTER TABLE matters ADD COLUMN stall_escalation_alerts INTEGER');
    }
    if (!matterCols.has('context_packs_json')) {
      this.db.exec('ALTER TABLE matters ADD COLUMN context_packs_json TEXT');
    }
    if (!matterCols.has('source_group_key')) {
      this.db.exec('ALTER TABLE matters ADD COLUMN source_group_key TEXT');
    }
    if (!matterCols.has('sort_order')) {
      this.db.exec('ALTER TABLE matters ADD COLUMN sort_order INTEGER');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS matters_owner ON matters(owner_id)');
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS matters_source_group_key ON matters(source_group_key)',
    );
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS matters_source_group_scoped_uniq
       ON matters(COALESCE(owner_id, ''), COALESCE(scope_key, ''), source_group_key)
       WHERE source_group_key IS NOT NULL`,
    );
    this.db.exec(`CREATE TABLE IF NOT EXISTS matter_habit_learning (
      matter_id TEXT PRIMARY KEY REFERENCES matters(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL,
      session_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('starting','running','completed','failed')),
      error_message TEXT,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    ensureDirectoryTablesSqlite(this.db);
    ensureGlobalMemoryTablesSqlite(this.db);
    ensureBootstrapOpsTableSqlite(this.db);
    ensureSessionGroupSyncTableSqlite(this.db);
    this.db
      .prepare('INSERT OR IGNORE INTO matter_settings(key, value) VALUES (?, ?)')
      .run('grant_signing_key', randomBytes(32).toString('base64url'));
    this.grantSigningKey = String(
      this.db.prepare('SELECT value FROM matter_settings WHERE key = ?').get('grant_signing_key')!
        .value,
    );
    const bindingCols = new Set(
      (
        this.db.prepare("PRAGMA table_info('matter_sessions')").all() as Array<{ name: string }>
      ).map((c) => c.name),
    );
    const columns = {
      introduced_signature: 'TEXT',
      introduced_request_id: 'TEXT',
      pending_hint_addon: 'TEXT',
      summary: 'TEXT',
      tags_json: 'TEXT',
      work_state:
        "TEXT NOT NULL DEFAULT 'active' CHECK(work_state IN ('active','done','archived'))",
      last_digest: 'TEXT',
      last_reply_at: 'TEXT',
      last_reply_preview: 'TEXT',
      indexed_session_updated_at: 'TEXT',
      indexed_at: 'TEXT',
      indexed_by: 'TEXT',
      handed_over_to: 'TEXT',
      receipt_json: 'TEXT',
    };
    for (const [name, type] of Object.entries(columns)) {
      if (!bindingCols.has(name))
        this.db.exec(`ALTER TABLE matter_sessions ADD COLUMN ${name} ${type}`);
    }
    if (!bindingCols.has('focused')) migrateCoordinatorKeys(this.db);
    this.db
      .exec(`CREATE UNIQUE INDEX IF NOT EXISTS matter_session_focus ON matter_sessions(session_id) WHERE focused;
      CREATE INDEX IF NOT EXISTS matter_coordinator_claim ON matter_coordinators(claim_id) WHERE claim_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS matter_intakes_session ON matter_intakes(session_id,created_at DESC)`);
    this.db
      .prepare(
        `UPDATE matter_sessions
           SET work_state = 'active', updated_at = ?
         WHERE role = 'coordinator' AND work_state = 'done'`,
      )
      .run(new Date().toISOString());
    const delegationCols = new Set(
      (
        this.db.prepare("PRAGMA table_info('matter_delegations')").all() as Array<{ name: string }>
      ).map((c) => c.name),
    );
    if (!delegationCols.has('escalation_revision')) {
      this.db.exec(
        'ALTER TABLE matter_delegations ADD COLUMN escalation_revision INTEGER NOT NULL DEFAULT 0',
      );
      this.db.exec(
        `UPDATE matter_delegations SET escalation_revision = 1
          WHERE escalation_revision = 0 AND (status = 'needs-human' OR escalation_json IS NOT NULL)`,
      );
    }
    if (!delegationCols.has('escalation_claim_request_id')) {
      this.db.exec('ALTER TABLE matter_delegations ADD COLUMN escalation_claim_request_id TEXT');
    }
    ensureEscalationAlertColumnSqlite(this.db);
    if (!delegationCols.has('receipt_json')) {
      this.db.exec('ALTER TABLE matter_delegations ADD COLUMN receipt_json TEXT');
    }
    if (!delegationCols.has('pending_since')) {
      this.db.exec('ALTER TABLE matter_delegations ADD COLUMN pending_since TEXT');
    }
    if (!delegationCols.has('done_when_json')) {
      this.db.exec('ALTER TABLE matter_delegations ADD COLUMN done_when_json TEXT');
    }
    if (!delegationCols.has('stall_timeout_ms')) {
      this.db.exec('ALTER TABLE matter_delegations ADD COLUMN stall_timeout_ms INTEGER');
    }
    if (!delegationCols.has('stall_watchdog_json')) {
      this.db.exec('ALTER TABLE matter_delegations ADD COLUMN stall_watchdog_json TEXT');
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS matter_delegations_active ON matter_delegations(status) WHERE status = 'active'`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS matter_delegations_matter_child_open
         ON matter_delegations(matter_id, child_session_id)
         WHERE status NOT IN ('completed', 'cancelled')`,
    );
    this.db.exec('DROP INDEX IF EXISTS matter_delegations_matter_child_terminal');
    this.db.exec('DROP INDEX IF EXISTS matter_delegations_matter_child_terminal_epoch');
    this.db.exec('DROP INDEX IF EXISTS matter_delegations_matter_child_terminal_epoch_v2');
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS matter_delegations_matter_child_terminal_epoch_v3
         ON matter_delegations(
           matter_id,
           child_session_id,
           unixepoch(
             COALESCE(
               NULLIF(trim(completed_at, char(32, 9, 10, 13)), ''),
               trim(updated_at, char(32, 9, 10, 13))
             ),
             'subsec'
           ) DESC,
           unixepoch(trim(updated_at, char(32, 9, 10, 13)), 'subsec') DESC,
           unixepoch(trim(created_at, char(32, 9, 10, 13)), 'subsec') DESC,
           id ASC
         )
         WHERE status IN ('completed', 'cancelled')`,
    );
    this.db.exec(
      `UPDATE matter_delegations SET pending_since = updated_at
        WHERE pending_callback = 1 AND pending_since IS NULL`,
    );
    // Idempotent backfill for databases that already had escalation_revision but were
    // migrated by the narrower historical statement (escalation_json IS NOT NULL only),
    // which left bare needs-human rows (e.g. direct matter_delegate status transitions) at revision 0.
    this.db.exec(
      `UPDATE matter_delegations SET escalation_revision = 1
        WHERE escalation_revision = 0 AND status = 'needs-human'`,
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      migrateSettingsSqlite(this.db);
      const columns = this.db.prepare("PRAGMA table_info('matter_delegations')").all();
      for (const [name, type] of Object.entries({
        dispatch_mode: "TEXT NOT NULL DEFAULT 'work'",
        cwd: 'TEXT',
        device_id: 'TEXT',
        target_delegation_id: 'TEXT',
        worktree_managed: 'INTEGER NOT NULL DEFAULT 0',
        worktree_path: 'TEXT',
        worktree_branch: 'TEXT',
        worktree_repo_root: 'TEXT',
        worktree_base_branch: 'TEXT',
        worktree_base_commit: 'TEXT',
        input_rev: 'INTEGER NOT NULL DEFAULT 1',
        close_reason: 'TEXT',
        rearm_meta_json: 'TEXT',
      })) {
        if (!columns.some((c) => c.name === name))
          this.db.exec(`ALTER TABLE matter_delegations ADD COLUMN ${name} ${type}`);
      }
      if (!columns.some((c) => c.name === 'callback_revision')) {
        this.db
          .exec(`ALTER TABLE matter_delegations ADD COLUMN callback_revision INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE matter_delegations ADD COLUMN callback_json TEXT;
          CREATE INDEX matter_callbacks ON matter_delegations(supervisor_session_id)
          WHERE status IN ('reviewing','waiting-approval') AND (pending_callback = 1 OR callback_json IS NOT NULL);`);
      }
      // Idempotently backfill legacy `rearm_meta_json.handledRequestIds` into the durable table.
      const legacyRearmRows = this.db
        .prepare(
          'SELECT id, rearm_meta_json FROM matter_delegations WHERE rearm_meta_json IS NOT NULL',
        )
        .all() as Array<{ id: string; rearm_meta_json: string }>;
      if (legacyRearmRows.length) {
        const nowIso = new Date().toISOString();
        const backfillStmt = this.db.prepare(
          `INSERT INTO matter_delegation_handled_requests (delegation_id, request_id, handled_at)
           VALUES (?, ?, ?)
           ON CONFLICT(delegation_id, request_id) DO NOTHING`,
        );
        for (const row of legacyRearmRows) {
          for (const reqId of extractLegacyHandledRequestIds(row.rearm_meta_json)) {
            backfillStmt.run(row.id, reqId, nowIso);
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    ensureCompactAndAttentionIndexesSqlite(this.db);
    if (
      !this.db
        .prepare("SELECT 1 FROM pragma_table_info('matter_memory') WHERE name='progress_json'")
        .get()
    ) {
      this.db.exec('ALTER TABLE matter_memory ADD COLUMN progress_json TEXT');
    }
    this.memory = customMemoryStore ?? new SqliteMatterMemoryStore(this.db);
  }

  get revision(): number {
    return this.rev;
  }

  private touch(): number {
    this.rev += 1;
    return this.rev;
  }

  close() {
    this.db.close();
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      this.db.exec('COMMIT');
      this.touch();
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listIntakeMembers(matterId: string) {
    const rows = this.db.prepare(sql.members).all({ $1: matterId }) as unknown as BindingRow[];
    return rows.map(mapBinding);
  }
  listProjectRoots(matterId: string) {
    return this.db.prepare(sql.roots).all({ $1: matterId }).map(mapRoot);
  }
  listRootBindingsByRootKey(rootKey: string) {
    return this.db.prepare(sql.bindings).all({ $1: rootKey }).map(mapRootBinding);
  }
  private putRoot(matterId: string, rootKey: string, displayPath: string, requestId?: string) {
    const row = this.db.prepare(sql.addRoot).get({
      $1: matterId,
      $2: rootKey,
      $3: displayPath,
      $4: new Date().toISOString(),
      $5: requestId ?? null,
    });
    if (requestId) this.db.prepare(sql.link).run({ $1: requestId, $2: matterId, $3: rootKey });
    return mapRoot(row!);
  }
  addProjectRoot(matterId: string, rootKey: string, displayPath: string, requestId?: string) {
    return this.transaction(() => this.putRoot(matterId, rootKey, displayPath, requestId));
  }
  removeProjectRoot(matterId: string, rootKey: string) {
    return this.transaction(() => {
      this.db
        .prepare('DELETE FROM matter_intake_roots WHERE matter_id=? AND root_key=?')
        .run(matterId, rootKey);
      return Boolean(this.db.prepare(sql.removeRoot).run({ $1: matterId, $2: rootKey }).changes);
    });
  }
  getIntake(requestId: string) {
    const row = this.db.prepare('SELECT * FROM matter_intakes WHERE request_id=?').get(requestId);
    return row && mapIntake(row);
  }
  getCoordinator(ref: string) {
    return readCoordinator(this.db.prepare(sql.coordinator).get({ $1: ref }));
  }
  coordinatorRevision = 0;
  putCoordinator(state: CoordinatorState) {
    const [session, entry, input, claim, json] = coordinatorValues(state);
    this.db
      .prepare(sql.putCoordinator)
      .run({ $1: session, $2: entry, $3: input, $4: claim, $5: json });
    this.coordinatorRevision++;
  }
  unboundCoordinators() {
    return this.db
      .prepare(sql.unbound)
      .all()
      .map((row) => readCoordinator(row)!);
  }
  claimedCoordinators() {
    return this.db
      .prepare(sql.claimed)
      .all()
      .map((row) => readCoordinator(row)!);
  }
  sessionIntakes(sessionId: string, pendingOnly = false) {
    return this.db
      .prepare(pendingOnly ? sql.activePending : sql.sessionIntakes)
      .all({ $1: sessionId })
      .map(mapIntake);
  }
  getSessionIntake(sessionId: string) {
    const row = this.db.prepare(sql.sessionIntakes + ' LIMIT 1').get({ $1: sessionId });
    return row && mapIntake(row);
  }
  listActiveIntakes() {
    return this.db.prepare(sql.active).all().map(mapIntake);
  }
  removeEmptyIntake(requestId: string, updatedAt: string) {
    this.db.prepare(sql.removeEmpty).run({ $1: requestId, $2: updatedAt });
  }
  listPendingIntakes() {
    return this.db.prepare(sql.pending).all().map(mapIntake);
  }
  listPendingWakeupIntakes() {
    return this.db.prepare(sql.wakeups).all().map(mapIntake);
  }
  startIntake(requestId: string, cwd: string, initialRoleVersion?: string) {
    this.db.prepare(sql.start).run({
      $1: requestId,
      $2: cwd,
      $3: new Date().toISOString(),
      $4: initialRoleVersion ?? null,
    });
    const record = this.getIntake(requestId)!;
    if (record.cwd !== cwd) stale();
    return record;
  }
  markIntakeManualOverride(sessionId: string) {
    this.db.prepare(manualOverrideSQL(sqliteTables.intakes)).run({ $1: sessionId });
  }
  private writeIntake(record: MatterIntakeRecord) {
    const values = Object.fromEntries(
      intakeValues(record).map((v, n) => ['$' + (n + 1), typeof v === 'boolean' ? Number(v) : v]),
    );
    const row = this.db.prepare(sql.save).get(values);
    if (!row) stale();
    return mapIntake(row);
  }
  saveIntake(record: MatterIntakeRecord, placement?: IntakePlacement) {
    return this.transaction(() => {
      const saved = this.writeIntake(record);
      if (placement) {
        const {
          createdMatterId,
          createdTitle,
          createdSummary,
          sessionId,
          targetMatterId,
          requestId,
          updatedAt,
        } = saved;
        if (createdMatterId)
          this.db.prepare(sql.create).run({
            $1: createdMatterId,
            $2: createdTitle!,
            $3: createdSummary ?? '',
            $4: placement.parentId ?? null,
            $5: updatedAt,
          });
        this.db.prepare(sql.unfocus).run({ $1: sessionId! });
        if (placement.reuse) {
          if (!this.db.prepare(sql.focus).get({ $1: sessionId!, $2: targetMatterId! })) stale();
          return saved;
        }
        if (
          !this.db
            .prepare(sql.bind)
            .get({ $1: sessionId!, $2: targetMatterId!, $3: placement.summary, $4: updatedAt })
        )
          stale();
        for (const r of placement.roots)
          this.putRoot(targetMatterId!, r.rootKey, r.displayPath, requestId);
        this.db
          .prepare('UPDATE matters SET updated_at=? WHERE id=?')
          .run(updatedAt, targetMatterId!);
      }
      return saved;
    });
  }
  canUndoIntake(record: MatterIntakeRecord) {
    return Boolean(this.db.prepare(sql.canUndo).get({ $1: record.requestId }));
  }
  undoIntake(record: MatterIntakeRecord) {
    return this.transaction(() => {
      const i = requireUndoable(this.db.prepare(sql.canUndo).get({ $1: record.requestId }));
      this.db
        .prepare('DELETE FROM matter_sessions WHERE session_id=? AND matter_id=?')
        .run(i.sessionId!, i.targetMatterId!);
      this.db
        .prepare(
          `UPDATE matter_sessions SET focused=TRUE WHERE session_id=? AND matter_id=(SELECT matter_id FROM matter_sessions WHERE session_id=? ORDER BY focused DESC, joined_at DESC LIMIT 1)`,
        )
        .run(i.sessionId!, i.sessionId!);
      this.db.prepare(sql.unlink).run({ $1: i.requestId });
      this.db.prepare(sql.transfer).run({ $1: i.requestId, $2: i.targetMatterId! });
      this.db.prepare(sql.cleanup).run({ $1: i.requestId, $2: i.targetMatterId! });
      if (i.createdMatterId)
        this.db.prepare('DELETE FROM matters WHERE id=?').run(i.createdMatterId);
      return this.writeIntake(undone(i));
    });
  }

  listMatters(options?: { parentId?: string | null; includeArchived?: boolean }): Matter[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options?.parentId !== undefined) {
      if (options.parentId === null) clauses.push('parent_id IS NULL');
      else {
        clauses.push('parent_id = ?');
        params.push(options.parentId);
      }
    }
    if (!options?.includeArchived) {
      clauses.push("status = 'active'");
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const rows = this.db
      .prepare('SELECT * FROM matters' + where + ' ORDER BY ' + MATTER_FIXED_ORDER_SQL)
      .all(...params) as unknown as MatterRow[];
    return rows.map(mapMatter);
  }

  getMatter(id: string): Matter | undefined {
    const row = this.db.prepare('SELECT * FROM matters WHERE id = ?').get(id) as
      | MatterRow
      | undefined;
    return row ? mapMatter(row) : undefined;
  }

  findMatterBySourceGroupKey(sourceGroupKey: string, scope?: SourceGroupScope): Matter | undefined {
    return findMatterBySourceGroupSqlite(this.db, sourceGroupKey, scope);
  }

  findOrCreateMatterBySourceGroup(input: CreateMatterInput & { sourceGroupKey: string }): {
    matter: Matter;
    created: boolean;
  } {
    const res = findOrCreateMatterBySourceGroupSqlite(this.db, input);
    if (res.created) this.touch();
    return res;
  }

  assignSessionIfEligible(
    matterId: string,
    input: AssignMatterSessionInput & { reassign?: boolean; expectedPreviousMatterId?: string },
  ): AtomicAssignSessionResult {
    const res = assignSessionIfEligibleSqlite(this.db, matterId, input);
    if (res.status === 'assigned') this.touch();
    return res;
  }

  getHabitLearningState(matterId: string): MatterHabitLearningRecord | undefined {
    return getHabitLearningSqlite(this.db, matterId);
  }

  findHabitLearningBySessionId(sessionId: string): MatterHabitLearningRecord | undefined {
    return findHabitLearningBySessionSqlite(this.db, sessionId);
  }

  claimHabitLearning(
    matterId: string,
    input: { operationId: string; nowIso: string; staleStartingMs: number },
  ) {
    return claimHabitLearningSqlite(this.db, matterId, input);
  }

  markHabitLearningRunning(
    matterId: string,
    operationId: string,
    sessionId: string,
    nowIso: string,
  ): boolean {
    return markHabitLearningRunningSqlite(this.db, matterId, operationId, sessionId, nowIso);
  }

  settleHabitLearning(
    matterId: string,
    operationId: string,
    status: 'completed' | 'failed',
    nowIso: string,
    errorMessage?: string,
    expectedStatus?: 'starting' | 'running',
  ): boolean {
    return settleHabitLearningSqlite(
      this.db,
      matterId,
      operationId,
      status,
      nowIso,
      errorMessage,
      expectedStatus,
    );
  }

  requireMatter(id: string): Matter {
    const matter = this.getMatter(id);
    if (!matter) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    return matter;
  }

  /** Walk root -> ... -> direct parent (excluding the matter itself). */
  ancestorChain(matterId: string): Matter[] {
    const chain: Matter[] = [];
    const seen = new Set<string>([matterId]);
    let current = this.getMatter(matterId);
    while (current?.parentId) {
      if (seen.has(current.parentId)) break;
      seen.add(current.parentId);
      const parent = this.getMatter(current.parentId);
      if (!parent) break;
      chain.unshift(parent);
      current = parent;
    }
    return chain;
  }

  /** Return matterId plus all nested descendant matter IDs. */
  subtreeIds(matterId: string): Set<string> {
    const result = new Set<string>([matterId]);
    const queue = [matterId];
    const childrenStmt = this.db.prepare('SELECT id FROM matters WHERE parent_id = ?');
    while (queue.length) {
      const next = queue.shift()!;
      const rows = childrenStmt.all(next) as unknown as Array<{ id: string }>;
      for (const row of rows) {
        if (!result.has(row.id)) {
          result.add(row.id);
          queue.push(row.id);
        }
      }
    }
    return result;
  }

  private assertValidParent(matterId: string | undefined, parentId: string | null) {
    if (parentId === null) return;
    if (matterId && parentId === matterId) {
      throw new PierError('matter_cycle', '事项不能把自己设为上级事项。', 409);
    }
    const parent = this.requireMatter(parentId);
    const ancestors = this.ancestorChain(parent.id);
    if (matterId && ancestors.some((a) => a.id === matterId)) {
      throw new PierError('matter_cycle', '不能将事项移动到自身的子事项下。', 409);
    }
    const depth = ancestors.length + 1;
    if (depth >= matterLimits.maxDepth) {
      throw new PierError(
        'matter_depth_limit',
        `事项嵌套层级不能超过 ${matterLimits.maxDepth} 层。`,
        400,
      );
    }
  }

  createMatter(input: CreateMatterInput): Matter {
    const v = prepareCreateMatterValues(input);
    this.assertValidParent(undefined, v.parentId);
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO matters(id, parent_id, title, summary, status, owner_id, scope_key, source_group_key, default_max_auto_rounds, auto_wake_supervisors, default_permission_mode, callback_batch_window_ms, default_stall_timeout_ms, stall_escalation_alerts, context_packs_json, created_at, updated_at)
         VALUES(?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        v.parentId,
        v.title,
        v.summary,
        v.ownerId,
        v.scopeKey,
        v.sourceGroupKey,
        v.defaultMaxAutoRounds,
        v.autoWakeSupervisors ? 1 : 0,
        v.defaultPermissionMode,
        v.callbackBatchWindowMs,
        v.defaultStallTimeoutMs,
        v.stallEscalationAlerts,
        v.contextPacksJson,
        now,
        now,
      );
    this.touch();
    return this.requireMatter(id);
  }

  getSettings() {
    const row = this.db
      .prepare("SELECT value FROM matter_settings WHERE key = 'matters_settings'")
      .get();
    return parseSettings(row?.value as string | undefined);
  }

  getEventCursor(): MatterEventCursor | undefined {
    return getEventCursorSqlite(this.db);
  }

  saveEventCursor(cursor: MatterEventCursor): void {
    saveEventCursorSqlite(this.db, cursor);
  }

  private presetLibraryRow() {
    return this.db.prepare("SELECT value FROM matter_settings WHERE key='dispatch_presets'").get()
      ?.value as string | undefined;
  }

  getPresetLibrary() {
    return parseLibrary(this.presetLibraryRow());
  }

  updateSettings(patch: Partial<MatterSettings>, write?: PresetWrite) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.getSettings();
      if (write) {
        assertPresetVersion(current, this.presetLibraryRow(), write);
        this.db
          .prepare(
            `INSERT INTO matter_settings(key,value) VALUES ('dispatch_presets',?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          )
          .run(JSON.stringify(write.library));
      }
      const settings = mergeSettings(current, patch);
      this.db
        .prepare(
          `INSERT INTO matter_settings(key, value) VALUES ('matters_settings', ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
        )
        .run(JSON.stringify(settings));
      this.db.exec('COMMIT');
      this.touch();
      return settings;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  updateMatter(id: string, input: UpdateMatterInput): Matter {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.requireMatter(id);
      if (current.status !== 'archived' && input.status === 'archived') {
        assertArchivable(
          !!this.db
            .prepare(
              `SELECT 1 FROM matter_delegations WHERE matter_id = ?
        AND status NOT IN ('completed','cancelled') LIMIT 1`,
            )
            .get(id),
        );
      }
      if (current.status !== 'archived' && input.status === 'archived')
        for (const row of this.db.prepare(sql.archivedFocus).all({ $1: id }))
          this.db.prepare(sql.refocus).run({ $1: row.session_id, $2: id });
      const v = prepareUpdateMatterValues(current, input);
      const reparented = v.parentId !== current.parentId;
      if (reparented) {
        this.assertValidParent(id, v.parentId);
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE matters
           SET parent_id = ?, sort_order = CASE WHEN ? THEN NULL ELSE sort_order END, title = ?, summary = ?, status = ?, scope_key = ?, default_max_auto_rounds = ?, auto_wake_supervisors = ?, default_permission_mode = ?, callback_batch_window_ms = ?, default_stall_timeout_ms = ?, stall_escalation_alerts = ?, context_packs_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          v.parentId,
          reparented ? 1 : 0,
          v.title,
          v.summary,
          v.status,
          v.scopeKey,
          v.policy.defaultMaxAutoRounds,
          v.policy.autoWakeSupervisors ? 1 : 0,
          v.policy.defaultPermissionMode ?? null,
          v.callbackBatchWindowMs,
          v.defaultStallTimeoutMs,
          v.stallEscalationAlerts,
          v.contextPacksJson,
          now,
          id,
        );
      this.db
        .prepare(manualOverrideSQL(sqliteTables.intakes, 'created_matter_id=$1'))
        .run({ $1: id });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.touch();
    return this.requireMatter(id);
  }

  reorderMatters(matterIds: readonly string[]): Matter[] {
    const updated = reorderMattersSqlite(this.db, matterIds);
    this.touch();
    return updated;
  }

  upsertContextPack(matterId: string, rawRole: string, rawContent: string): Matter {
    const { matter } = mutateContextPackSqlite(this.db, matterId, rawRole, rawContent);
    this.touch();
    return matter;
  }

  deleteContextPack(matterId: string, rawRole: string): { matter: Matter; deleted: boolean } {
    const { matter, existed } = mutateContextPackSqlite(this.db, matterId, rawRole, null);
    if (existed) this.touch();
    return { matter, deleted: existed };
  }

  deleteMatter(id: string): boolean {
    const current = this.getMatter(id);
    if (!current) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Promote direct children up to deleted matter's parent and reset sort_order so old sibling ranks cannot collide.
      this.db
        .prepare(
          'UPDATE matters SET parent_id = ?, sort_order = NULL, updated_at = ? WHERE parent_id = ?',
        )
        .run(current.parentId, new Date().toISOString(), id);
      this.db.prepare('DELETE FROM matters WHERE id = ?').run(id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.touch();
    return true;
  }

  deleteMatterIfUnused(id: string, guard: AtomicUndoDeleteGuard): AtomicUndoDeleteResult {
    if (!(this.memory instanceof SqliteMatterMemoryStore) && this.memory.list(id).length > 0) {
      return { deleted: false, reason: 'has_memory' };
    }
    const result = deleteMatterIfUnusedSqlite(this.db, id, guard);
    if (result.deleted) this.touch();
    return result;
  }

  sessionBindings(sessionId: string) {
    return (
      this.db
        .prepare(
          'SELECT * FROM matter_sessions WHERE session_id=? ORDER BY focused DESC, joined_at DESC',
        )
        .all(sessionId) as unknown as BindingRow[]
    ).map(mapBinding);
  }
  getBinding(sessionId: string, matterId?: string): MatterSessionBinding | undefined {
    const row = (
      matterId
        ? this.db
            .prepare('SELECT * FROM matter_sessions WHERE session_id=? AND matter_id=?')
            .get(sessionId, matterId)
        : this.db
            .prepare('SELECT * FROM matter_sessions WHERE session_id=? AND focused')
            .get(sessionId)
    ) as BindingRow | undefined;
    return row ? mapBinding(row) : undefined;
  }

  listBindings(matterId?: string): MatterSessionBinding[] {
    const rows = (matterId
      ? this.db
          .prepare(
            'SELECT * FROM matter_sessions WHERE matter_id = ? ORDER BY role DESC, updated_at DESC',
          )
          .all(matterId)
      : this.db
          .prepare('SELECT * FROM matter_sessions ORDER BY updated_at DESC')
          .all()) as unknown as BindingRow[];
    return rows.map(mapBinding);
  }

  assignSession(matterId: string, input: AssignMatterSessionInput): MatterSessionBinding {
    const sessionId = cleanRequired(input.sessionId, '会话 ID', 200);
    const ownTx = !this.db.isTransaction;
    this.db.exec(ownTx ? 'BEGIN IMMEDIATE' : 'SAVEPOINT matters_assign_session');
    try {
      this.requireMatter(matterId);
      requireSingle(this.sessionBindings(sessionId).length);
      this.markIntakeManualOverride(sessionId);
      const prevRow = this.db
        .prepare('SELECT * FROM matter_sessions WHERE session_id = ?')
        .get(sessionId) as unknown as BindingRow | undefined;
      const existing = prevRow ? mapBinding(prevRow) : undefined;
      const { role, contextMode } = resolveAssignSessionBinding(matterId, existing, input);
      const now = new Date().toISOString();
      const joinedAt = existing?.matterId === matterId ? existing.joinedAt : now;
      const expectedSig = `${matterId}:${role}`;
      const keepIntro =
        contextMode === 'collaborate' && prevRow?.introduced_signature === expectedSig;
      const introducedSignature = keepIntro ? prevRow.introduced_signature : null;
      const introducedRequestId = keepIntro ? prevRow.introduced_request_id : null;
      const pendingHintAddon =
        role === 'coordinator' && contextMode === 'collaborate' && input.pendingHintAddon?.trim()
          ? input.pendingHintAddon.trim().slice(0, 80)
          : null;
      const handedOverTo =
        role === 'coordinator' || existing?.matterId !== matterId
          ? null
          : (prevRow?.handed_over_to ?? null);
      this.db
        .prepare(
          `INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, introduced_signature, introduced_request_id, pending_hint_addon, handed_over_to, receipt_json, joined_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
           ON CONFLICT(session_id) WHERE focused DO UPDATE SET
             matter_id = excluded.matter_id,
             role = excluded.role,
             context_mode = excluded.context_mode,
             introduced_signature = excluded.introduced_signature,
             introduced_request_id = excluded.introduced_request_id,
             pending_hint_addon = excluded.pending_hint_addon,
             handed_over_to = excluded.handed_over_to,
             work_state = CASE
               WHEN excluded.role = 'coordinator' AND matter_sessions.work_state = 'done'
                 THEN 'active'
               ELSE matter_sessions.work_state
             END,
             receipt_json = CASE
               WHEN matter_sessions.matter_id = excluded.matter_id
                 THEN matter_sessions.receipt_json
               ELSE NULL
             END,
             joined_at = excluded.joined_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          sessionId,
          matterId,
          role,
          contextMode,
          introducedSignature,
          introducedRequestId,
          pendingHintAddon,
          handedOverTo,
          joinedAt,
          now,
        );
      this.db.prepare('UPDATE matters SET updated_at = ? WHERE id = ?').run(now, matterId);
      this.db.exec(ownTx ? 'COMMIT' : 'RELEASE SAVEPOINT matters_assign_session');
    } catch (error) {
      if (ownTx) {
        this.db.exec('ROLLBACK');
      } else {
        this.db.exec('ROLLBACK TO SAVEPOINT matters_assign_session');
        this.db.exec('RELEASE SAVEPOINT matters_assign_session');
      }
      throw error;
    }
    this.touch();
    return this.getBinding(sessionId)!;
  }

  updateSessionIndex(
    sessionId: string,
    input: UpdateMatterSessionIndexInput,
  ): MatterSessionBinding {
    const targetMatterId = input.matterId?.trim() || undefined;
    const ownTx = !this.db.isTransaction;
    let resolvedMatterId = targetMatterId;
    this.db.exec(ownTx ? 'BEGIN IMMEDIATE' : 'SAVEPOINT matters_session_index');
    try {
      if (!targetMatterId) {
        requireSingle(this.sessionBindings(sessionId).length);
      }
      const binding = this.getBinding(sessionId, targetMatterId);
      if (!binding) throw new PierError('matter_session_not_found', '会话尚未归入事项。', 404);
      if (input.expectedMatterId && binding.matterId !== input.expectedMatterId) {
        throw new PierError('matter_session_changed', '会话所属事项已变更，请刷新后重试。', 409);
      }
      resolvedMatterId = binding.matterId;
      const v = prepareSessionIndexUpdateValues(binding, input);
      const now = new Date().toISOString();
      this.db
        .prepare(
          'UPDATE matter_sessions SET summary=?,tags_json=?,receipt_json=?,work_state=?,indexed_session_updated_at=?,indexed_at=?,indexed_by=?,updated_at=? WHERE session_id=? AND matter_id=?',
        )
        .run(
          v.summary,
          v.tagsJson,
          v.receiptJson,
          v.workState,
          v.watermark,
          now,
          v.indexedBy,
          now,
          sessionId,
          binding.matterId,
        );
      if (input.receipt !== undefined) {
        if (v.delegationId) {
          const res = this.db
            .prepare(
              `UPDATE matter_delegations
                 SET receipt_json = ?, updated_at = ?
               WHERE id = ? AND matter_id = ? AND child_session_id = ?
                 AND status NOT IN ('completed', 'cancelled')`,
            )
            .run(v.receiptJson, now, v.delegationId, binding.matterId, sessionId);
          if (Number(res.changes) !== 1) {
            throw new PierError(
              'invalid_request',
              '指定的托管单不属于当前事项内该会话的未终态托管单。',
              400,
            );
          }
        } else {
          this.db
            .prepare(
              `UPDATE matter_delegations
                 SET receipt_json = ?, updated_at = ?
               WHERE id = (
                 SELECT id FROM matter_delegations
                  WHERE matter_id = ? AND child_session_id = ?
                    AND status NOT IN ('completed', 'cancelled')
                  ORDER BY updated_at DESC, created_at DESC
                  LIMIT 1
               )`,
            )
            .run(v.receiptJson, now, binding.matterId, sessionId);
        }
      }
      this.db.exec(ownTx ? 'COMMIT' : 'RELEASE SAVEPOINT matters_session_index');
    } catch (error) {
      if (ownTx) {
        this.db.exec('ROLLBACK');
      } else {
        this.db.exec('ROLLBACK TO SAVEPOINT matters_session_index');
        this.db.exec('RELEASE SAVEPOINT matters_session_index');
      }
      throw error;
    }
    this.touch();
    return this.getBinding(sessionId, resolvedMatterId)!;
  }

  recordSessionDigest(sessionId: string, digest: string) {
    const result = this.db
      .prepare(
        'UPDATE matter_sessions SET last_digest=?,updated_at=? WHERE session_id=? AND focused',
      )
      .run(digest.slice(0, matterLimits.sessionDigestChars), new Date().toISOString(), sessionId);
    if (result.changes) this.touch();
  }

  recordSessionReply(sessionId: string, replyAt: string, preview: string): boolean {
    const links = this.sessionBindings(sessionId);
    if (links.length > 1) return false;
    const existing = links[0];
    if (!existing) return false;
    const cleanAt = replyAt.trim();
    const cleanPreview = preview.trim().slice(0, matterLimits.replyPreviewChars);
    if (!cleanAt || !cleanPreview) return false;
    if (existing.lastReplyAt) {
      const cmp = compareMatterTimestamps(cleanAt, existing.lastReplyAt);
      if (cmp < 0) return false;
      if (cmp === 0 && existing.lastReplyPreview === cleanPreview) return false;
    }
    const result = this.db
      .prepare(
        'UPDATE matter_sessions SET last_reply_at=?, last_reply_preview=?, updated_at=? WHERE session_id=?',
      )
      .run(cleanAt, cleanPreview, new Date().toISOString(), sessionId);
    if (Number(result.changes) > 0) {
      this.touch();
      return true;
    }
    return false;
  }

  getIntroductionState(sessionId: string): {
    signature?: string;
    requestId?: string;
    pendingHintAddon?: string;
  } {
    const row = this.db
      .prepare(
        'SELECT introduced_signature, introduced_request_id, pending_hint_addon FROM matter_sessions WHERE session_id = ? AND focused',
      )
      .get(sessionId) as
      | {
          introduced_signature: string | null;
          introduced_request_id: string | null;
          pending_hint_addon: string | null;
        }
      | undefined;
    return {
      ...(row?.introduced_signature && { signature: row.introduced_signature }),
      ...(row?.introduced_request_id && { requestId: row.introduced_request_id }),
      ...(row?.pending_hint_addon && { pendingHintAddon: row.pending_hint_addon }),
    };
  }

  markSessionIntroduced(sessionId: string, signature: string, requestId: string): void {
    const res = this.db
      .prepare(
        `UPDATE matter_sessions
         SET introduced_signature = ?, introduced_request_id = ?, pending_hint_addon = NULL, updated_at = ?
         WHERE session_id = ? AND matter_id = ?`,
      )
      .run(signature, requestId, new Date().toISOString(), sessionId, signature.split(':')[0]);
    if (Number(res.changes) > 0) this.touch();
  }

  private signMatterGrant(matterId: string, mode: MatterGrantMode, payload: string): string {
    return createHmac('sha256', this.grantSigningKey)
      .update(`matter-grant:v1:${matterId}:${mode}:${payload}`)
      .digest('base64url');
  }

  issueMatterGrant(
    matterId: string,
    input: IssueMatterGrantInput & { issuedBy?: string } = {},
  ): IssuedMatterGrant {
    this.requireMatter(matterId);
    const mode: MatterGrantMode = input.mode ?? 'read-only';
    if (!matterGrantModes.includes(mode)) {
      throw new PierError('invalid_request', '事项授权模式无效。', 400);
    }
    const ttlSeconds = input.ttlSeconds ?? 3600;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 30 * 86400) {
      throw new PierError('invalid_request', '事项授权有效期需在 1 秒至 30 天之间。', 400);
    }
    const subject = cleanOptionalId(input.subject, '授权主体标识', 256) ?? null;
    const issuedBy = cleanOptionalId(input.issuedBy, '签发者标识', 256) ?? null;
    const grantId = randomUUID();
    const nonce = randomBytes(24).toString('base64url');
    const payload = `${grantId}.${nonce}`;
    const signature = this.signMatterGrant(matterId, mode, payload);
    const token = `pmg_${payload}.${signature}`;
    const now = Date.now();
    const expiresMs = now + Math.trunc(ttlSeconds) * 1000;
    const createdAt = new Date(now).toISOString();
    this.db.prepare('DELETE FROM matter_grants WHERE expires <= ?').run(now);
    this.db
      .prepare(
        `INSERT INTO matter_grants(id, digest, matter_id, mode, subject, issued_by, expires, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(grantId, sha256Hex(token), matterId, mode, subject, issuedBy, expiresMs, createdAt);
    return {
      grantId,
      matterId,
      mode,
      ...(subject && { subject }),
      ...(issuedBy && { issuedBy }),
      expiresAt: new Date(expiresMs).toISOString(),
      createdAt,
      token,
    };
  }

  resolveMatterGrant(token: string): MatterGrantSummary | undefined {
    if (!token.startsWith('pmg_')) return undefined;
    const parts = token.slice(4).split('.');
    if (parts.length !== 3) return undefined;
    const [grantId, nonce, providedSig] = parts;
    if (!grantId || !nonce || !providedSig) return undefined;
    const now = Date.now();
    const row = this.db
      .prepare(
        `SELECT g.id, g.matter_id, g.mode, g.subject, g.issued_by, g.expires, g.created_at
         FROM matter_grants g
         JOIN matters m ON m.id = g.matter_id
         WHERE g.id = ? AND g.digest = ? AND g.expires > ?`,
      )
      .get(grantId, sha256Hex(token), now) as unknown as MatterGrantRow | undefined;
    if (!row) return undefined;
    const mode = row.mode as MatterGrantMode;
    const expectedSig = this.signMatterGrant(row.matter_id, mode, `${grantId}.${nonce}`);
    const providedBuf = Buffer.from(providedSig);
    const expectedBuf = Buffer.from(expectedSig);
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      return undefined;
    }
    return mapMatterGrant(row);
  }

  listMatterGrants(matterId: string): MatterGrantSummary[] {
    this.requireMatter(matterId);
    const now = Date.now();
    this.db.prepare('DELETE FROM matter_grants WHERE expires <= ?').run(now);
    const rows = this.db
      .prepare(
        `SELECT id, matter_id, mode, subject, issued_by, expires, created_at
         FROM matter_grants
         WHERE matter_id = ?
         ORDER BY created_at DESC`,
      )
      .all(matterId) as unknown as MatterGrantRow[];
    return rows.map(mapMatterGrant);
  }

  revokeMatterGrant(matterId: string, grantId: string): boolean {
    const removed = this.db
      .prepare('DELETE FROM matter_grants WHERE id = ? AND matter_id = ?')
      .run(grantId, matterId);
    return Number(removed.changes) > 0;
  }

  unassignSessionWithDetails(
    sessionId: string,
    options: { cancelDelegations?: boolean; matterId?: string } = {},
  ): { unbound: boolean; matterId?: string; cancelledDelegations: MatterDelegation[] } {
    const cancelDelegations = options.cancelDelegations !== false;
    const binding = this.getBinding(sessionId, options.matterId);
    if (!binding) {
      if (!options.matterId) this.markIntakeManualOverride(sessionId);
      return { unbound: false, cancelledDelegations: [] };
    }
    const now = new Date().toISOString();
    let cancelledIds: string[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const count = this.sessionBindings(sessionId).length;
      if (!options.matterId) requireSingle(count);
      if (count === 1) this.markIntakeManualOverride(sessionId);
      else
        this.db
          .prepare(manualOverrideSQL(sqliteTables.intakes, 'session_id=$1 AND target_matter_id=$2'))
          .run({ $1: sessionId, $2: binding.matterId });
      const res = this.db
        .prepare('DELETE FROM matter_sessions WHERE session_id=? AND matter_id=?')
        .run(sessionId, binding.matterId);
      if (count > 1) this.db.prepare(sql.refocus).run({ $1: sessionId, $2: binding.matterId });
      if (Number(res.changes) === 0) {
        this.db.exec('COMMIT');
        return { unbound: false, cancelledDelegations: [] };
      }
      if (cancelDelegations) {
        const openRows = this.db
          .prepare(
            `SELECT id, child_session_id, last_summary FROM matter_delegations
             WHERE matter_id = ?
               AND (child_session_id = ? OR supervisor_session_id = ?)
               AND status NOT IN ('completed', 'cancelled')`,
          )
          .all(binding.matterId, sessionId, sessionId) as Array<{
          id: string;
          child_session_id: string;
          last_summary: string | null;
        }>;
        cancelledIds = openRows.map((row) => row.id);
        if (cancelledIds.length) {
          this.db
            .prepare(
              `UPDATE matter_delegations
               SET status = 'cancelled',
                   pending_callback = 0, pending_since = NULL, callback_revision = callback_revision + 1, callback_json = NULL,
                   close_reason = 'session_unassigned', rearm_meta_json = NULL,
                   escalation_claim_request_id = NULL,
                   last_summary = COALESCE(last_summary, ?),
                   updated_at = ?,
                   completed_at = COALESCE(completed_at, ?)
               WHERE matter_id = ?
                 AND (child_session_id = ? OR supervisor_session_id = ?)
                 AND status NOT IN ('completed', 'cancelled')`,
            )
            .run(UNASSIGN_CANCEL_DEFAULT_SUMMARY, now, now, binding.matterId, sessionId, sessionId);
          const summaryByChild = new Map<string, string>();
          for (const row of openRows) {
            if (row.child_session_id === sessionId) continue;
            summaryByChild.set(
              row.child_session_id,
              row.last_summary?.trim() || UNASSIGN_CANCEL_DEFAULT_SUMMARY,
            );
          }
          for (const [childSessionId, summary] of summaryByChild) {
            settleDelegationChildInSqliteTx(this.db, {
              matterId: binding.matterId,
              childSessionId,
              summary,
              now,
            });
          }
        }
        this.db
          .prepare(
            `UPDATE matter_delegations
             SET close_reason = 'session_unassigned',
                 rearm_meta_json = NULL,
                 callback_revision = callback_revision + 1,
                 updated_at = ?
             WHERE matter_id = ?
               AND (child_session_id = ? OR supervisor_session_id = ?)
               AND status = 'completed'
               AND close_reason = 'auto_idle'`,
          )
          .run(now, binding.matterId, sessionId, sessionId);
      }
      this.db.prepare('UPDATE matters SET updated_at = ? WHERE id = ?').run(now, binding.matterId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.touch();
    const cancelledDelegations = cancelledIds
      .map((id) => this.getDelegation(id))
      .filter((d): d is MatterDelegation => Boolean(d));
    return { unbound: true, matterId: binding.matterId, cancelledDelegations };
  }

  unassignSession(
    sessionId: string,
    options?: { cancelDelegations?: boolean; matterId?: string },
  ): boolean {
    return this.unassignSessionWithDetails(sessionId, options).unbound;
  }

  effectiveMemory(matterId: string): EffectiveMatterMemory {
    this.requireMatter(matterId);
    const ancestors = this.ancestorChain(matterId);
    const inherited: InheritedMemoryGroup[] = ancestors
      .map((ancestor, idx) => ({
        matterId: ancestor.id,
        matterTitle: ancestor.title,
        depth: idx,
        entries: this.memory.list(ancestor.id),
      }))
      .filter((group) => group.entries.length > 0);
    return {
      matterId,
      global: this.listGlobalMemories(),
      ancestors: inherited,
      own: this.memory.list(matterId),
    };
  }

  createMemory(matterId: string, input: CreateMatterMemoryInput) {
    this.requireMatter(matterId);
    if (!this.memory.create)
      throw new PierError('memory_create_unsupported', '当前记忆后端不支持自动分配键。', 501);
    const entry = this.memory.create(matterId, input);
    this.memoryChanged(matterId);
    return entry;
  }

  progressCheckpoint(matterId: string): ProgressCheckpoint | undefined {
    const row = this.db
      .prepare('SELECT progress_json FROM matter_memory WHERE matter_id=? AND key=?')
      .get(matterId, progressMemoryKey);
    return row?.progress_json ? JSON.parse(String(row.progress_json)) : undefined;
  }

  commitProgress({ matterId, previousUpdatedAt, memory, checkpoint }: ProgressCommit) {
    if (!(this.memory instanceof SqliteMatterMemoryStore))
      throw new PierError('distill_storage_unsupported', '当前记忆后端不支持原子精馏。', 409);
    this.transaction(() => {
      const lead = this.getBinding(checkpoint.fromSessionId, matterId);
      const old = this.db
        .prepare('SELECT updated_at FROM matter_memory WHERE matter_id=? AND key=?')
        .get(matterId, progressMemoryKey);
      if (
        this.requireMatter(matterId).status !== 'active' ||
        lead?.role !== 'coordinator' ||
        lead.workState !== 'active' ||
        old?.updated_at !== previousUpdatedAt
      )
        throw new PierError('distill_stale', '主控或交接记忆已变化。', 409);
      const saved = this.memory.upsert(matterId, {
        ...memory,
        key: progressMemoryKey,
        updatedBy: checkpoint.fromSessionId,
      });
      this.db
        .prepare('UPDATE matter_memory SET progress_json=? WHERE id=?')
        .run(JSON.stringify(checkpoint), saved.id);
      this.db.prepare('UPDATE matters SET updated_at=? WHERE id=?').run(saved.updatedAt, matterId);
    });
  }

  upsertMemory(matterId: string, input: UpsertMatterMemoryInput): MatterMemoryEntry {
    this.requireMatter(matterId);
    const entry = this.memory.upsert(matterId, input);
    this.memoryChanged(matterId);
    return entry;
  }

  private memoryChanged(matterId: string) {
    if (!(this.memory instanceof SqliteMatterMemoryStore)) {
      this.db
        .prepare(manualOverrideSQL(sqliteTables.intakes, 'target_matter_id=$1'))
        .run({ $1: matterId });
    }
    this.db
      .prepare('UPDATE matters SET updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), matterId);
    this.touch();
  }

  removeMemory(matterId: string, key: string): boolean {
    this.requireMatter(matterId);
    const removed = this.memory.remove(matterId, key);
    if (removed) {
      this.db
        .prepare('UPDATE matters SET updated_at = ? WHERE id = ?')
        .run(new Date().toISOString(), matterId);
      this.touch();
    }
    return removed;
  }

  listDelegations(filter?: MatterDelegationFilter): MatterDelegation[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.matterId) {
      clauses.push('matter_id = ?');
      params.push(filter.matterId);
    }
    if (filter?.supervisorSessionId) {
      clauses.push('supervisor_session_id = ?');
      params.push(filter.supervisorSessionId);
    }
    if (filter?.childSessionId) {
      clauses.push('child_session_id = ?');
      params.push(filter.childSessionId);
    }
    if (filter?.statuses?.length) {
      const valid = filter.statuses.filter((status) => delegationStatuses.includes(status));
      if (!valid.length) return [];
      if (valid.length === 1 && valid[0] === 'needs-human') {
        // Inline validated enum literal so SQLite's planner proves implication for the partial index.
        clauses.push("status = 'needs-human'");
      } else {
        clauses.push(`status IN (${valid.map(() => '?').join(', ')})`);
        params.push(...valid);
      }
    }
    if (filter?.onlyOpen) {
      clauses.push("status NOT IN ('completed','cancelled')");
    }
    if (filter?.onlyDispatching) {
      clauses.push(
        `id IN (SELECT delegation_id FROM matter_delegation_inputs WHERE state IN ('dispatching','unknown'))`,
      );
    }
    if (filter?.onlyCallbacks) {
      clauses.push(
        "status IN ('reviewing','waiting-approval') AND (pending_callback = 1 OR callback_json IS NOT NULL)",
      );
    }
    if (filter?.onlyPendingCallbacks) {
      clauses.push('pending_callback = 1');
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const rows = this.db
      .prepare(
        'SELECT * FROM matter_delegations' +
          where +
          ' ORDER BY updated_at DESC, created_at ASC, id ASC',
      )
      .all(...params) as unknown as DelegationRow[];
    return rows.map(mapDelegation);
  }

  getDelegation(id: string): MatterDelegation | undefined {
    const row = this.db.prepare('SELECT * FROM matter_delegations WHERE id = ?').get(id) as
      | DelegationRow
      | undefined;
    return row ? mapDelegation(row) : undefined;
  }

  requireDelegation(id: string): MatterDelegation {
    const delegation = this.getDelegation(id);
    if (!delegation) throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
    return delegation;
  }

  /** Strict DAG cycle check: adding supervisor -> child must not make child reach supervisor. */
  wouldCreateDelegationCycle(
    supervisorSessionId: string,
    childSessionId: string,
    ignoreDelegationId?: string,
  ): boolean {
    if (supervisorSessionId === childSessionId) return true;
    const open = this.listDelegations({ onlyOpen: true });
    const childrenOf = new Map<string, string[]>();
    for (const edge of open) {
      if (ignoreDelegationId && edge.id === ignoreDelegationId) continue;
      const list = childrenOf.get(edge.supervisorSessionId);
      if (list) list.push(edge.childSessionId);
      else childrenOf.set(edge.supervisorSessionId, [edge.childSessionId]);
    }
    // BFS from childSessionId along existing outgoing edges to see if supervisorSessionId is reachable.
    const visited = new Set<string>([childSessionId]);
    const queue = [childSessionId];
    while (queue.length) {
      const node = queue.shift()!;
      for (const next of childrenOf.get(node) ?? []) {
        if (next === supervisorSessionId) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  }

  hasOpenChildDelegations(supervisorSessionId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM matter_delegations
         WHERE supervisor_session_id = ?
           AND (status IN ('active','reviewing','waiting-approval') OR pending_callback = 1)
         LIMIT 1`,
      )
      .get(supervisorSessionId);
    return Boolean(row);
  }

  markWorktreeCleaned(id: string) {
    this.db
      .prepare('UPDATE matter_delegations SET worktree_managed = 0, updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
    this.touch();
  }

  createDelegation(input: StoredDelegationInput): MatterDelegation {
    const matter = this.requireMatter(input.matterId);
    const supervisor = cleanRequired(input.supervisorSessionId, '主控会话 ID', 200);
    const child = cleanRequired(input.childSessionId, '子会话 ID', 200);
    const goal = cleanRequired(input.goal, '任务目标', matterLimits.goalChars);
    const acceptanceCriteria = cleanOptional(
      input.acceptanceCriteria,
      '验收标准',
      matterLimits.acceptanceChars,
    );
    if (this.wouldCreateDelegationCycle(supervisor, child)) {
      throw new PierError(
        'delegation_cycle',
        '不能形成循环托管关系（目标会话已是当前主控会话或其上级）。',
        409,
      );
    }
    const maxAutoRounds = clampRounds(input.maxAutoRounds, matter.policy.defaultMaxAutoRounds);
    const now = new Date().toISOString();
    const doneWhen = normalizeDoneWhenInput(input.doneWhen, now);
    const stallTimeoutMs = clampDelegationStallTimeoutMs(input.stallTimeoutMs);
    const stallWatchdog = initialStallWatchdogState(now, 'created');
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO matter_delegations(
          id, matter_id, supervisor_session_id, child_session_id, goal, acceptance_criteria,
          done_when_json, stall_timeout_ms, stall_watchdog_json,
          status, auto_rounds, max_auto_rounds, pending_callback, created_at, updated_at,
          dispatch_mode, cwd, device_id, target_delegation_id, worktree_managed,
          worktree_path, worktree_branch, worktree_repo_root, worktree_base_branch, worktree_base_commit
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, 0, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        matter.id,
        supervisor,
        child,
        goal,
        acceptanceCriteria || null,
        doneWhen ? JSON.stringify(doneWhen) : null,
        stallTimeoutMs ?? null,
        JSON.stringify(stallWatchdog),
        maxAutoRounds,
        now,
        now,
        ...dispatchValues(input),
      );
    // Ensure supervisor is marked coordinator in its matter (if unbound, bind to this matter as coordinator).
    const supBinding = this.getBinding(supervisor, matter.id) ?? this.getBinding(supervisor);
    if (!supBinding) {
      this.assignSession(matter.id, {
        sessionId: supervisor,
        role: 'coordinator',
        contextMode: 'collaborate',
      });
    } else if (supBinding.role !== 'coordinator') {
      this.assignSession(supBinding.matterId, {
        sessionId: supervisor,
        role: 'coordinator',
        contextMode: 'collaborate',
      });
    }
    // Ensure child is bound to this matter if not already bound to a child/related matter.
    const childBinding = this.getBinding(child);
    if (!childBinding) {
      this.assignSession(matter.id, {
        sessionId: child,
        role: 'member',
        contextMode: 'collaborate',
      });
    }
    this.touch();
    return this.requireDelegation(id);
  }

  updateDelegation(
    id: string,
    input: UpdateDelegationInput,
    unknownClaim?: MatterDelegation['pendingEscalationClaim'],
  ): MatterDelegation {
    let released: string | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM matter_delegations WHERE id = ?').get(id) as
        | DelegationRow
        | undefined;
      if (!row) throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
      const current = mapDelegation(row);
      const supervisor =
        input.supervisorSessionId !== undefined
          ? cleanRequired(input.supervisorSessionId, '主控会话 ID', 200)
          : current.supervisorSessionId;
      const status = input.status ?? current.status;
      if (!delegationStatuses.includes(status)) {
        throw new PierError('invalid_request', '托管任务状态无效。', 400);
      }
      if (
        activeDelegationSet.has(status) &&
        (supervisor !== current.supervisorSessionId || !activeDelegationSet.has(current.status)) &&
        this.wouldCreateDelegationCycle(supervisor, current.childSessionId, id)
      ) {
        throw new PierError(
          'delegation_cycle',
          '不能形成循环托管关系（目标会话已是当前主控会话或其上级）。',
          409,
        );
      }
      const goal =
        input.goal !== undefined
          ? cleanRequired(input.goal, '任务目标', matterLimits.goalChars)
          : current.goal;
      const acceptanceCriteria =
        input.acceptanceCriteria !== undefined
          ? cleanOptional(input.acceptanceCriteria, '验收标准', matterLimits.acceptanceChars) ||
            null
          : (current.acceptanceCriteria ?? null);
      const maxAutoRounds = clampRounds(input.maxAutoRounds, current.maxAutoRounds);
      const autoRounds = input.resetAutoRounds ? 0 : current.autoRounds;
      const lastSummary =
        input.lastSummary !== undefined
          ? cleanOptional(input.lastSummary, '进展摘要', 2000) || null
          : (current.lastSummary ?? null);
      const receipt =
        input.receipt === undefined
          ? current.receipt
          : input.receipt === null
            ? undefined
            : normalizeDeliveryReceipt(input.receipt);
      const receiptJson = receipt ? JSON.stringify(receipt) : null;
      let sanitizedInputEscalation: MatterEscalation | undefined;
      if (input.escalation !== undefined && input.escalation !== null) {
        const {
          escalationRevision: _ignoredRev,
          resolvedRequestId: _ignoredReqId,
          resolvedTarget: _ignoredTarget,
          resolvedOptionIndex: _ignoredOptIdx,
          ...clientEscalation
        } = input.escalation;
        sanitizedInputEscalation = clientEscalation;
      }
      let escalation: MatterEscalation | undefined = current.escalation;
      if (input.escalation === null) escalation = undefined;
      else if (sanitizedInputEscalation !== undefined) {
        escalation = {
          ...sanitizedInputEscalation,
          ...(current.escalation?.escalationRevision !== undefined && {
            escalationRevision: current.escalation.escalationRevision,
          }),
          ...(current.escalation?.resolvedRequestId !== undefined && {
            resolvedRequestId: current.escalation.resolvedRequestId,
          }),
          ...(current.escalation?.resolvedTarget !== undefined && {
            resolvedTarget: current.escalation.resolvedTarget,
          }),
          ...(current.escalation?.resolvedOptionIndex !== undefined && {
            resolvedOptionIndex: current.escalation.resolvedOptionIndex,
          }),
        };
      }
      const supervisorChanged = supervisor !== current.supervisorSessionId;
      const optionsChanged =
        JSON.stringify(escalation?.options ?? null) !==
        JSON.stringify(current.escalation?.options ?? null);
      const isNewEscalation =
        (status === 'needs-human' && current.status !== 'needs-human') ||
        (status === 'needs-human' &&
          (supervisorChanged ||
            optionsChanged ||
            (sanitizedInputEscalation !== undefined &&
              !sanitizedInputEscalation.resolvedAt &&
              sanitizedInputEscalation.raisedAt !== current.escalation?.raisedAt)));
      if (
        unknownClaim &&
        (current.pendingEscalationClaim?.requestId !== unknownClaim.requestId ||
          current.escalationRevision !== unknownClaim.escalationRevision)
      )
        throw new PierError('delegation_changed', '托管任务已变化，请重新核对。', 409);
      const clearingEscalationOnExit = status !== 'needs-human' && input.escalation === null;
      if (
        row.escalation_claim_request_id &&
        (supervisorChanged ||
          (optionsChanged && !clearingEscalationOnExit) ||
          (status === 'needs-human' && isNewEscalation) ||
          (status !== current.status &&
            (status === 'paused-by-human' ||
              (status === 'active' && !(clearingEscalationOnExit && unknownClaim)))))
      ) {
        throw new PierError(
          'escalation_resolve_in_progress',
          '当前升级项正在拍板处理中，暂不可转交主控、修改拍板选项或变更恢复状态。',
          409,
        );
      }
      const escalationRevision = isNewEscalation
        ? current.escalationRevision + 1
        : current.escalationRevision;
      if (isNewEscalation && escalation) {
        const {
          resolvedAt: _prevResolvedAt,
          resolution: _prevResolution,
          resolvedRequestId: _prevResolvedReqId,
          resolvedTarget: _prevResolvedTarget,
          resolvedOptionIndex: _prevResolvedOptIdx,
          ...freshEscalation
        } = escalation;
        escalation = { ...freshEscalation, escalationRevision };
      }
      const clearClaim = isNewEscalation || status !== 'needs-human';
      const now = new Date().toISOString();
      const mergedDoneWhen = mergeDoneWhenOnUpdate(
        current.doneWhen,
        input.doneWhen,
        input.doneWhenUpdates,
        now,
      );
      const doneWhenJson = mergedDoneWhen.items ? JSON.stringify(mergedDoneWhen.items) : null;
      const stallTimeoutMs = clampDelegationStallTimeoutMs(
        input.stallTimeoutMs,
        current.stallTimeoutMs,
      );
      const nextStallWatchdog =
        status === 'active' && current.status !== 'active'
          ? advanceStallProgress(current.stallWatchdog, now, 'resumed')
          : mergedDoneWhen.progressed
            ? advanceStallProgress(current.stallWatchdog, now, 'checklist')
            : status === 'active' &&
                input.lastSummary !== undefined &&
                lastSummary !== (current.lastSummary ?? null)
              ? advanceStallProgress(current.stallWatchdog, now, 'note')
              : current.stallWatchdog;
      const isTerminal = status === 'completed' || status === 'cancelled';
      const completedAt = isTerminal ? (current.completedAt ?? now) : null;
      const edited = callbackAfterEdit(current, input);
      released = edited.released;
      const finalStatus = edited.recoveredStatus ?? status;
      const finalEscalation = edited.recoveredStatus ? undefined : escalation;
      const finalClearClaim = clearClaim || Boolean(edited.recoveredStatus);
      const pendingCallback = edited.recoveredStatus
        ? 1
        : (finalStatus === 'reviewing' || finalStatus === 'waiting-approval') &&
            current.pendingCallback
          ? 1
          : 0;
      const pendingSince = pendingCallback ? (current.pendingSince ?? now) : null;
      this.db
        .prepare(
          `UPDATE matter_delegations
         SET supervisor_session_id = ?, goal = ?, acceptance_criteria = ?, done_when_json = ?,
             stall_timeout_ms = ?, stall_watchdog_json = ?, status = ?,
             auto_rounds = ?, max_auto_rounds = ?, last_summary = ?, receipt_json = ?, escalation_json = ?,
             escalation_revision = ?, escalation_claim_request_id = CASE WHEN ? = 1 THEN NULL ELSE escalation_claim_request_id END,
             pending_callback = ?, pending_since = ?, updated_at = ?, completed_at = ?, callback_revision = ?, callback_json = ?,
             close_reason = ?, rearm_meta_json = ?
         WHERE id = ?`,
        )
        .run(
          supervisor,
          goal,
          acceptanceCriteria,
          doneWhenJson,
          stallTimeoutMs ?? null,
          nextStallWatchdog ? JSON.stringify(nextStallWatchdog) : null,
          finalStatus,
          autoRounds,
          maxAutoRounds,
          lastSummary,
          receiptJson,
          finalEscalation ? JSON.stringify(finalEscalation) : null,
          escalationRevision,
          finalClearClaim ? 1 : 0,
          pendingCallback,
          pendingSince,
          now,
          completedAt,
          edited.revision,
          edited.json,
          edited.closeReason,
          edited.rearmMetaJson,
          id,
        );
      if (supervisorChanged && activeDelegationSet.has(finalStatus)) {
        const supBinding = this.getBinding(supervisor);
        if (!supBinding) {
          this.assignSession(current.matterId, {
            sessionId: supervisor,
            role: 'coordinator',
            contextMode: 'collaborate',
          });
        } else if (supBinding.role !== 'coordinator' && supBinding.workState !== 'archived') {
          this.assignSession(supBinding.matterId, {
            sessionId: supervisor,
            role: 'coordinator',
            contextMode: 'collaborate',
          });
        }
      }
      if (current.status !== 'active' && status === 'active') {
        this.db
          .prepare(
            "DELETE FROM matter_delegation_inputs WHERE delegation_id=? AND state!='dispatching'",
          )
          .run(id);
      }
      if (
        (finalStatus === 'completed' || finalStatus === 'cancelled') &&
        current.status !== finalStatus
      ) {
        settleDelegationChildInSqliteTx(this.db, {
          matterId: current.matterId,
          childSessionId: current.childSessionId,
          summary: lastSummary,
          now,
        });
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.touch();
    this.callbackReleases.committed(released);
    return this.requireDelegation(id);
  }

  reassignSessionLineage(
    oldSessionId: string,
    newSessionId: string,
  ): { supervisorDelegations: number; childDelegations: number } {
    if (!oldSessionId || !newSessionId || oldSessionId === newSessionId)
      return { supervisorDelegations: 0, childDelegations: 0 };
    const now = new Date().toISOString();
    let supervisorDelegations = 0;
    let childDelegations = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      supervisorDelegations = Number(
        this.db
          .prepare(
            `UPDATE matter_delegations
               SET supervisor_session_id = ?, updated_at = ?, callback_revision = callback_revision + 1, callback_json = NULL
             WHERE supervisor_session_id = ? AND status NOT IN ('completed', 'cancelled')`,
          )
          .run(newSessionId, now, oldSessionId).changes,
      );
      childDelegations = Number(
        this.db
          .prepare(
            `UPDATE matter_delegations
               SET child_session_id = ?, updated_at = ?, callback_revision = callback_revision + 1, callback_json = NULL
             WHERE child_session_id = ? AND status NOT IN ('completed', 'cancelled')`,
          )
          .run(newSessionId, now, oldSessionId).changes,
      );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.touch();
    return { supervisorDelegations, childDelegations };
  }

  handoverCoordinator(
    matterId: string,
    input: StoreHandoverCoordinatorInput,
  ): StoreHandoverCoordinatorResult {
    const result = handoverCoordinatorSqlite(this.db, matterId, input, (reqId) =>
      Boolean(callbackAttempt(this, reqId)),
    );
    if (!result.alreadySoleCoordinator) this.touch();
    for (const supervisor of result.releasedSupervisors) {
      this.callbackReleases.committed(supervisor);
    }
    return result;
  }

  claimCallbacks(batch: CallbackBatch): MatterDelegation[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const supRow = this.db
        .prepare(
          'SELECT role, work_state, handed_over_to FROM matter_sessions WHERE session_id = ? AND focused',
        )
        .get(batch.supervisor) as
        | { role: string; work_state: string; handed_over_to: string | null }
        | undefined;
      if (
        !supRow ||
        supRow.role !== 'coordinator' ||
        supRow.work_state === 'archived' ||
        Boolean(supRow.handed_over_to)
      ) {
        this.db.exec('COMMIT');
        return [];
      }
      const current = this.listDelegations({
        supervisorSessionId: batch.supervisor,
        onlyCallbacks: true,
      });
      const claims = claimable(batch, current);
      const update = this.db.prepare(`UPDATE matter_delegations SET
          pending_callback=0, pending_since=NULL, callback_json=?,
          last_summary=COALESCE(?,last_summary), updated_at=? WHERE id=? RETURNING *`);
      const result = claims.map((c) => {
        const row = update.get(
          c.json,
          c.digest ?? null,
          new Date().toISOString(),
          c.id,
        ) as unknown as DelegationRow;
        if (c.digest) this.recordSessionDigest(c.child, c.digest);
        return mapDelegation(row);
      });
      this.db.exec('COMMIT');
      if (result.length) this.touch();
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listDelegationInputs(id: string) {
    const rows = this.db
      .prepare(
        'SELECT * FROM matter_delegation_inputs WHERE delegation_id=? ORDER BY updated_at,request_id',
      )
      .all(id) as DelegationInputRow[];
    return rows.map(mapDelegationInput);
  }

  upsertDelegationInput(id: string, input: DelegationInput) {
    this.db
      .prepare(
        `INSERT INTO matter_delegation_inputs
        (delegation_id, request_id, state, delivery, turn_id, queued_id, client_message_id, text_preview, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(delegation_id,request_id) DO UPDATE SET
          state=excluded.state, delivery=excluded.delivery, turn_id=excluded.turn_id,
          queued_id=excluded.queued_id, client_message_id=excluded.client_message_id,
          text_preview=excluded.text_preview, updated_at=excluded.updated_at`,
      )
      .run(...delegationInputValues(id, input));
  }

  clearDelegationInputs(id: string) {
    this.db.prepare('DELETE FROM matter_delegation_inputs WHERE delegation_id=?').run(id);
  }

  hasHandledDelegationRequest(delegationId: string, requestId: string): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 FROM matter_delegation_handled_requests WHERE delegation_id = ? AND request_id = ?',
      )
      .get(delegationId, requestId);
    return Boolean(row);
  }

  private recordHandledRequests(delegationId: string, requestIds: readonly string[], now: string) {
    if (!requestIds.length) return;
    const stmt = this.db.prepare(
      `INSERT INTO matter_delegation_handled_requests (delegation_id, request_id, handled_at)
       VALUES (?, ?, ?)
       ON CONFLICT(delegation_id, request_id) DO NOTHING`,
    );
    for (const reqId of requestIds) {
      if (reqId) stmt.run(delegationId, reqId, now);
    }
  }

  transitionDelegation(id: string, patch: DelegationTransitionPatch): MatterDelegation | undefined {
    let result: MatterDelegation;
    let released: string | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.getDelegation(id);
      if (
        current &&
        patch.rejectIfHandledRequestId &&
        this.hasHandledDelegationRequest(id, patch.rejectIfHandledRequestId)
      ) {
        this.db.exec('COMMIT');
        return;
      }
      if (current && patch.requireCoordinatorSupervisor) {
        const supRow = this.db
          .prepare(
            'SELECT matter_id, role, work_state, handed_over_to FROM matter_sessions WHERE session_id = ?',
          )
          .get(current.supervisorSessionId) as
          | {
              matter_id: string;
              role: string;
              work_state: string;
              handed_over_to: string | null;
            }
          | undefined;
        if (
          !supRow ||
          supRow.matter_id !== current.matterId ||
          supRow.role !== 'coordinator' ||
          supRow.work_state === 'archived' ||
          Boolean(supRow.handed_over_to)
        ) {
          this.db.exec('COMMIT');
          return;
        }
      }
      const v = current && transition(current, patch);
      if (!v) {
        this.db.exec('COMMIT');
        return;
      }
      if (
        !activeDelegationSet.has(current.status) &&
        activeDelegationSet.has(v.status) &&
        this.wouldCreateDelegationCycle(current.supervisorSessionId, current.childSessionId, id)
      ) {
        throw new PierError(
          'delegation_cycle',
          '不能形成循环托管关系（目标会话已是当前主控会话或其上级）。',
          409,
        );
      }
      const row = this.db
        .prepare(
          `UPDATE matter_delegations
         SET status = ?, auto_rounds = ?, last_child_activity = ?, last_summary = ?,
             escalation_json = ?, escalation_revision = ?,
             escalation_claim_request_id = CASE WHEN ? = 1 THEN NULL ELSE escalation_claim_request_id END,
             pending_callback = ?, pending_since = ?, updated_at = ?, completed_at = ?, callback_revision = ?, callback_json = ?,
             close_reason = ?, rearm_meta_json = ?, stall_watchdog_json = ?, input_rev = input_rev + ?
         WHERE id = ? RETURNING *`,
        )
        .get(
          v.status,
          v.autoRounds,
          v.activity,
          v.summary,
          v.escalation,
          v.escalationRevision,
          Number(v.clearClaim),
          Number(v.pending),
          v.pendingSince,
          v.now,
          v.completedAt,
          v.revision,
          v.json,
          v.closeReason,
          v.rearmMetaJson,
          v.stallWatchdogJson,
          Number(!!patch.bumpInputRev),
          id,
        ) as unknown as DelegationRow;
      const handledToRecord: string[] = [
        ...(patch.consumedInputs ?? []),
        ...(patch.recordHandledRequestIds ?? []),
      ];
      if (patch.clearInputs) {
        const existingInputRows = this.db
          .prepare('SELECT request_id FROM matter_delegation_inputs WHERE delegation_id = ?')
          .all(id) as Array<{ request_id: string }>;
        for (const r of existingInputRows) handledToRecord.push(r.request_id);
      }
      if (patch.consumedInputs?.length)
        this.db
          .prepare(
            `DELETE FROM matter_delegation_inputs WHERE delegation_id=? AND state IN ('dispatching','delivered','unknown')
          AND request_id IN (SELECT value FROM json_each(?))`,
          )
          .run(id, JSON.stringify(patch.consumedInputs));
      if (patch.clearInputs) this.clearDelegationInputs(id);
      if (patch.clearSettledInputs)
        this.db
          .prepare(
            "DELETE FROM matter_delegation_inputs WHERE delegation_id=? AND state!='dispatching'",
          )
          .run(id);
      if (patch.clearUnknown)
        this.db
          .prepare("DELETE FROM matter_delegation_inputs WHERE delegation_id=? AND state='unknown'")
          .run(id);
      if (patch.input) this.upsertDelegationInput(id, patch.input);
      if (handledToRecord.length) this.recordHandledRequests(id, handledToRecord, v.now);
      result = mapDelegation(row);
      released = v.released;
      if (patch.observation && result.status === 'completed') {
        this.db
          .prepare(
            `UPDATE matter_sessions SET work_state='done',updated_at=?
          WHERE session_id=? AND role='member' AND work_state='active'
          AND NOT EXISTS(SELECT 1 FROM matter_delegations WHERE child_session_id=? AND status NOT IN ('completed','cancelled'))`,
          )
          .run(v.now, result.childSessionId, result.childSessionId);
      } else if (patch.restoreMemberWorkState && result.status === 'completed') {
        this.db
          .prepare(
            `UPDATE matter_sessions SET work_state=?,updated_at=?
          WHERE session_id=? AND role='member' AND work_state='active'
          AND NOT EXISTS(SELECT 1 FROM matter_delegations WHERE child_session_id=? AND status NOT IN ('completed','cancelled'))`,
          )
          .run(patch.restoreMemberWorkState, v.now, result.childSessionId, result.childSessionId);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.touch();
    this.callbackReleases.committed(released);
    return result;
  }

  claimEscalationResolution(
    id: string,
    input: {
      escalationRevision: number;
      optionIndex?: number;
      customText?: string;
      target: 'child' | 'supervisor';
      requestId: string;
    },
  ):
    | {
        kind: 'already_resolved';
        alreadyResolved: true;
        delegation: MatterDelegation;
        optionText: string;
      }
    | {
        kind: 'claimed';
        alreadyResolved: false;
        delegation: MatterDelegation;
        optionText: string;
      }
    | {
        kind: 'existing_claim';
        alreadyResolved: false;
        delegation: MatterDelegation;
        claim: {
          requestId: string;
          target: 'child' | 'supervisor';
          optionIndex?: number;
          customText?: string;
          optionText: string;
        };
      } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM matter_delegations WHERE id = ?').get(id) as
        | DelegationRow
        | undefined;
      if (!row) throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
      const delegation = mapDelegation(row);
      if (delegation.escalation?.resolvedRequestId === input.requestId) {
        const sameDecision =
          input.customText !== undefined
            ? delegation.escalation.resolvedOptionIndex === undefined &&
              delegation.escalation.resolution === input.customText.trim()
            : delegation.escalation.resolvedOptionIndex === input.optionIndex;
        if (
          delegation.escalationRevision !== input.escalationRevision ||
          delegation.escalation.resolvedTarget !== input.target ||
          !sameDecision
        ) {
          throw new PierError('request_conflict', '该请求标识已用于不同的拍板参数。', 409);
        }
        this.db.exec('COMMIT');
        return {
          kind: 'already_resolved',
          alreadyResolved: true,
          delegation,
          optionText: delegation.escalation.resolution ?? '',
        };
      }
      if (delegation.status !== 'needs-human') {
        throw new PierError(
          'escalation_already_resolved',
          '该升级项已处理或当前不在待拍板状态。',
          409,
        );
      }
      if (delegation.escalationRevision !== input.escalationRevision) {
        throw new PierError('escalation_revision_mismatch', '升级版本已变更，请刷新后重试。', 409);
      }
      const decision = resolveEscalationDecision(delegation.escalation?.options, input);
      if (row.escalation_claim_request_id) {
        const parsedToken = parseEscalationClaimToken(row.escalation_claim_request_id);
        const claimedRequestId = parsedToken?.requestId ?? row.escalation_claim_request_id;
        const claimedTarget: 'child' | 'supervisor' =
          parsedToken?.target === 'supervisor' || parsedToken?.target === 'child'
            ? parsedToken.target
            : input.target;
        const claimedDecision =
          parsedToken &&
          (parsedToken.optionIndex !== undefined || parsedToken.customText !== undefined)
            ? { optionIndex: parsedToken.optionIndex, customText: parsedToken.customText }
            : input;
        if (
          claimedRequestId === input.requestId &&
          (claimedTarget !== input.target || !isSameEscalationDecision(claimedDecision, input))
        ) {
          throw new PierError('request_conflict', '该请求标识已用于不同的拍板参数。', 409);
        }
        let claimedOptionText: string;
        if (claimedDecision.customText !== undefined) {
          claimedOptionText = claimedDecision.customText;
        } else if (
          typeof claimedDecision.optionIndex === 'number' &&
          Array.isArray(delegation.escalation?.options)
        ) {
          claimedOptionText =
            delegation.escalation.options[claimedDecision.optionIndex]?.trim() ||
            decision.optionText;
        } else {
          claimedOptionText = decision.optionText;
        }
        this.db.exec('COMMIT');
        return {
          kind: 'existing_claim',
          alreadyResolved: false,
          delegation,
          claim: {
            requestId: claimedRequestId,
            target: claimedTarget,
            ...(claimedDecision.optionIndex !== undefined && {
              optionIndex: claimedDecision.optionIndex,
            }),
            ...(claimedDecision.customText !== undefined && {
              customText: claimedDecision.customText,
            }),
            optionText: claimedOptionText,
          },
        };
      }
      const claimToken = buildEscalationClaimToken({
        requestId: input.requestId,
        target: input.target,
        ...decision,
      });
      const claimRes = this.db
        .prepare(
          `UPDATE matter_delegations
           SET escalation_claim_request_id = ?
           WHERE id = ?
             AND status = 'needs-human'
             AND escalation_revision = ?
             AND escalation_claim_request_id IS NULL`,
        )
        .run(claimToken, id, input.escalationRevision);
      if (Number(claimRes.changes) !== 1) {
        throw new PierError(
          'escalation_resolve_in_progress',
          '已有拍板操作正在处理中，请勿重复提交。',
          409,
        );
      }
      this.db.exec('COMMIT');
      return {
        kind: 'claimed',
        alreadyResolved: false,
        delegation,
        optionText: decision.optionText,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseEscalationClaim(
    id: string,
    escalationRevision: number,
    requestId: string,
    target: 'child' | 'supervisor',
    decision: { optionIndex?: number; customText?: string },
  ): void {
    const claimToken = buildEscalationClaimToken({ requestId, target, ...decision });
    this.db
      .prepare(
        `UPDATE matter_delegations
         SET escalation_claim_request_id = NULL
         WHERE id = ? AND escalation_revision = ? AND escalation_claim_request_id = ?`,
      )
      .run(id, escalationRevision, claimToken);
  }

  completeEscalationResolution(
    id: string,
    input: {
      escalationRevision: number;
      requestId: string;
      target: 'child' | 'supervisor';
      optionIndex?: number;
      customText?: string;
      optionText: string;
      childInput?: DelegationInput;
    },
  ): { delegation: MatterDelegation; settled: boolean } {
    const claimToken = buildEscalationClaimToken({
      requestId: input.requestId,
      target: input.target,
      ...(input.customText !== undefined
        ? { customText: input.customText }
        : { optionIndex: input.optionIndex }),
    });
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM matter_delegations WHERE id = ?').get(id) as
        | DelegationRow
        | undefined;
      if (!row) throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
      const current = mapDelegation(row);
      const sameDecision =
        input.customText !== undefined
          ? current.escalation?.resolvedOptionIndex === undefined &&
            current.escalation?.resolution === input.optionText
          : current.escalation?.resolvedOptionIndex === input.optionIndex;
      if (
        current.escalation?.resolvedRequestId === input.requestId &&
        current.escalationRevision === input.escalationRevision &&
        current.escalation.resolvedTarget === input.target &&
        sameDecision
      ) {
        this.db.exec('COMMIT');
        return { delegation: current, settled: false };
      }
      const now = new Date().toISOString();
      const escalation: MatterEscalation = current.escalation
        ? {
            ...current.escalation,
            escalationRevision: input.escalationRevision,
            resolvedAt: now,
            resolution: input.optionText,
            resolvedRequestId: input.requestId,
            resolvedTarget: input.target,
            resolvedOptionIndex: input.optionIndex,
          }
        : {
            reason: current.lastSummary ?? '',
            raisedBy: 'system',
            raisedAt: now,
            escalationRevision: input.escalationRevision,
            resolvedAt: now,
            resolution: input.optionText,
            resolvedRequestId: input.requestId,
            resolvedTarget: input.target,
            resolvedOptionIndex: input.optionIndex,
          };
      const res = this.db
        .prepare(
          `UPDATE matter_delegations
           SET status = 'active',
               auto_rounds = 0,
               pending_callback = 0, pending_since = NULL, callback_revision = callback_revision + 1, callback_json = NULL,
               stall_watchdog_json = ?,
               input_rev = input_rev + ?,
               last_summary = ?,
               escalation_json = ?,
               escalation_claim_request_id = NULL,
               updated_at = ?,
               completed_at = NULL
           WHERE id = ?
             AND status = 'needs-human'
             AND escalation_revision = ?
             AND escalation_claim_request_id = ?`,
        )
        .run(
          JSON.stringify(advanceStallProgress(current.stallWatchdog, now, 'resumed')),
          Number(Boolean(input.childInput)),
          `人工已拍板：${input.optionText}`,
          JSON.stringify(escalation),
          now,
          id,
          input.escalationRevision,
          claimToken,
        );
      if (Number(res.changes) !== 1) {
        throw new PierError('escalation_already_resolved', '该升级项状态已变更。', 409);
      }
      this.db
        .prepare(
          "DELETE FROM matter_delegation_inputs WHERE delegation_id=? AND state!='dispatching'",
        )
        .run(id);
      if (input.childInput) {
        this.upsertDelegationInput(id, input.childInput);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.touch();
    return { delegation: this.requireDelegation(id), settled: true };
  }

  claimDelegationEscalationAlert(
    id: string,
    escalationRevision: number,
    requestId?: string,
  ): EscalationAlertClaimResult {
    return claimDelegationEscalationAlertSqlite(this.db, id, escalationRevision, requestId);
  }

  markDelegationEscalationAlertDelivered(
    id: string,
    escalationRevision: number,
    requestId: string,
  ): boolean {
    return markDelegationEscalationAlertDeliveredSqlite(this.db, id, escalationRevision, requestId);
  }

  markDelegationEscalationAlertFailed(
    id: string,
    escalationRevision: number,
    requestId: string,
  ): boolean {
    return markDelegationEscalationAlertFailedSqlite(this.db, id, escalationRevision, requestId);
  }

  releaseDelegationEscalationAlert(
    id: string,
    escalationRevision: number,
    previousRevision: number | null,
    requestId?: string,
  ): void {
    releaseDelegationEscalationAlertSqlite(
      this.db,
      id,
      escalationRevision,
      previousRevision,
      requestId,
    );
  }

  listUnalertedSystemEscalations(): MatterDelegation[] {
    return listUnalertedSystemEscalationsSqlite(this.db);
  }

  listClaimedEscalationAlerts(): MatterDelegation[] {
    return listClaimedEscalationAlertsSqlite(this.db);
  }

  deleteDelegation(id: string): boolean {
    const res = this.db.prepare('DELETE FROM matter_delegations WHERE id = ?').run(id);
    if (Number(res.changes) > 0) {
      this.touch();
      return true;
    }
    return false;
  }

  listExternalCoordinators(filter?: ListExternalCoordinatorsFilter): ExternalCoordinatorEntry[] {
    return listExternalCoordinatorsSqlite(this.db, filter);
  }

  getExternalCoordinator(id: string): ExternalCoordinatorEntry | undefined {
    return getExternalCoordinatorSqlite(this.db, id);
  }

  createExternalCoordinator(input: CreateExternalCoordinatorInput): ExternalCoordinatorEntry {
    const entry = createExternalCoordinatorSqlite(this.db, input);
    this.touch();
    return entry;
  }

  updateExternalCoordinator(
    id: string,
    input: UpdateExternalCoordinatorInput,
  ): ExternalCoordinatorEntry {
    const entry = updateExternalCoordinatorSqlite(this.db, id, input);
    this.touch();
    return entry;
  }

  deleteExternalCoordinator(id: string): boolean {
    const deleted = deleteExternalCoordinatorSqlite(this.db, id);
    if (deleted) this.touch();
    return deleted;
  }

  recordDirectoryCall(input: RecordDirectoryCallInput): DirectoryCallAudit {
    return recordDirectoryCallSqlite(this.db, input);
  }

  recordDirectoryCallAndSettleClaim(input: RecordDirectoryCallInput): DirectoryCallAudit {
    return recordDirectoryCallAndSettleClaimSqlite(this.db, input);
  }

  getDirectoryCallByRequestId(requestId: string): DirectoryCallAudit | undefined {
    return getDirectoryCallByRequestIdSqlite(this.db, requestId);
  }

  claimDirectoryCall(input: Parameters<typeof claimDirectoryCallSqlite>[1]) {
    return claimDirectoryCallSqlite(this.db, input);
  }

  getDirectoryCallClaim(requestId: string) {
    return getDirectoryCallClaimSqlite(this.db, requestId);
  }

  takeoverDirectoryCallClaim(input: Parameters<typeof takeoverDirectoryCallClaimSqlite>[1]) {
    return takeoverDirectoryCallClaimSqlite(this.db, input);
  }

  updateDirectoryCallClaimProgress(
    input: Parameters<typeof updateDirectoryCallClaimProgressSqlite>[1],
  ): void {
    updateDirectoryCallClaimProgressSqlite(this.db, input);
  }

  releaseDirectoryCallClaim(requestId: string, ownerInstanceId?: string): void {
    releaseDirectoryCallClaimSqlite(this.db, requestId, ownerInstanceId);
  }

  listDirectoryCalls(filter?: ListDirectoryCallsFilter): DirectoryCallAudit[] {
    return listDirectoryCallsSqlite(this.db, filter);
  }

  countRecentPairSentCalls(sessionA: string, sessionB: string, sinceIso: string): number {
    return countRecentPairSentCallsSqlite(this.db, sessionA, sessionB, sinceIso);
  }

  getGlobalMemoryRevision(): number {
    return getGlobalMemoryRevisionSqlite(this.db);
  }

  listGlobalMemories(filter?: ListGlobalMemoriesFilter): GlobalMemoryEntry[] {
    return listGlobalMemoriesSqlite(this.db, filter);
  }

  getGlobalMemory(
    key: string,
    options?: { includeDeleted?: boolean },
  ): GlobalMemoryEntry | undefined {
    return getGlobalMemorySqlite(this.db, key, options);
  }

  upsertGlobalMemory(input: UpsertGlobalMemoryInput): GlobalMemoryEntry {
    const entry = upsertGlobalMemorySqlite(this.db, input);
    this.touch();
    return entry;
  }

  deleteGlobalMemory(
    key: string,
    updatedBy?: string,
  ): { deleted: boolean; entry?: GlobalMemoryEntry } {
    const result = deleteGlobalMemorySqlite(this.db, key, updatedBy);
    if (result.deleted) this.touch();
    return result;
  }

  listGlobalMemoryChangesSince(sinceRevision: number, maxRevision?: number): GlobalMemoryEntry[] {
    return listGlobalMemoryChangesSinceSqlite(this.db, sinceRevision, maxRevision);
  }

  getSessionGlobalMemorySync(sessionId: string): GlobalMemorySyncState | undefined {
    return getSessionGlobalMemorySyncSqlite(this.db, sessionId);
  }

  listSessionGlobalMemorySync(): GlobalMemorySyncState[] {
    return listSessionGlobalMemorySyncSqlite(this.db);
  }

  markSessionGlobalMemorySeen(
    sessionId: string,
    seenRevision: number,
    requestId?: string,
    previousRevision?: number,
  ): GlobalMemorySyncState {
    const state = markSessionGlobalMemorySeenSqlite(
      this.db,
      sessionId,
      seenRevision,
      requestId,
      previousRevision,
    );
    this.touch();
    return state;
  }

  workspaceSnapshot(): MatterWorkspaceSnapshot {
    return {
      enabled: true,
      revision: this.rev,
      matters: this.listMatters({ includeArchived: true }),
      bindings: this.listBindings(),
      delegations: this.listDelegations(),
      memoryCounts: this.memory.countByMatter(),
      globalMemoryCount: countActiveGlobalMemoriesSqlite(this.db),
      globalMemoryRevision: this.getGlobalMemoryRevision(),
    };
  }

  compactWorkspaceSnapshot(): MatterWorkspaceSnapshot {
    const bindings = this.listBindings().map((b) => (b.lastDigest ? { ...b, lastDigest: '' } : b));
    return {
      enabled: true,
      revision: this.rev,
      matters: this.listMatters({ includeArchived: true }),
      bindings,
      delegations: loadCompactDelegationsSqlite(this.db),
      memoryCounts: this.memory.countByMatter(),
      globalMemoryCount: countActiveGlobalMemoriesSqlite(this.db),
      globalMemoryRevision: this.getGlobalMemoryRevision(),
    };
  }

  readTopologySnapshot(): MatterTopologySnapshot {
    return readTopologySnapshotSqlite(this.db);
  }

  loadSettlementInputsForSessions(sessionIds: readonly string[]) {
    return loadSettlementInputsSqlite(this.db, sessionIds);
  }

  getBootstrapOperation(requestId: string) {
    return getBootstrapOperationSqlite(this.db, requestId);
  }

  upsertBootstrapOperation(input: {
    requestId: string;
    matterId: string;
    coordinatorSessionId?: string;
    worktree?: import('./worktree.ts').WorktreeInfo;
  }) {
    return upsertBootstrapOperationSqlite(this.db, input);
  }

  recordPendingSessionGroupSync(input: {
    operationId: string;
    matterId: string;
    matterTitle: string;
    demotedSessionIds: readonly string[];
    toSessionId: string;
    reason: string;
  }) {
    return recordPendingSessionGroupSyncSqlite(this.db, input);
  }

  listPendingSessionGroupSyncs() {
    return listPendingSessionGroupSyncsSqlite(this.db);
  }

  markSessionGroupSyncCompleted(operationId: string) {
    markSessionGroupSyncCompletedSqlite(this.db, operationId);
  }
}
