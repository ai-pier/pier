import { createPostgresHubStorage, normalizePgSslOption } from './postgres.ts';
import { validatePostgresSchema } from './postgres-schema.ts';
import { createSqliteHubStorage } from './sqlite.ts';
import type {
  HubDatabaseOptions,
  PgSslOption,
  PierHubStorage,
  PostgresStorageOptions,
} from './types.ts';

export interface CreateHubStorageInput {
  stateDir: string;
  name?: string;
  /** Explicitly supplied custom or prebuilt Hub storage adapter. */
  storage?: PierHubStorage;
  /** Optional PostgreSQL connection URI (overrides `PIER_DATABASE_URL`). */
  databaseUrl?: string;
  /** Optional structured PostgreSQL configuration (overrides env defaults). */
  database?: HubDatabaseOptions;
  /** Environment variables consulted for `PIER_DATABASE_URL`, `PIER_DATABASE_SCHEMA`, `PIER_DATABASE_SSL`. */
  env?: NodeJS.ProcessEnv;
}

export function parsePostgresSslEnv(raw?: string): PgSslOption | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'false' || normalized === '0' || normalized === 'disable') return 'disable';
  if (normalized === 'true' || normalized === '1' || normalized === 'require') return 'require';
  if (normalized === 'verify-ca' || normalized === 'verify-full' || normalized === 'no-verify') {
    return normalized;
  }
  throw new Error(
    `Invalid PIER_DATABASE_SSL="${raw}": expected disable, require, verify-ca, verify-full, no-verify, true, or false`,
  );
}

/**
 * Resolve and instantiate the configured Hub storage backend (`storage` > `database`/`databaseUrl`/`PIER_DATABASE_URL` > SQLite).
 * Fails fast on any invalid or conflicting configuration — never silently falls back to SQLite.
 */
export function createHubStorage(input: CreateHubStorageInput): PierHubStorage {
  const env = input.env ?? process.env;
  const envUrl = env.PIER_DATABASE_URL?.trim() || undefined;
  const envSchema = env.PIER_DATABASE_SCHEMA?.trim() || undefined;
  const envSsl = parsePostgresSslEnv(env.PIER_DATABASE_SSL);

  if (input.storage) {
    if (input.databaseUrl !== undefined || input.database !== undefined) {
      throw new Error(
        'Invalid storage configuration: cannot combine options.storage with databaseUrl or database',
      );
    }
    return input.storage;
  }

  const explicitUrl = input.databaseUrl?.trim() || undefined;
  if (input.databaseUrl !== undefined && !explicitUrl) {
    throw new Error('Invalid databaseUrl: must not be empty');
  }

  const hasDatabaseConfig = Boolean(explicitUrl || input.database || envUrl);
  if (!hasDatabaseConfig) {
    if (envSchema !== undefined) {
      validatePostgresSchema(envSchema);
    }
    return createSqliteHubStorage({
      stateDir: input.stateDir,
      name: input.name,
    });
  }

  const db = input.database ?? {};
  const connectionString = db.connectionString ?? explicitUrl ?? envUrl;
  const schema = db.schema ?? envSchema;
  const ssl = db.ssl !== undefined ? db.ssl : envSsl;
  if (ssl !== undefined) {
    normalizePgSslOption(ssl);
  }
  if (schema !== undefined) {
    validatePostgresSchema(schema);
  }

  const pgOptions: PostgresStorageOptions = {
    ...db,
    stateDir: input.stateDir,
    ...(input.name !== undefined && { name: input.name }),
    ...(connectionString !== undefined && { connectionString }),
    ...(schema !== undefined && { schema }),
    ...(ssl !== undefined && { ssl }),
  };

  return createPostgresHubStorage(pgOptions);
}
