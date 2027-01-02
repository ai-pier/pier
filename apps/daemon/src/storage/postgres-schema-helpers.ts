import { createHash } from 'node:crypto';

export const VALID_POSTGRES_SCHEMA_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/i;

export interface PostgresMigration {
  readonly version: number;
  readonly name: string;
  statements(schema: string): readonly string[];
}

/**
 * Validate a PostgreSQL schema identifier strictly to prevent SQL injection.
 * Defaults to `'public'` when omitted or empty.
 */
export function validatePostgresSchema(schema?: string): string {
  if (schema === undefined) return 'public';
  const trimmed = schema.trim();
  if (!trimmed) {
    throw new Error('Invalid PostgreSQL schema: schema name must not be empty');
  }
  if (!VALID_POSTGRES_SCHEMA_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid PostgreSQL schema "${trimmed}": must match /^[a-z_][a-z0-9_]{0,62}$/i`,
    );
  }
  return trimmed;
}

export function quoteIdent(identifier: string): string {
  if (!VALID_POSTGRES_SCHEMA_PATTERN.test(identifier)) {
    throw new Error(`Invalid PostgreSQL identifier "${identifier}"`);
  }
  return `"${identifier}"`;
}

export function qualifiedTable(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

/** Deterministic signed 64-bit advisory lock key derived from a namespace + name. */
export function advisoryLockKey(namespace: string, key: string): string {
  const hash = createHash('sha256').update(namespace).update('\0').update(key).digest();
  return hash.readBigInt64BE(0).toString();
}
