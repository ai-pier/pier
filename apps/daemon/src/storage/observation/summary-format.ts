import type { Session } from '@ai-pier/core';
import { eventHash, failureSignature } from '../event-logic.ts';

export const SUMMARY_FORMAT_KEY = 'summary_format';
export const SUMMARY_MIGRATION_CURSOR_KEY = 'summary_migration_cursor';
export const SUMMARY_MIGRATION_STATS_KEY = 'summary_migration_stats';

/** v0.16.51 summary formula including transient device online/maintenance slots. */
export const SUMMARY_FORMAT_V1 = 1;
/** v0.16.53+ summary formula omitting transient device online/maintenance slots. */
export const SUMMARY_FORMAT_V2 = 2;
export const CURRENT_SUMMARY_FORMAT = SUMMARY_FORMAT_V2;
export const SUMMARY_MIGRATION_BATCH_SIZE = 128;

export interface SummaryMigrationStats {
  migrated: number;
  alreadyCurrent: number;
  unmatched: number;
  missingPayload: number;
  corruptPayload: number;
  casSkipped: number;
  batches: number;
  fromFormat: number;
  toFormat: number;
  completed: boolean;
  skippedAlreadyCurrent?: boolean;
  completedAt?: string;
}

export interface SummaryMigrationOptions {
  /** Maximum rows processed per short transaction (clamped to 1..128). */
  batchSize?: number;
  /** Optional batch cap used in crash-recovery tests to stop cleanly at a batch boundary. */
  maxBatches?: number;
}

/**
 * Exact v0.16.51 summary hash formula (format v1).
 * Preserved solely to prove and migrate pre-v0.16.53 persisted rows against `local_catalog`.
 */
export function sessionSummaryHashV1(session: Session): string {
  return eventHash([
    session.title,
    session.cwd,
    session.updatedAt,
    session.device?.id,
    session.device?.name,
    session.device?.online,
    session.device?.maintenance,
    ...(session.recencyAt ? [['recencyAt', session.recencyAt]] : []),
    ...(session.pierMcp ? [session.pierMcp] : []),
    ...(session.nativeGroups?.length ? [['nativeGroups', session.nativeGroups]] : []),
    ...(session.lastFailure ? [['lastFailure', failureSignature(session.lastFailure)]] : []),
  ]);
}

/**
 * Current summary hash formula (format v2, matching v0.16.53+).
 * Ignores transient device connectivity / maintenance flags.
 */
export function sessionSummaryHashV2(session: Session): string {
  return eventHash([
    session.title,
    session.cwd,
    session.updatedAt,
    session.device?.id,
    session.device?.name,
    ...(session.recencyAt ? [['recencyAt', session.recencyAt]] : []),
    ...(session.pierMcp ? [session.pierMcp] : []),
    ...(session.nativeGroups?.length ? [['nativeGroups', session.nativeGroups]] : []),
    ...(session.lastFailure ? [['lastFailure', failureSignature(session.lastFailure)]] : []),
  ]);
}

