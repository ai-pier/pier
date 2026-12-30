import type { DatabaseSync } from 'node:sqlite';
import type { PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  parseValidMatterTimestampMs,
  pickPreferredDelegation,
  trimAsciiWhitespace,
} from './delegation-precedence.ts';
import { delegationStatuses, type DelegationStatus, type MatterDelegation } from './model.ts';
import { mapDelegation } from './store-logic.ts';
import type { DelegationRow } from './store-types.ts';

export const COMPACT_TERMINAL_GOAL_CHARS = 200;

const SUB_MILLISECOND_ISO_RE = /\.\d{4,}/;

export type CompactTerminalDelegationRow = {
  id: string;
  matter_id: string;
  supervisor_session_id: string;
  child_session_id: string;
  goal: string;
  status: string;
  dispatch_mode: MatterDelegation['dispatchMode'];
  auto_rounds: number | string;
  max_auto_rounds: number | string;
  escalation_revision?: number | string;
  input_rev: number | string;
  pending_callback: number | boolean;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_repo_root: string | null;
  worktree_managed: number | boolean;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

const COMPACT_TERMINAL_COLUMNS = `
  id,
  matter_id,
  supervisor_session_id,
  child_session_id,
  substr(goal, 1, ${COMPACT_TERMINAL_GOAL_CHARS + 1}) AS goal,
  status,
  dispatch_mode,
  auto_rounds,
  max_auto_rounds,
  escalation_revision,
  input_rev,
  pending_callback,
  worktree_path,
  worktree_branch,
  worktree_repo_root,
  worktree_managed,
  created_at,
  updated_at,
  completed_at
`;

const COMPACT_TERMINAL_COLUMNS_ALIASED = `
  d.id,
  d.matter_id,
  d.supervisor_session_id,
  d.child_session_id,
  substr(d.goal, 1, ${COMPACT_TERMINAL_GOAL_CHARS + 1}) AS goal,
  d.status,
  d.dispatch_mode,
  d.auto_rounds,
  d.max_auto_rounds,
  d.escalation_revision,
  d.input_rev,
  d.pending_callback,
  d.worktree_path,
  d.worktree_branch,
  d.worktree_repo_root,
  d.worktree_managed,
  d.created_at,
  d.updated_at,
  d.completed_at
`;

export function truncateCompactGoal(goal: string): string {
  return goal.length > COMPACT_TERMINAL_GOAL_CHARS
    ? `${goal.slice(0, COMPACT_TERMINAL_GOAL_CHARS)}…`
    : goal;
}

export function mapCompactTerminalDelegation(row: CompactTerminalDelegationRow): MatterDelegation {
  const status = (
    delegationStatuses.includes(row.status as DelegationStatus) ? row.status : 'completed'
  ) as DelegationStatus;
  const pendingCallback =
    typeof row.pending_callback === 'boolean'
      ? row.pending_callback
      : Number(row.pending_callback) === 1;
  const worktreeManaged = Boolean(row.worktree_managed);
  return {
    id: row.id,
    matterId: row.matter_id,
    supervisorSessionId: row.supervisor_session_id,
    childSessionId: row.child_session_id,
    goal: truncateCompactGoal(row.goal),
    status,
    ...(row.dispatch_mode !== undefined && { dispatchMode: row.dispatch_mode }),
    autoRounds: Number(row.auto_rounds),
    maxAutoRounds: Number(row.max_auto_rounds),
    escalationRevision: Number(row.escalation_revision ?? 0),
    inputRev: Number(row.input_rev),
    pendingCallback,
    ...(row.worktree_path && { worktreePath: row.worktree_path }),
    ...(row.worktree_branch && { worktreeBranch: row.worktree_branch }),
    ...(row.worktree_repo_root && { worktreeRepoRoot: row.worktree_repo_root }),
    worktreeManaged,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at && { completedAt: row.completed_at }),
  };
}

