import type { DatabaseSync } from 'node:sqlite';
import type { PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  parseValidMatterTimestampMs,
  pickPreferredDelegation,
  trimAsciiWhitespace,
} from './delegation-precedence.ts';
import {
  matterLimits,
  type Matter,
  type MatterDelegation,
  type MatterSessionBinding,
} from './model.ts';
import { mapBinding, mapDelegation, mapMatter } from './store-logic.ts';
import type {
  BindingRow,
  DelegationRow,
  MatterRow,
  SessionSettlementInputs,
} from './store-types.ts';

export const UNASSIGN_CANCEL_DEFAULT_SUMMARY = '会话已移出事项，自动取消未完结托管单。';

const SQLITE_IN_CHUNK_SIZE = 400;
const SQLITE_TERMINAL_PAGE_SIZE = 25;

export interface DelegationChildSettlementInput {
  matterId: string;
  childSessionId: string;
  summary?: string | null;
  now: string;
}

interface SessionRoleStateRow {
  role: string;
  work_state: string;
}

function normalizeSettlementDigest(summary?: string | null): string | undefined {
  const trimmed = summary?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, matterLimits.sessionDigestChars);
}

/**
 * Atomically settles a child member binding inside an active SQLite transaction when one of its
 * delegations transitions into a terminal state (`completed` or `cancelled`).
 *
 * Strictly scoped to `(childSessionId, matterId)` so rebinding to another matter or multi-matter
 * bindings (`preserveFocus: true`) never corrupt unrelated matters or trigger `ambiguous_binding`.
 * Never marks a `coordinator` binding as `done` and never downgrades an already `archived` binding.
 */
export function settleDelegationChildInSqliteTx(
  db: DatabaseSync,
  { matterId, childSessionId, summary, now }: DelegationChildSettlementInput,
): void {
  const binding = db
    .prepare('SELECT role, work_state FROM matter_sessions WHERE session_id = ? AND matter_id = ?')
    .get(childSessionId, matterId) as SessionRoleStateRow | undefined;
  if (!binding) return;

  const hasOpen = Boolean(
    db
      .prepare(
        `SELECT 1 FROM matter_delegations
          WHERE matter_id = ? AND child_session_id = ?
            AND status NOT IN ('completed', 'cancelled')
          LIMIT 1`,
      )
      .get(matterId, childSessionId),
  );

  const nextWorkState =
    binding.role === 'member' && !hasOpen && binding.work_state !== 'archived'
      ? 'done'
      : binding.work_state;
  const digest = normalizeSettlementDigest(summary);
  if (nextWorkState === binding.work_state && digest === undefined) return;

  db.prepare(
    `UPDATE matter_sessions
        SET work_state = ?,
            last_digest = COALESCE(?, last_digest),
            updated_at = ?
      WHERE session_id = ? AND matter_id = ?`,
  ).run(nextWorkState, digest ?? null, now, childSessionId, matterId);
}

/**
 * Postgres counterpart to {@link settleDelegationChildInSqliteTx}; must run inside the same
 * `db.transaction` that updated `matter_delegations` so cancellation and member settlement commit
 * or roll back atomically.
 */
export async function settleDelegationChildInPostgresTx(
  tx: PluginSqlExecutor,
  tables: { sessions: string; delegations: string },
  { matterId, childSessionId, summary, now }: DelegationChildSettlementInput,
): Promise<void> {
  const bindingRes = await tx.query<Record<string, unknown>>(
    `SELECT role, work_state FROM ${tables.sessions}
      WHERE session_id = $1 AND matter_id = $2
      FOR UPDATE`,
    [childSessionId, matterId],
  );
  const rawRow = bindingRes.rows[0];
  if (!rawRow || typeof rawRow.role !== 'string' || typeof rawRow.work_state !== 'string') return;
  const row: SessionRoleStateRow = { role: rawRow.role, work_state: rawRow.work_state };

  const openRes = await tx.query(
    `SELECT 1 FROM ${tables.delegations}
      WHERE matter_id = $1 AND child_session_id = $2
        AND status NOT IN ('completed', 'cancelled')
      LIMIT 1`,
    [matterId, childSessionId],
  );
  const hasOpen = openRes.rows.length > 0;

  const nextWorkState =
    row.role === 'member' && !hasOpen && row.work_state !== 'archived' ? 'done' : row.work_state;
  const digest = normalizeSettlementDigest(summary);
  if (nextWorkState === row.work_state && digest === undefined) return;

  await tx.query(
    `UPDATE ${tables.sessions}
        SET work_state = $1,
            last_digest = COALESCE($2, last_digest),
            updated_at = $3
      WHERE session_id = $4 AND matter_id = $5`,
    [nextWorkState, digest ?? null, now, childSessionId, matterId],
  );
}

