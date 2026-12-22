import type { PgSslOption } from './types.ts';

const VALID_PG_PROTOCOLS = new Set(['postgres:', 'postgresql:']);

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

export function validatePostgresConnectionString(connectionString: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('Invalid PostgreSQL connection string: malformed URL');
  }
  if (!VALID_PG_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Invalid PostgreSQL connection string: unsupported protocol "${parsed.protocol}" (expected postgres: or postgresql:)`,
    );
  }
  return parsed;
}
