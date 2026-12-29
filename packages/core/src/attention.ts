import type { Session } from './index.ts';

/** Failed turns older than 72 hours stop triggering the "Needs Attention" triage queue. */
export const FAILED_ATTENTION_WINDOW_MS = 72 * 60 * 60 * 1000;

export type AttentionReason = 'waiting-approval' | 'waiting-input' | 'failed' | (string & {});

export type AttentionSeverity = 'urgent' | 'warning' | 'info';

export interface AttentionItem {
  /** Stable item identifier (e.g. `session:<sessionId>` or `plugin:<pluginId>:<id>`). */
  id: string;
  /** Origin of this attention item: `'core'` for native session triage or `<pluginId>`. */
  source: 'core' | (string & {});
  /** Machine-readable attention kind (`waiting-approval`, `waiting-input`, `failed`, or plugin-defined). */
  reason: AttentionReason;
  /** Priority level for ordering and visual emphasis. */
  severity: AttentionSeverity;
  /** Concise human-readable title. */
  title: string;
  /** Optional supporting detail or escalation explanation. */
  summary?: string;
  /** Optional related Pier session ID. */
  sessionId?: string;
  /** Optional plugin-owned resource ID. */
  resourceId?: string;
  /** Optional parent/container resource ID for plugin items. */
  parentResourceId?: string;
  /** Event watermark timestamp (ISO-8601). */
  at: string;
  /** Whether the caller can dismiss this item via `/api/attention/dismiss`. */
  dismissible?: boolean;
  /** Optional structured metadata for UI or external host consumers. */
  metadata?: Record<string, unknown>;
}

export interface AttentionSnapshot {
  /** ISO-8601 generation timestamp. */
  generatedAt: string;
  /** Total active attention items in this snapshot. */
  total: number;
  /** Active attention items ordered by severity and recency. */
  items: AttentionItem[];
  /** Caller's dismissal watermarks (`sessionId -> stamp`). */
  dismissals: Record<string, string>;
}

export interface ComputeSessionAttentionOptions {
  dismissals?: Readonly<Record<string, string>>;
  sessionIds?: readonly string[];
  now?: number;
}

/**
 * Watermark of the failure/interruption event itself.
 * Prefer `activity.since` over `session.updatedAt` so subsequent non-turn metadata writes
 * do not resurrect an already-dismissed failure.
 */
export function attentionEventStamp(session: Pick<Session, 'activity' | 'updatedAt'>): string {
  const since =
    session.activity.state === 'failed' || session.activity.state === 'interrupted'
      ? session.activity.since
      : undefined;
  return since || session.updatedAt || '';
}

export function isRecentFailedSession(
  session: Pick<Session, 'activity' | 'updatedAt'>,
  now = Date.now(),
): boolean {
  if (session.activity.state !== 'failed') return false;
  const stamp = attentionEventStamp(session);
  if (!stamp) return true;
  const at = Date.parse(stamp);
  if (!Number.isFinite(at)) return true;
  return now - at <= FAILED_ATTENTION_WINDOW_MS;
}

export function isDismissibleAttention(session: Pick<Session, 'activity'>): boolean {
  const state = session.activity.state;
  return state === 'failed' || state === 'interrupted';
}

export function isSessionAttentionDismissed(
  session: Pick<Session, 'id' | 'activity' | 'updatedAt'>,
  dismissals?: Readonly<Record<string, string>>,
): boolean {
  if (!dismissals || !isDismissibleAttention(session)) return false;
  const stamp = dismissals[session.id];
  if (!stamp) return false;
  const eventStamp = attentionEventStamp(session);
  if (!eventStamp) return true;
  return stamp >= eventStamp;
}

export function canArchiveSession(session: Pick<Session, 'activity'>): boolean {
  const state = session.activity.state;
  return state === 'idle' || state === 'failed' || state === 'interrupted';
}

export function isAttentionSession(
  session: Pick<Session, 'id' | 'activity' | 'updatedAt' | 'archived'>,
  dismissals?: Readonly<Record<string, string>>,
  now = Date.now(),
): boolean {
  if (session.archived && canArchiveSession(session)) return false;
  const state = session.activity.state;
  if (state === 'waiting-approval' || state === 'waiting-input') return true;
  // Manually paused/interrupted turns and stale (>72h) failures stay visible on their own row,
  // but do not clutter the active triage queue or badge.
  if (state === 'failed') {
    return isRecentFailedSession(session, now) && !isSessionAttentionDismissed(session, dismissals);
  }
  return false;
}

/**
 * Evaluates whether a session requires attention after merging plugin-provided attention IDs
 * and plugin-declared failure-suppression IDs (which only silence historical `failed` remnants,
 * never live `waiting-approval`, `waiting-input`, or plugin attention signals).
 */
export function isEffectiveAttentionSession(
  session: Pick<Session, 'id' | 'activity' | 'updatedAt' | 'archived'>,
  options?: {
    dismissals?: Readonly<Record<string, string>>;
    pluginAttentionIds?: ReadonlySet<string>;
    suppressedFailureIds?: ReadonlySet<string>;
    now?: number;
  },
): boolean {
  if (options?.pluginAttentionIds?.has(session.id)) return true;
  if (session.activity.state === 'failed' && options?.suppressedFailureIds?.has(session.id)) {
    return false;
  }
  return isAttentionSession(session, options?.dismissals, options?.now);
}

const severityRank: Record<AttentionSeverity, number> = {
  urgent: 0,
  warning: 1,
  info: 2,
};

export function sortAttentionItems(items: readonly AttentionItem[]): AttentionItem[] {
  return [...items].sort((a, b) => {
    const rankDiff = (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    const atDiff = (b.at || '').localeCompare(a.at || '');
    if (atDiff !== 0) return atDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Pure, framework-agnostic computation of Core session attention items.
 * Covers `waiting-approval`, `waiting-input`, and non-dismissed `failed` sessions within 72 hours.
 */
export function computeSessionAttention(
  sessions: readonly Session[],
  options: ComputeSessionAttentionOptions = {},
): AttentionItem[] {
  const now = options.now ?? Date.now();
  const filter = options.sessionIds !== undefined ? new Set(options.sessionIds) : undefined;
  const items: AttentionItem[] = [];
  for (const session of sessions) {
    if (filter && !filter.has(session.id)) continue;
    if (!isAttentionSession(session, options.dismissals, now)) continue;
    const state = session.activity.state;
    const isFailed = state === 'failed';
    const at = isFailed
      ? attentionEventStamp(session)
      : session.activity.since || session.updatedAt || '';
    items.push({
      id: 'session:' + session.id,
      source: 'core',
      reason: state,
      severity: isFailed ? 'warning' : 'urgent',
      title: session.title || session.id,
      sessionId: session.id,
      at,
      dismissible: isFailed,
      metadata: {
        agent: session.agent,
        ...(session.agentLabel && { agentLabel: session.agentLabel }),
        cwd: session.cwd,
        ...(session.device && {
          deviceId: session.device.id,
          deviceName: session.device.name,
          deviceOnline: session.device.online,
        }),
      },
    });
  }
  return sortAttentionItems(items);
}