export function compareCompactTerminalOrder(a: MatterDelegation, b: MatterDelegation): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function timestampNeedsJsParityCheck(ts?: string | null): boolean {
  if (!ts) return false;
  const ms = parseValidMatterTimestampMs(ts);
  if (!Number.isFinite(ms)) return true;
  return SUB_MILLISECOND_ISO_RE.test(ts);
}

function rowNeedsJsPrecedenceReverify(row: CompactTerminalDelegationRow): boolean {
  const effectiveEnd = trimAsciiWhitespace(row.completed_at ?? '') || row.updated_at;
  return (
    timestampNeedsJsParityCheck(effectiveEnd) ||
    timestampNeedsJsParityCheck(row.updated_at) ||
    timestampNeedsJsParityCheck(row.created_at)
  );
}

function buildIsoEpochMsIntFnSql(isoEpochMsIntFn: string): string {
  return `
    CREATE OR REPLACE FUNCTION ${isoEpochMsIntFn}(raw_ts TEXT)
    RETURNS BIGINT
    LANGUAGE plpgsql
    IMMUTABLE
    STRICT
    AS $fn$
    DECLARE
      trimmed TEXT;
      m TEXT[];
      y INT;
      mo INT;
      d INT;
      hh INT := 0;
      mi INT := 0;
      ss INT := 0;
      ms_int INT := 0;
      tz TEXT;
      tz_sign INT := 1;
      tz_h INT := 0;
      tz_m INT := 0;
      base_ts TIMESTAMP;
      epoch_sec BIGINT;
    BEGIN
      trimmed := btrim(raw_ts, E' \\t\\r\\n');
      m := regexp_match(
        trimmed,
        '^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(\\.[0-9]+)?)?(Z|([+-])([0-9]{2}):([0-9]{2}))?)?$'
      );
      IF m IS NULL THEN
        RETURN NULL;
      END IF;
      y := m[1]::INT;
      mo := m[2]::INT;
      d := m[3]::INT;
      IF y < 1 OR mo < 1 OR mo > 12 OR d < 1 OR d > 31 THEN
        RETURN NULL;
      END IF;
      IF m[4] IS NOT NULL THEN
        hh := m[4]::INT;
        mi := m[5]::INT;
        ss := COALESCE(m[6]::INT, 0);
        IF hh > 23 OR mi > 59 OR ss > 59 THEN
          RETURN NULL;
        END IF;
        IF m[7] IS NOT NULL THEN
          -- Truncate fractional seconds to exact integer milliseconds matching JS Date.parse().
          ms_int := substr(rpad(substr(m[7], 2), 3, '0'), 1, 3)::INT;
        END IF;
        tz := m[8];
        IF tz IS NOT NULL AND tz <> 'Z' THEN
          tz_h := m[10]::INT;
          tz_m := m[11]::INT;
          IF tz_h > 23 OR tz_m > 59 THEN
            RETURN NULL;
          END IF;
          IF m[9] = '-' THEN tz_sign := -1; END IF;
        END IF;
      END IF;
      base_ts := make_timestamp(y, mo, d, hh, mi, ss);
      epoch_sec := EXTRACT(EPOCH FROM (base_ts AT TIME ZONE 'UTC'))::BIGINT - tz_sign * (tz_h * 3600 + tz_m * 60);
      RETURN epoch_sec * 1000 + ms_int;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RETURN NULL;
    END;
    $fn$;
  `;
}

/**
 * Ensures SQLite partial indexes covering open delegations (including `needs-human`) and
 * per-tuple compact terminal ranking. Intentionally avoids indexing `worktree_managed` so
 * SQLite column-drop upgrade migrations remain unobstructed.
 */