function buildIsoEpochMsFnSql(isoEpochMsFn: string): string {
  return `
    CREATE OR REPLACE FUNCTION ${isoEpochMsFn}(raw_ts TEXT)
    RETURNS DOUBLE PRECISION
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
      frac DOUBLE PRECISION := 0;
      tz TEXT;
      tz_sign INT := 1;
      tz_h INT := 0;
      tz_m INT := 0;
      base_ts TIMESTAMP;
      epoch_sec DOUBLE PRECISION;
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
          frac := ('0' || m[7])::DOUBLE PRECISION;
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
      base_ts := make_timestamp(y, mo, d, hh, mi, ss::DOUBLE PRECISION + frac);
      epoch_sec := EXTRACT(EPOCH FROM (base_ts AT TIME ZONE 'UTC')) - tz_sign * (tz_h * 3600 + tz_m * 60);
      RETURN epoch_sec * 1000.0;
    EXCEPTION WHEN others THEN
      RETURN NULL;
    END;
    $fn$;
  `;
}

/**
 * Idempotent PostgreSQL migration v24: installs a schema-scoped IMMUTABLE strict ISO-8601 to
 * UTC epoch-ms helper (matching `parseValidMatterTimestampMs`, rejecting calendar overflows such
 * as `2026-02-30` as NULL) and replaces the text-sorted terminal partial index with a true
 * UTC-epoch expression partial index.
 */
export async function migrateSettlementEpochIndexesPostgresV24(
  tx: PluginSqlExecutor,
  tables: { schema: string; migrations: string; delegations: string; isoEpochMsFn: string },
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 24`,
  );
  if (applied.rows.length) return;

  await tx.query(buildIsoEpochMsFnSql(tables.isoEpochMsFn));

  await tx.query(
    `DROP INDEX IF EXISTS "${tables.schema}"."idx_pier_matters_delegations_matter_child_terminal"`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_matter_child_terminal_epoch
       ON ${tables.delegations}(
         matter_id,
         child_session_id,
         ${tables.isoEpochMsFn}(COALESCE(NULLIF(completed_at, ''), updated_at)) DESC NULLS LAST,
         ${tables.isoEpochMsFn}(updated_at) DESC NULLS LAST,
         ${tables.isoEpochMsFn}(created_at) DESC NULLS LAST,
         id ASC
       )
       WHERE status IN ('completed', 'cancelled')`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 24, '024_delegations_terminal_epoch_index')`,
  );
}

/**
 * Idempotent PostgreSQL migration v25: normalizes whitespace via `btrim()` in the terminal
 * epoch partial index expression.
 */
export async function migrateSettlementEpochIndexesPostgresV25(
  tx: PluginSqlExecutor,
  tables: { schema: string; migrations: string; delegations: string; isoEpochMsFn: string },
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 25`,
  );
  if (applied.rows.length) return;

  await tx.query(
    `DROP INDEX IF EXISTS "${tables.schema}"."idx_pier_matters_delegations_matter_child_terminal_epoch"`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_matter_child_terminal_epoch_v2
       ON ${tables.delegations}(
         matter_id,
         child_session_id,
         ${tables.isoEpochMsFn}(COALESCE(NULLIF(btrim(completed_at), ''), btrim(updated_at))) DESC NULLS LAST,
         ${tables.isoEpochMsFn}(btrim(updated_at)) DESC NULLS LAST,
         ${tables.isoEpochMsFn}(btrim(created_at)) DESC NULLS LAST,
         id ASC
       )
       WHERE status IN ('completed', 'cancelled')`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 25, '025_delegations_terminal_epoch_trim_index')`,
  );
}

/**
 * Idempotent PostgreSQL migration v26: aligns ASCII whitespace trimming (`E' \\t\\r\\n'`) across
 * `pier_matters_iso_epoch_ms` and the terminal epoch partial index so JS, SQLite, and PostgreSQL
 * share the exact same `[ \\t\\r\\n]` normalization set.
 */
