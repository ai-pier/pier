import type { DatabaseSync } from 'node:sqlite';
import { quotaScopeSchema } from '../quota-schema.ts';
import { nativeProviderId, providerIdPattern, type LocalQuotaScope } from '@ai-pier/core';

export type SessionProviderProvenance =
  | { channel: 'native' }
  | { channel: 'provider'; providerId: string }
  | { channel: 'unknown'; reason: 'missing-provenance' };

/** The sole legacy boundary: an absent row is unknown, never an implicit native launch. */
export function sessionProviderProvenance(
  providerId: string | undefined,
): SessionProviderProvenance {
  if (providerId === undefined) return { channel: 'unknown', reason: 'missing-provenance' };
  if (providerId === nativeProviderId) return { channel: 'native' };
  if (!providerIdPattern.test(providerId))
    throw new Error('Invalid persisted session provider provenance');
  return { channel: 'provider', providerId };
}
export function explicitSessionProvider(providerId: string): string {
  if (!providerIdPattern.test(providerId))
    throw new Error('A launch requires explicit valid provider provenance');
  return providerId;
}

export function encodeSessionQuotaScope(scope: LocalQuotaScope | undefined): string | null {
  return scope === undefined ? null : JSON.stringify(quotaScopeSchema.parse(scope));
}
export function decodeSessionQuotaScope(value: unknown): LocalQuotaScope | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('Invalid persisted session quota scope');
  return quotaScopeSchema.parse(JSON.parse(value));
}
/** Atomic upgrade leaves all historical records unverified; no account inference or backfill. */
export function migrateSessionProviderQuotaScope(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(session_providers)').all();
    if (!columns.some((column) => column.name === 'quota_scope'))
      db.exec('ALTER TABLE session_providers ADD COLUMN quota_scope TEXT');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