export function ensureCompactAndAttentionIndexesSqlite(db: DatabaseSync): void {
  db.exec('DROP INDEX IF EXISTS matter_delegations_worktree_terminal');
  db.exec('DROP INDEX IF EXISTS matter_delegations_open_status_updated');
  db.exec(
    `CREATE INDEX IF NOT EXISTS matter_delegations_open_status_updated_v2
       ON matter_delegations(status, updated_at DESC, created_at ASC, id ASC)
       WHERE status NOT IN ('completed', 'cancelled')`,
  );
  db.exec('DROP INDEX IF EXISTS matter_delegations_needs_human');
  db.exec(
    `CREATE INDEX IF NOT EXISTS matter_delegations_needs_human_v2
       ON matter_delegations(updated_at DESC, created_at ASC, id ASC)
       WHERE status = 'needs-human'`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS matter_delegations_compact_terminal_v1
       ON matter_delegations(
         matter_id,
         supervisor_session_id,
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
}

/**
 * Idempotent PostgreSQL migration v27: baseline partial indexes for open/needs-human and
 * worktree-managed terminal queries.
 */
export async function migrateCompactAndAttentionIndexesPostgresV27(
  tx: PluginSqlExecutor,
  tables: { migrations: string; delegations: string; isoEpochMsFn: string },
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 27`,
  );
  if (applied.rows.length) return;

  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_open_status_updated
       ON ${tables.delegations}(status, updated_at DESC, created_at ASC, id ASC)
       WHERE status NOT IN ('completed', 'cancelled')`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_needs_human
       ON ${tables.delegations}(updated_at DESC, created_at ASC, id ASC)
       WHERE status = 'needs-human'`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_worktree_terminal
       ON ${tables.delegations}(updated_at DESC, created_at ASC, id ASC)
       WHERE status IN ('completed', 'cancelled') AND worktree_managed = TRUE`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 27, '027_delegations_compact_and_attention_indexes')`,
  );
}

/**
 * Idempotent PostgreSQL migration v28: installs exact integer-millisecond ISO parser
 * (`pier_matters_iso_epoch_ms_v2`), adds `STORED` generated `BIGINT` epoch columns, and
 * creates a partial index enabling zero-PL/pgSQL recursive loose index scans for `?compact=1`.
 */
export async function migrateCompactAndAttentionIndexesPostgresV28(
  tx: PluginSqlExecutor,
  tables: { schema: string; migrations: string; delegations: string; isoEpochMsIntFn: string },
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 28`,
  );
  if (applied.rows.length) return;

  await tx.query(buildIsoEpochMsIntFnSql(tables.isoEpochMsIntFn));
  await tx.query(
    `DROP INDEX IF EXISTS "${tables.schema}"."idx_pier_matters_delegations_compact_terminal_v1"`,
  );
  await tx.query(
    `ALTER TABLE ${tables.delegations}
       ADD COLUMN IF NOT EXISTS terminal_end_ms BIGINT GENERATED ALWAYS AS (
         ${tables.isoEpochMsIntFn}(
           COALESCE(NULLIF(btrim(completed_at, E' \\t\\r\\n'), ''), btrim(updated_at, E' \\t\\r\\n'))
         )
       ) STORED,
       ADD COLUMN IF NOT EXISTS updated_at_ms BIGINT GENERATED ALWAYS AS (
         ${tables.isoEpochMsIntFn}(btrim(updated_at, E' \\t\\r\\n'))
       ) STORED,
       ADD COLUMN IF NOT EXISTS created_at_ms BIGINT GENERATED ALWAYS AS (
         ${tables.isoEpochMsIntFn}(btrim(created_at, E' \\t\\r\\n'))
       ) STORED`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_compact_terminal_v2
       ON ${tables.delegations}(
         matter_id ASC,
         supervisor_session_id ASC,
         child_session_id ASC,
         terminal_end_ms DESC NULLS LAST,
         updated_at_ms DESC NULLS LAST,
         created_at_ms DESC NULLS LAST,
         id ASC
       )
       WHERE status IN ('completed', 'cancelled')`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 28, '028_delegations_compact_generated_ms_index')`,
  );
}