export async function migrateSettlementEpochIndexesPostgresV26(
  tx: PluginSqlExecutor,
  tables: { schema: string; migrations: string; delegations: string; isoEpochMsFn: string },
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 26`,
  );
  if (applied.rows.length) return;

  await tx.query(buildIsoEpochMsFnSql(tables.isoEpochMsFn));
  await tx.query(
    `DROP INDEX IF EXISTS "${tables.schema}"."idx_pier_matters_delegations_matter_child_terminal_epoch_v2"`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_matter_child_terminal_epoch_v3
       ON ${tables.delegations}(
         matter_id,
         child_session_id,
         ${tables.isoEpochMsFn}(COALESCE(NULLIF(btrim(completed_at, E' \\t\\r\\n'), ''), btrim(updated_at, E' \\t\\r\\n'))) DESC NULLS LAST,
         ${tables.isoEpochMsFn}(btrim(updated_at, E' \\t\\r\\n')) DESC NULLS LAST,
         ${tables.isoEpochMsFn}(btrim(created_at, E' \\t\\r\\n')) DESC NULLS LAST,
         id ASC
       )
       WHERE status IN ('completed', 'cancelled')`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 26, '026_delegations_terminal_epoch_ascii_trim_index')`,
  );
}

function uniqueNonEmptyIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function chunkIds(ids: readonly string[], size = SQLITE_IN_CHUNK_SIZE): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

/**
 * Targeted O(k log H) SQLite lookup for attention failure-suppression filtering:
 * - Short-circuits with 0 SQL when `sessionIds` is empty.
 * - Filters to focused non-coordinator bindings (`role != 'coordinator'`).
 * - Uses partial open index (`LIMIT 1`) to detect live delegations in O(log H).
 * - Skips terminal delegation queries completely when `workState` is already `done`/`archived`.
 * - For `workState = 'active'` members with no open delegations, scans the UTC-epoch expression
 *   index in bounded pages (usually 1 page / O(log H)), skipping any SQLite-rolled calendar
 *   overflow rows so the selected canonical terminal delegation is 100% identical to a full scan.
 */
export function loadSettlementInputsSqlite(
  db: DatabaseSync,
  sessionIds: readonly string[],
): SessionSettlementInputs {
  const uniqueSessionIds = uniqueNonEmptyIds(sessionIds);
  if (uniqueSessionIds.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const bindings: MatterSessionBinding[] = [];
  for (const batch of chunkIds(uniqueSessionIds)) {
    const placeholders = batch.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT * FROM matter_sessions
          WHERE focused = 1 AND role != 'coordinator' AND session_id IN (${placeholders})`,
      )
      .all(...batch) as unknown as BindingRow[];
    for (const row of rows) bindings.push(mapBinding(row));
  }
  if (bindings.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const matterIds = uniqueNonEmptyIds(bindings.map((b) => b.matterId));
  const matters: Matter[] = [];
  for (const batch of chunkIds(matterIds)) {
    const placeholders = batch.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT * FROM matters WHERE status = 'active' AND id IN (${placeholders})`)
      .all(...batch) as unknown as MatterRow[];
    for (const row of rows) matters.push(mapMatter(row));
  }
  if (matters.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const activeMatterIdSet = new Set(matters.map((m) => m.id));
  const activeBindings = bindings.filter((b) => activeMatterIdSet.has(b.matterId));
  if (activeBindings.length === 0) {
    return { matters, bindings: [], delegations: [] };
  }

  const openStmt = db.prepare(
    `SELECT * FROM matter_delegations
      WHERE matter_id = ? AND child_session_id = ?
        AND status NOT IN ('completed', 'cancelled')
      LIMIT 1`,
  );
  const terminalEpochStmt = db.prepare(
    `SELECT * FROM matter_delegations
      WHERE matter_id = ? AND child_session_id = ?
        AND status IN ('completed', 'cancelled')
      ORDER BY unixepoch(
                 COALESCE(
                   NULLIF(trim(completed_at, char(32, 9, 10, 13)), ''),
                   trim(updated_at, char(32, 9, 10, 13))
                 ),
                 'subsec'
               ) DESC,
               unixepoch(trim(updated_at, char(32, 9, 10, 13)), 'subsec') DESC,
               unixepoch(trim(created_at, char(32, 9, 10, 13)), 'subsec') DESC,
               id ASC
      LIMIT ? OFFSET ?`,
  );

  const delegations: MatterDelegation[] = [];
  for (const binding of activeBindings) {
    const openRow = openStmt.get(binding.matterId, binding.sessionId) as unknown as
      | DelegationRow
      | undefined;
    if (openRow) {
      delegations.push(mapDelegation(openRow));
      continue;
    }
    if (binding.workState === 'done' || binding.workState === 'archived') {
      continue;
    }
    let bestValid: MatterDelegation | undefined;
    let fallbackInvalid: MatterDelegation | undefined;
    let offset = 0;
    while (true) {
      const pageRows = terminalEpochStmt.all(
        binding.matterId,
        binding.sessionId,
        SQLITE_TERMINAL_PAGE_SIZE,
        offset,
      ) as unknown as DelegationRow[];
      if (pageRows.length === 0) break;

      for (const row of pageRows) {
        const mapped = mapDelegation(row);
        const endMs = parseValidMatterTimestampMs(
          trimAsciiWhitespace(mapped.completedAt ?? '') || mapped.updatedAt,
        );
        if (Number.isFinite(endMs)) {
          // Rows arrive strictly ordered by exact UTC epoch DESC; the first valid calendar ISO
          // row is guaranteed to hold the maximum valid terminal timestamp, so short-circuit
          // immediately without scanning remaining equal-epoch rows.
          bestValid = mapped;
          break;
        }
        fallbackInvalid = pickPreferredDelegation(fallbackInvalid, mapped);
      }

      if (bestValid || pageRows.length < SQLITE_TERMINAL_PAGE_SIZE) break;
      offset += SQLITE_TERMINAL_PAGE_SIZE;
    }
    const chosen = bestValid ?? fallbackInvalid;
    if (chosen) delegations.push(chosen);
  }

  return { matters, bindings: activeBindings, delegations };
}

/**
 * Targeted O(k log H) Postgres lookup symmetric with {@link loadSettlementInputsSqlite}.
 * Because `tables.isoEpochMsFn` strictly validates calendar dates and computes UTC epoch ms
 * identically to `parseValidMatterTimestampMs`, `ORDER BY ... DESC NULLS LAST LIMIT 1` returns
 * the exact canonical terminal delegation in a single index seek.
 */
export async function loadSettlementInputsPostgres(
  db: PluginSqlExecutor,
  tables: { matters: string; sessions: string; delegations: string; isoEpochMsFn: string },
  sessionIds: readonly string[],
): Promise<SessionSettlementInputs> {
  const uniqueSessionIds = uniqueNonEmptyIds(sessionIds);
  if (uniqueSessionIds.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const bindingRes = await db.query<BindingRow>(
    `SELECT * FROM ${tables.sessions}
      WHERE focused AND role <> 'coordinator' AND session_id = ANY($1::text[])`,
    [uniqueSessionIds],
  );
  const bindings = bindingRes.rows.map(mapBinding);
  if (bindings.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const matterIds = uniqueNonEmptyIds(bindings.map((b) => b.matterId));
  const matterRes = await db.query<MatterRow>(
    `SELECT * FROM ${tables.matters} WHERE status = 'active' AND id = ANY($1::text[])`,
    [matterIds],
  );
  const matters = matterRes.rows.map(mapMatter);
  if (matters.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const activeMatterIdSet = new Set(matters.map((m) => m.id));
  const activeBindings = bindings.filter((b) => activeMatterIdSet.has(b.matterId));
  if (activeBindings.length === 0) {
    return { matters, bindings: [], delegations: [] };
  }

  const delegations: MatterDelegation[] = [];
  for (const binding of activeBindings) {
    const openRes = await db.query<DelegationRow>(
      `SELECT * FROM ${tables.delegations}
        WHERE matter_id = $1 AND child_session_id = $2
          AND status NOT IN ('completed', 'cancelled')
        LIMIT 1`,
      [binding.matterId, binding.sessionId],
    );
    if (openRes.rows[0]) {
      delegations.push(mapDelegation(openRes.rows[0]));
      continue;
    }
    if (binding.workState === 'done' || binding.workState === 'archived') {
      continue;
    }
    const termRes = await db.query<DelegationRow>(
      `SELECT * FROM ${tables.delegations}
        WHERE matter_id = $1 AND child_session_id = $2
          AND status IN ('completed', 'cancelled')
        ORDER BY ${tables.isoEpochMsFn}(COALESCE(NULLIF(btrim(completed_at, E' \\t\\r\\n'), ''), btrim(updated_at, E' \\t\\r\\n'))) DESC NULLS LAST,
                 ${tables.isoEpochMsFn}(btrim(updated_at, E' \\t\\r\\n')) DESC NULLS LAST,
                 ${tables.isoEpochMsFn}(btrim(created_at, E' \\t\\r\\n')) DESC NULLS LAST,
                 id ASC
        LIMIT 1`,
      [binding.matterId, binding.sessionId],
    );
    if (termRes.rows[0]) {
      delegations.push(mapDelegation(termRes.rows[0]));
    }
  }

  return { matters, bindings: activeBindings, delegations };
}