export function parseSummaryFormatVersion(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid persisted summary_format metadata: "${raw}"`);
  }
  const version = Number(trimmed);
  if (!Number.isSafeInteger(version) || version < SUMMARY_FORMAT_V1) {
    throw new Error(`Invalid persisted summary_format version: ${raw}`);
  }
  if (version > CURRENT_SUMMARY_FORMAT) {
    throw new Error(
      `Unsupported future summary_format version ${version} (max supported: ${CURRENT_SUMMARY_FORMAT}); refusing to start`,
    );
  }
  return version;
}

export function clampSummaryMigrationBatchSize(batchSize?: number): number {
  if (typeof batchSize !== 'number' || !Number.isFinite(batchSize)) {
    return SUMMARY_MIGRATION_BATCH_SIZE;
  }
  return Math.max(1, Math.min(SUMMARY_MIGRATION_BATCH_SIZE, Math.trunc(batchSize)));
}

export function createInitialMigrationStats(fromFormat = SUMMARY_FORMAT_V1): SummaryMigrationStats {
  return {
    migrated: 0,
    alreadyCurrent: 0,
    unmatched: 0,
    missingPayload: 0,
    corruptPayload: 0,
    casSkipped: 0,
    batches: 0,
    fromFormat,
    toFormat: CURRENT_SUMMARY_FORMAT,
    completed: false,
  };
}

export function parseSavedMigrationStats(
  raw: string | undefined,
  fallbackFromFormat: number,
): SummaryMigrationStats {
  if (!raw) return createInitialMigrationStats(fallbackFromFormat);
  try {
    const parsed = JSON.parse(raw) as Partial<SummaryMigrationStats>;
    if (!parsed || typeof parsed !== 'object') {
      return createInitialMigrationStats(fallbackFromFormat);
    }
    return {
      migrated: Number(parsed.migrated ?? 0) || 0,
      alreadyCurrent: Number(parsed.alreadyCurrent ?? 0) || 0,
      unmatched: Number(parsed.unmatched ?? 0) || 0,
      missingPayload: Number(parsed.missingPayload ?? 0) || 0,
      corruptPayload: Number(parsed.corruptPayload ?? 0) || 0,
      casSkipped: Number(parsed.casSkipped ?? 0) || 0,
      batches: Number(parsed.batches ?? 0) || 0,
      fromFormat: Number(parsed.fromFormat ?? fallbackFromFormat) || fallbackFromFormat,
      toFormat: CURRENT_SUMMARY_FORMAT,
      completed: Boolean(parsed.completed),
      ...(typeof parsed.completedAt === 'string' && { completedAt: parsed.completedAt }),
    };
  } catch {
    return createInitialMigrationStats(fallbackFromFormat);
  }
}

export type StoredSummaryClassification =
  | { action: 'already_current'; currentHash: string }
  | { action: 'migrate'; oldHash: string; newHash: string }
  | { action: 'missing_payload' }
  | { action: 'corrupt_payload' }
  | { action: 'unmatched' };

function parseCatalogSessionPayload(rawPayload: unknown): Session | undefined {
  let candidate: unknown = rawPayload;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return undefined;
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return undefined;
  }
  const obj = candidate as Partial<Session>;
  if (
    typeof obj.title !== 'string' ||
    typeof obj.cwd !== 'string' ||
    typeof obj.updatedAt !== 'string'
  ) {
    return undefined;
  }
  return obj as Session;
}

function reorderKnownObjectKeys<T extends Record<string, unknown>>(
  raw: T,
  preferredKeys: readonly string[],
): T {
  const out: Record<string, unknown> = {};
  for (const key of preferredKeys) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
      out[key] = raw[key];
    }
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(out, key) && raw[key] !== undefined) {
      out[key] = raw[key];
    }
  }
  return out as T;
}

const DEVICE_MAINTENANCE_KEY_ORDER = [
  'state',
  'kind',
  'fromVersion',
  'targetVersion',
  'expectedReturnSec',
  'at',
  'message',
] as const;

const NATIVE_GROUP_KEY_ORDER = ['id', 'name', 'kind'] as const;

/**
 * Restores canonical JS property order for nested objects stored in PostgreSQL `JSONB`
 * (which reorders object keys by length then lexicographically) so exact SHA-256 v1
 * matching succeeds symmetrically on both SQLite TEXT and PostgreSQL JSONB.
 */
function canonicalizeSessionForHash(session: Session): Session | undefined {
  let changed = false;
  let nextDevice = session.device;
  if (session.device?.maintenance && typeof session.device.maintenance === 'object') {
    const canonicalMaint = reorderKnownObjectKeys(
      session.device.maintenance as unknown as Record<string, unknown>,
      DEVICE_MAINTENANCE_KEY_ORDER,
    ) as unknown as NonNullable<Session['device']>['maintenance'];
    nextDevice = { ...session.device, maintenance: canonicalMaint };
    changed = true;
  }
  let nextGroups = session.nativeGroups;
  if (session.nativeGroups?.length) {
    nextGroups = session.nativeGroups.map(
      (group) =>
        reorderKnownObjectKeys(
          group as unknown as Record<string, unknown>,
          NATIVE_GROUP_KEY_ORDER,
        ) as unknown as NonNullable<Session['nativeGroups']>[number],
    );
    changed = true;
  }
  if (!changed) return undefined;
  return {
    ...session,
    ...(nextDevice && { device: nextDevice }),
    ...(nextGroups && { nativeGroups: nextGroups }),
  };
}

/**
 * Classifies one persisted `observed.summary` row strictly against its own
 * persisted `local_catalog.payload` row. Never reads live adapter state so
 * offline real changes are never masked.
 */
export function classifyStoredSummaryMigration(
  observedSummary: string,
  rawPayload: unknown,
): StoredSummaryClassification {
  if (rawPayload === null || rawPayload === undefined) {
    return { action: 'missing_payload' };
  }
  const session = parseCatalogSessionPayload(rawPayload);
  if (!session) {
    return { action: 'corrupt_payload' };
  }
  const currentHash = sessionSummaryHashV2(session);
  if (observedSummary === currentHash) {
    return { action: 'already_current', currentHash };
  }
  const legacyHash = sessionSummaryHashV1(session);
  if (observedSummary === legacyHash) {
    return { action: 'migrate', oldHash: legacyHash, newHash: currentHash };
  }
  const canonical = canonicalizeSessionForHash(session);
  if (canonical) {
    const canonicalCurrent = sessionSummaryHashV2(canonical);
    if (observedSummary === canonicalCurrent) {
      return { action: 'already_current', currentHash: canonicalCurrent };
    }
    const canonicalLegacy = sessionSummaryHashV1(canonical);
    if (observedSummary === canonicalLegacy) {
      return { action: 'migrate', oldHash: canonicalLegacy, newHash: canonicalCurrent };
    }
  }
  return { action: 'unmatched' };
}

/**
 * Extracts a deterministic boolean `archived` state from a persisted `local_catalog` payload.
 * Returns `undefined` when unknown; never fabricates `false`.
 */
export function extractStoredSessionArchived(payload: unknown): boolean | undefined {
  let candidate: unknown = payload;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return undefined;
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return undefined;
  }
  const archived = (candidate as { archived?: unknown }).archived;
  return typeof archived === 'boolean' ? archived : undefined;
}

/**
 * Builds minimal read-only change evidence for `session.updated` events.
 * Includes `payload.archived` ONLY when the session carries a deterministic boolean value.
 */
export function buildSessionUpdatedPayload(
  session: Pick<Session, 'archived'>,
): Record<string, unknown> | undefined {
  if (typeof session.archived === 'boolean') {
    return { archived: session.archived };
  }
  return undefined;
}
