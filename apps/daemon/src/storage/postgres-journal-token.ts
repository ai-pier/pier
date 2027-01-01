import { accessTokenKey } from '@ai-pier/core/local';
import type { SqlExecutor } from './database-options.ts';

export async function readPostgresJournalToken(db: SqlExecutor, settingsTable: string) {
  const result = await db.query<{ value: string }>(
    `SELECT value FROM ${settingsTable} WHERE key = $1`,
    [accessTokenKey],
  );
  const token = result.rows[0]?.value;
  if (!token) throw new Error('Failed to load stored master access token from PostgreSQL');
  return token;
}
