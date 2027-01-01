import { localPierConfig, requirePrivateStateDirectory } from '@ai-pier/core/local';
import { PierClient } from '@ai-pier/sdk/local';
import { Client } from 'pg';
import { buildPoolConfig } from './postgres.ts';
import { parsePostgresSslEnv, validatePostgresConnectionString } from './postgres-config.ts';
import { postgresTables } from './postgres-schema.ts';
import { readPostgresJournalToken } from './postgres-journal-token.ts';
// Local clients use the same journal as serve. Never create a database or cache a second token.
export async function openPostgresPier(env: NodeJS.ProcessEnv) {
  const { state, port } = localPierConfig(env);
  requirePrivateStateDirectory(state);
  const connectionString = env.PIER_DATABASE_URL?.trim();
  if (!connectionString) throw new Error('Missing PostgreSQL connection string');
  validatePostgresConnectionString(connectionString);
  const tables = postgresTables(env.PIER_DATABASE_SCHEMA?.trim());
  const config = buildPoolConfig({
    stateDir: state,
    connectionString,
    ssl: parsePostgresSslEnv(env.PIER_DATABASE_SSL),
  });
  const db = new Client(config);
  await db.connect();
  try {
    const token = await readPostgresJournalToken(db, tables.journalSettings);
    return new PierClient({ baseUrl: 'http://127.0.0.1:' + port, token });
  } finally {
    await db.end();
  }
}
