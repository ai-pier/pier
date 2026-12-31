import { normalizeActivityTransientNotice } from './activity-transient-notice.ts';
import type { Session, SessionList, SourceIssue } from './index.ts';
export * from './stream-delta/contracts.ts';

export type CatalogProjection = 'compact-v1';

export type CatalogChangeOp = 'upsert' | 'remove';

export interface CatalogUpsertChange {
  revision: number;
  op: 'upsert';
  sessionId: string;
  cwd?: string;
  session: Session;
  recordedAt: string;
}

export interface CatalogRemoveChange {
  revision: number;
  op: 'remove';
  sessionId: string;
  cwd?: string;
  recordedAt: string;
}

export type CatalogChangeEntry = CatalogUpsertChange | CatalogRemoveChange;

export type CatalogFullSyncReason =
  | 'cursor_expired'
  | 'revision_reset'
  | 'scope_changed'
  | 'change_log_unavailable';

export interface CatalogDeltaResponse {
  mode: 'delta';
  baseRevision: number;
  revision: number;
  changes: CatalogChangeEntry[];
  fullSyncRequired?: false;
  /** True when more complete revision pages exist beyond `revision` up to `latestRevision`. */
  hasMore?: boolean;
  latestRevision?: number;
  projection?: CatalogProjection;
  catalog?: SessionList['catalog'];
  machineId?: string;
}

export interface CatalogFullSyncResponse extends SessionList {
  mode: 'snapshot';
  fullSyncRequired: true;
  reason: CatalogFullSyncReason;
  revision: number;
  projection?: CatalogProjection;
  machineId?: string;
}

export interface CatalogPatchEvent {
  baseRevision: number;
  revision: number;
  changes: CatalogChangeEntry[];
  fullSyncRequired?: boolean;
  reason?: CatalogFullSyncReason;
}

export type CatalogListOrDelta = SessionList | CatalogDeltaResponse | CatalogFullSyncResponse;

export function isCatalogDeltaResponse(value: unknown): value is CatalogDeltaResponse {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { mode?: unknown; changes?: unknown; revision?: unknown };
  return (
    candidate.mode === 'delta' &&
    Array.isArray(candidate.changes) &&
    typeof candidate.revision === 'number'
  );
}

export function isCatalogFullSyncResponse(value: unknown): value is CatalogFullSyncResponse {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { fullSyncRequired?: unknown; sessions?: unknown };
  return candidate.fullSyncRequired === true && Array.isArray(candidate.sessions);
}

const COMPACT_TITLE_MAX_CHARS = 160;
const COMPACT_FAILURE_MESSAGE_MAX_CHARS = 200;
const COMPACT_FOCUS_TEXT_MAX_CHARS = 140;

function trimCompactText(value: string | undefined, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars - 1) + '…';
}

/**
 * Project a `Session` into a compact first-screen wire representation (`compact-v1`).
 * Preserves all identity, routing, activity, permission, and device semantics while
 * stripping verbose failure diagnostics and redundant empty fields so large catalogs
 * stay well within first-screen payload budgets.
 */
export function projectCompactSession(session: Session): Session {
  const activity = session.activity;
  const compactFocus = activity.focus
    ? {
        ...activity.focus,
        text: trimCompactText(activity.focus.text, COMPACT_FOCUS_TEXT_MAX_CHARS) ?? '',
      }
    : undefined;
  const compactWaiting =
    activity.waiting && activity.waiting.length > 0 ? activity.waiting : undefined;
  const compactTransientNotice = normalizeActivityTransientNotice(activity);
  const compactActivity: Session['activity'] = {
    state: activity.state,
    ...(activity.since ? { since: activity.since } : {}),
    ...(activity.activeTool ? { activeTool: activity.activeTool } : {}),
    ...(typeof activity.queuedCount === 'number' && activity.queuedCount > 0
      ? { queuedCount: activity.queuedCount }
      : {}),
    ...(compactFocus && compactFocus.text ? { focus: compactFocus } : {}),
    ...(compactWaiting ? { waiting: compactWaiting } : {}),
    ...(compactTransientNotice ? { transientNotice: compactTransientNotice } : {}),
  };

  const compactFailure = session.lastFailure
    ? {
        ...session.lastFailure,
        detail:
          trimCompactText(session.lastFailure.detail, COMPACT_FAILURE_MESSAGE_MAX_CHARS) ??
          session.lastFailure.detail,
      }
    : undefined;

  const compact: Session = {
    id: session.id,
    nativeId: session.nativeId,
    agent: session.agent,
    ...(session.agentLabel ? { agentLabel: session.agentLabel } : {}),
    cwd: session.cwd,
    title: trimCompactText(session.title, COMPACT_TITLE_MAX_CHARS) ?? session.title,
    updatedAt: session.updatedAt,
    ...(session.recencyAt ? { recencyAt: session.recencyAt } : {}),
    activity: compactActivity,
    ...(session.customTitle ? { customTitle: session.customTitle } : {}),
    ...(session.archived ? { archived: true } : {}),
    ...(session.visibility ? { visibility: session.visibility } : {}),
    ...(session.ephemeral ? { ephemeral: true } : {}),
    ...(session.maxPermissionMode ? { maxPermissionMode: session.maxPermissionMode } : {}),
    ...(session.provider ? { provider: session.provider } : {}),
    ...(session.pierMcp ? { pierMcp: session.pierMcp } : {}),
    ...(session.model ? { model: session.model } : {}),
    ...(session.effort ? { effort: session.effort } : {}),
    ...(session.serviceTier ? { serviceTier: session.serviceTier } : {}),
    ...(session.device ? { device: session.device } : {}),
    ...(compactFailure ? { lastFailure: compactFailure } : {}),
    ...(session.lastCompletedAt ? { lastCompletedAt: session.lastCompletedAt } : {}),
  };
  return compact;
}

export function projectCompactCatalog(
  list: SessionList & { machineId?: string },
  options?: { limit?: number },
): SessionList & {
  machineId?: string;
  projection: CatalogProjection;
  total: number;
  hasMore?: boolean;
} {
  const total = list.sessions.length;
  const limit =
    typeof options?.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.trunc(options.limit)
      : undefined;
  const sliced =
    limit !== undefined && total > limit ? list.sessions.slice(0, limit) : list.sessions;
  const compactSessions = sliced.map(projectCompactSession);
  const compactIssues: SourceIssue[] = list.issues;
  return {
    ...list,
    sessions: compactSessions,
    issues: compactIssues,
    projection: 'compact-v1',
    total,
    ...(limit !== undefined && total > limit ? { hasMore: true } : {}),
  };
}
