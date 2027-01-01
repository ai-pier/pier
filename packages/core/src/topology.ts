export type SessionTopologyRole = 'lead' | 'managed_child' | 'member';

export const sessionTopologyDelegationStatuses = [
  'active',
  'reviewing',
  'waiting_approval',
  'needs_human',
  'completed',
  'paused',
] as const;
export type SessionTopologyDelegationStatus = (typeof sessionTopologyDelegationStatuses)[number];

const SESSION_TOPOLOGY_DELEGATION_STATUS_SET = new Set<string>(sessionTopologyDelegationStatuses);

export const SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH = 120;
export const SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH = 160;

export function isSessionTopologyDelegationStatus(
  raw: unknown,
): raw is SessionTopologyDelegationStatus {
  return typeof raw === 'string' && SESSION_TOPOLOGY_DELEGATION_STATUS_SET.has(raw);
}

export interface SessionTopologyInfo {
  groupId?: string;
  groupTitle?: string;
  ancestorGroupIds?: readonly string[];
  role?: SessionTopologyRole;
  isManagedChild?: boolean;
  /** Optional sanitized semantic accent color name or hex color for visual labeling. */
  accentColor?: string;
  /** Optional short plain-text badge label (max 32 chars). */
  badge?: string;
  /** Optional visible parent/supervising session ID for nested or delegated sessions. */
  parentSessionId?: string;
  /** Optional normalized delegation lifecycle status. */
  delegationStatus?: SessionTopologyDelegationStatus;
  /** Optional sanitized plain-text goal summary (max 120 chars). */
  goalSummary?: string;
  /** Optional sanitized plain-text group summary (max 160 chars). */
  groupSummary?: string;
}

/** Server-side read-only session topology projection with provider availability metadata. */
export interface SessionTopologyOverview {
  readonly available: boolean;
  readonly hasProvider: boolean;
  readonly providerCount: number;
  /** Present and true when one or more registered topology providers failed during this read. */
  readonly degraded?: boolean;
  readonly items: ReadonlyMap<string, SessionTopologyInfo>;
}

export type SessionTopologyEmptyReason = 'no_provider' | 'empty';

/** Read-only session topology projection returned by `GET /api/sessions/topology`. */
export interface SessionTopologyResponse {
  /** True when at least one topology provider is active for this workspace. */
  available: boolean;
  /** True when one or more topology providers are registered on the daemon. */
  hasProvider: boolean;
  /** Number of registered session topology providers. */
  providerCount: number;
  /** Distinguishes missing topology capability from an active provider with no grouped sessions. */
  reason?: SessionTopologyEmptyReason;
  /** Sanitized topology entries keyed by visible session ID. */
  items: Record<string, SessionTopologyInfo>;
}

/** Per-principal, per-plugin JSON state document returned by `GET/PUT /api/plugins/:id/state`. */
export interface PluginStateRecord<T = Record<string, unknown>> {
  state: T | null;
  updatedAt: string | null;
  revision?: number;
}

export interface PluginStateWriteOptions {
  /**
   * Expected current revision for optimistic concurrency control (OCC).
   * - `undefined`: unconditional overwrite (backward-compatible default)
   * - `0`: create-only (fails with 409 `plugin_state_conflict` if a record already exists)
   * - `>= 1`: update only when the stored `revision` matches, incrementing atomically by 1
   */
  expectedRevision?: number;
  signal?: AbortSignal;
}

/** Structured 409 conflict payload returned when `PUT /api/plugins/:id/state` detects a stale revision. */
export interface PluginStateConflictDetails<T = Record<string, unknown>> {
  currentRevision: number;
  currentState: T | null;
  currentUpdatedAt: string | null;
}

/**
 * Extract typed OCC conflict details from a `409 plugin_state_conflict` error
 * (`PierClientError`, `PierError`, or plain error-like object).
 */
export function readPluginStateConflict<
  T extends Record<string, unknown> = Record<string, unknown>,
>(error: unknown): PluginStateConflictDetails<T> | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { code?: unknown; details?: unknown };
  if (candidate.code !== 'plugin_state_conflict') return undefined;
  const details = candidate.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const rec = details as Record<string, unknown>;
  if (
    typeof rec.currentRevision !== 'number' ||
    !Number.isSafeInteger(rec.currentRevision) ||
    rec.currentRevision < 0
  ) {
    return undefined;
  }
  const currentState =
    rec.currentState === null
      ? null
      : typeof rec.currentState === 'object' && !Array.isArray(rec.currentState)
        ? (rec.currentState as T)
        : undefined;
  if (currentState === undefined) return undefined;
  const currentUpdatedAt =
    rec.currentUpdatedAt === null
      ? null
      : typeof rec.currentUpdatedAt === 'string'
        ? rec.currentUpdatedAt
        : undefined;
  if (currentUpdatedAt === undefined) return undefined;
  return {
    currentRevision: rec.currentRevision,
    currentState,
    currentUpdatedAt,
  };
}

/** Returns `true` when `error` is a `409 plugin_state_conflict` with valid conflict details. */
export function isPluginStateConflictError(error: unknown): boolean {
  return readPluginStateConflict(error) !== undefined;
}

export interface SessionDailyActivityItem {
  /** Calendar date in `YYYY-MM-DD` format under the requested `tzOffsetMinutes`. */
  date: string;
  /** Number of persisted `turn.completed` events recorded on this calendar date for visible sessions. */
  completedTurns: number;
  /** Number of distinct visible sessions with at least one `turn.completed` event on this date. */
  activeSessions: number;
}

/**
 * Read-only daily completed-turn statistics returned by `GET /api/sessions/activity-daily`.
 *
 * `tzOffsetMinutes` is the signed offset from UTC in minutes (for example `+480` for UTC+8,
 * `-300` for UTC-5), matching `-new Date().getTimezoneOffset()`.
 */
export interface SessionDailyActivityResponse {
  days: number;
  /** Signed offset from UTC in minutes (`+480` = UTC+8; browser callers pass `-new Date().getTimezoneOffset()`). */
  tzOffsetMinutes: number;
  totalCompletedTurns: number;
  activeDays: number;
  /** Contiguous ascending `days` entries (`YYYY-MM-DD`), zero-filled for inactive days. */
  items: SessionDailyActivityItem[];
}

export interface SessionDailyActivityOptions {
  /** Number of trailing calendar days to return (integer 1..90, default 14). */
  days?: number;
  /** Signed offset from UTC in minutes (integer -840..840, default 0; e.g. `-new Date().getTimezoneOffset()`). */
  tzOffsetMinutes?: number;
  signal?: AbortSignal;
}
