import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { PostgresMattersTables } from './store-postgres-schema.ts';

export interface MatterEventCursor {
  epoch: string;
  cursor: number;
}

const EVENT_CURSOR_KEY = 'event_cursor';

export function parseMatterEventCursor(raw: string | undefined): MatterEventCursor | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const { epoch, cursor } = parsed as { epoch?: unknown; cursor?: unknown };
    if (
      typeof epoch !== 'string' ||
      !epoch.trim() ||
      typeof cursor !== 'number' ||
      !Number.isSafeInteger(cursor) ||
      cursor < 0
    ) {
      return undefined;
    }
    return { epoch: epoch.trim(), cursor };
  } catch {
    return undefined;
  }
}

function shouldAdvanceCursor(
  existing: MatterEventCursor | undefined,
  next: MatterEventCursor,
): boolean {
  if (!existing) return true;
  if (existing.epoch !== next.epoch) return true;
  return next.cursor > existing.cursor;
}

export function getEventCursorSqlite(db: DatabaseSync): MatterEventCursor | undefined {
  const row = db
    .prepare('SELECT value FROM matter_settings WHERE key = ?')
    .get(EVENT_CURSOR_KEY) as { value?: string } | undefined;
  return parseMatterEventCursor(row?.value);
}

export function saveEventCursorSqlite(db: DatabaseSync, next: MatterEventCursor): void {
  if (!next.epoch.trim() || !Number.isSafeInteger(next.cursor) || next.cursor < 0) return;
  const normalized: MatterEventCursor = { epoch: next.epoch.trim(), cursor: next.cursor };
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = getEventCursorSqlite(db);
    if (shouldAdvanceCursor(existing, normalized)) {
      db.prepare(
        `INSERT INTO matter_settings(key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(EVENT_CURSOR_KEY, JSON.stringify(normalized));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function getEventCursorPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
): Promise<MatterEventCursor | undefined> {
  const { rows } = await db.query<{ value: string }>(
    `SELECT value FROM ${tables.settings} WHERE key = $1`,
    [EVENT_CURSOR_KEY],
  );
  return parseMatterEventCursor(rows[0]?.value);
}

export async function saveEventCursorPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  next: MatterEventCursor,
): Promise<void> {
  if (!next.epoch.trim() || !Number.isSafeInteger(next.cursor) || next.cursor < 0) return;
  const normalized: MatterEventCursor = { epoch: next.epoch.trim(), cursor: next.cursor };
  const serialized = JSON.stringify(normalized);
  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO ${tables.settings}(key, value) VALUES ($1, $2)
       ON CONFLICT(key) DO NOTHING`,
      [EVENT_CURSOR_KEY, serialized],
    );
    const { rows } = await tx.query<{ value: string }>(
      `SELECT value FROM ${tables.settings} WHERE key = $1 FOR UPDATE`,
      [EVENT_CURSOR_KEY],
    );
    const existing = parseMatterEventCursor(rows[0]?.value);
    if (shouldAdvanceCursor(existing, normalized)) {
      await tx.query(`UPDATE ${tables.settings} SET value = $1 WHERE key = $2`, [
        serialized,
        EVENT_CURSOR_KEY,
      ]);
    }
  });
}