/**
 * Idempotent PostgreSQL migration v29: narrows `pier_matters_iso_epoch_ms_v2` exception
 * handling from `WHEN others` to expected date parsing errors only.
 */
export async function migrateCompactAndAttentionIndexesPostgresV29(
  tx: PluginSqlExecutor,
  tables: { migrations: string; isoEpochMsIntFn: string },
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 29`,
  );
  if (applied.rows.length) return;

  await tx.query(buildIsoEpochMsIntFnSql(tables.isoEpochMsIntFn));
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 29, '029_narrow_iso_epoch_ms_v2_exceptions')`,
  );
}

/**
 * SQL-level compact delegation projection for SQLite (`?compact=1`), byte-for-byte identical
 * to running `compactWorkspaceSnapshot()` over a full `listDelegations()` scan—including
 * deterministic tie-breaking, sub-millisecond JS truncation, and invalid calendar dates.
 */
export function loadCompactDelegationsSqlite(db: DatabaseSync): MatterDelegation[] {
  const openRows = db
    .prepare(
      `SELECT * FROM matter_delegations
        WHERE status NOT IN ('completed', 'cancelled')
        ORDER BY updated_at DESC, created_at ASC, id ASC`,
    )
    .all() as unknown as DelegationRow[];
  const openDelegations = openRows.map(mapDelegation);
  const seenIds = new Set<string>(openDelegations.map((d) => d.id));

  const worktreeRows = db
    .prepare(
      `SELECT ${COMPACT_TERMINAL_COLUMNS}
         FROM matter_delegations
        WHERE status IN ('completed', 'cancelled') AND worktree_managed = 1
        ORDER BY updated_at DESC, created_at ASC, id ASC`,
    )
    .all() as unknown as CompactTerminalDelegationRow[];
  const worktreeTerminal: MatterDelegation[] = [];
  for (const row of worktreeRows) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    worktreeTerminal.push(mapCompactTerminalDelegation(row));
  }

  const bestRows = db
    .prepare(
      `WITH ranked AS (
         SELECT id,
                ROW_NUMBER() OVER (
                  PARTITION BY matter_id, supervisor_session_id, child_session_id
                  ORDER BY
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
                ) AS rn
           FROM matter_delegations
          WHERE status IN ('completed', 'cancelled')
       )
       SELECT ${COMPACT_TERMINAL_COLUMNS_ALIASED}
         FROM ranked
         JOIN matter_delegations d ON d.id = ranked.id
        WHERE ranked.rn = 1
        ORDER BY d.updated_at DESC, d.created_at ASC, d.id ASC`,
    )
    .all() as unknown as CompactTerminalDelegationRow[];

  let tupleStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  const extraBest: MatterDelegation[] = [];
  let needsResort = false;

  for (const row of bestRows) {
    let resolved: MatterDelegation;
    if (rowNeedsJsPrecedenceReverify(row)) {
      // Exact JS parity fallback ONLY for tuples with sub-ms fractional digits or invalid
      // calendar dates (e.g. `2026-02-30` that SQLite's `unixepoch()` rolls forward).
      tupleStmt ??= db.prepare(
        `SELECT ${COMPACT_TERMINAL_COLUMNS}
           FROM matter_delegations
          WHERE matter_id = ?
            AND supervisor_session_id = ?
            AND child_session_id = ?
            AND status IN ('completed', 'cancelled')`,
      );
      const tupleRows = tupleStmt.all(
        row.matter_id,
        row.supervisor_session_id,
        row.child_session_id,
      ) as unknown as CompactTerminalDelegationRow[];
      let best: MatterDelegation | undefined;
      for (const candidate of tupleRows) {
        best = pickPreferredDelegation(best, mapCompactTerminalDelegation(candidate));
      }
      resolved = best ?? mapCompactTerminalDelegation(row);
      if (resolved.id !== row.id) needsResort = true;
    } else {
      resolved = mapCompactTerminalDelegation(row);
    }
    if (seenIds.has(resolved.id)) continue;
    seenIds.add(resolved.id);
    extraBest.push(resolved);
  }

  if (needsResort) {
    extraBest.sort(compareCompactTerminalOrder);
  }

  return [...openDelegations, ...worktreeTerminal, ...extraBest];
}

/**
 * SQL-level compact delegation projection for PostgreSQL (`?compact=1`), symmetric with
 * {@link loadCompactDelegationsSqlite}. Uses a recursive loose index scan over the `STORED`
 * `BIGINT` epoch columns (zero PL/pgSQL calls at read time) and expects the caller to execute
 * inside a `REPEATABLE READ READ ONLY` transaction for MVCC consistency.
 */
export async function loadCompactDelegationsPostgres(
  tx: PluginSqlExecutor,
  tables: { delegations: string },
): Promise<MatterDelegation[]> {
  const openRes = await tx.query<DelegationRow>(
    `SELECT * FROM ${tables.delegations}
      WHERE status NOT IN ('completed', 'cancelled')
      ORDER BY updated_at DESC, created_at ASC, id ASC`,
  );
  const openDelegations = openRes.rows.map(mapDelegation);
  const seenIds = new Set<string>(openDelegations.map((d) => d.id));

  const worktreeRes = await tx.query<CompactTerminalDelegationRow>(
    `SELECT ${COMPACT_TERMINAL_COLUMNS}
       FROM ${tables.delegations}
      WHERE status IN ('completed', 'cancelled') AND worktree_managed = TRUE
      ORDER BY updated_at DESC, created_at ASC, id ASC`,
  );
  const worktreeTerminal: MatterDelegation[] = [];
  for (const row of worktreeRes.rows) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    worktreeTerminal.push(mapCompactTerminalDelegation(row));
  }

  const bestRes = await tx.query<CompactTerminalDelegationRow>(
    `WITH RECURSIVE t AS (
       (
         SELECT matter_id, supervisor_session_id, child_session_id, id
           FROM ${tables.delegations}
          WHERE status IN ('completed', 'cancelled')
          ORDER BY
            matter_id ASC,
            supervisor_session_id ASC,
            child_session_id ASC,
            terminal_end_ms DESC NULLS LAST,
            updated_at_ms DESC NULLS LAST,
            created_at_ms DESC NULLS LAST,
            id ASC
          LIMIT 1
       )
       UNION ALL
       SELECT nxt.matter_id, nxt.supervisor_session_id, nxt.child_session_id, nxt.id
         FROM t
         JOIN LATERAL (
           SELECT d.matter_id, d.supervisor_session_id, d.child_session_id, d.id
             FROM ${tables.delegations} d
            WHERE d.status IN ('completed', 'cancelled')
              AND (d.matter_id, d.supervisor_session_id, d.child_session_id)
                > (t.matter_id, t.supervisor_session_id, t.child_session_id)
            ORDER BY
              d.matter_id ASC,
              d.supervisor_session_id ASC,
              d.child_session_id ASC,
              d.terminal_end_ms DESC NULLS LAST,
              d.updated_at_ms DESC NULLS LAST,
              d.created_at_ms DESC NULLS LAST,
              d.id ASC
            LIMIT 1
         ) AS nxt ON TRUE
     )
     SELECT ${COMPACT_TERMINAL_COLUMNS_ALIASED}
       FROM t
       JOIN ${tables.delegations} d ON d.id = t.id
      ORDER BY d.updated_at DESC, d.created_at ASC, d.id ASC`,
  );

  const extraBest: MatterDelegation[] = [];
  for (const row of bestRes.rows) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    extraBest.push(mapCompactTerminalDelegation(row));
  }

  return [...openDelegations, ...worktreeTerminal, ...extraBest];
}
