import {
  compareIsoTimestamps,
  isBlockingSessionActivity,
  isLiveRunningActivity,
  isSessionUnreadByCursor,
  sessionRecencyAt,
  type QuotaOverviewItem,
  type Session,
  type SessionTopologyInfo,
} from '@ai-pier/core';
import { isQuotaWindowExhausted, normalizeRoutingProvider } from '@ai-pier/core/routing-quota';
import { currentQuotaSnapshot } from './hud-quota-model.ts';

/** Normalized HUD status, listed in display priority order. */
export const hudSessionStatuses = ['waiting', 'unread', 'working', 'cooldown', 'idle'] as const;
export type HudSessionStatus = (typeof hudSessionStatuses)[number];

export type HudStatusCounts = Readonly<Record<HudSessionStatus, number>> & {
  readonly total: number;
};

export interface HudCooldown {
  /** Where the cooldown fact came from. */
  source: 'quota' | 'failure';
  /** ISO instant the channel is expected to be usable again, when known. */
  until?: string;
}

export interface HudSessionEntry {
  id: string;
  session: Session;
  status: HudSessionStatus;
  /** Completed after the caller's read cursor (independent of the current status). */
  unread: boolean;
  readAt?: string;
  cooldown?: HudCooldown;
  /** Optional sanitized session topology metadata supplied by active topology providers. */
  topology?: SessionTopologyInfo;
}

export interface ClassifyHudSessionOptions {
  readAt?: string;
  cooldown?: HudCooldown;
  topology?: SessionTopologyInfo;
}

const statusRank: Record<HudSessionStatus, number> = {
  waiting: 0,
  unread: 1,
  working: 2,
  cooldown: 3,
  idle: 4,
};

export function hudStatusRank(status: HudSessionStatus): number {
  return statusRank[status];
}

/** A completed turn newer than the read cursor (a missing cursor means never read). */
export function isSessionUnread(
  session: Pick<Session, 'lastCompletedAt'>,
  readAt: string | undefined,
): boolean {
  return isSessionUnreadByCursor(session.lastCompletedAt, readAt);
}

/**
 * Pure status classifier. Priority: waiting (approval / input) → working
 * (running) → unread (idle with an unseen completion) → cooldown → idle.
 * A running session is never "unread" and an unread result outranks a cooldown
 * because the human can act on it immediately.
 */
export function classifyHudSession(
  session: Session,
  options: ClassifyHudSessionOptions = {},
): HudSessionEntry {
  const state = session.activity?.state;
  const unread = isSessionUnread(session, options.readAt);
  let status: HudSessionStatus;
  if (isBlockingSessionActivity(session.activity)) status = 'waiting';
  else if (isLiveRunningActivity(session.activity)) status = 'working';
  else if (unread && state === 'idle') status = 'unread';
  else if (options.cooldown) status = 'cooldown';
  else status = 'idle';
  return {
    id: session.id,
    session,
    status,
    unread,
    ...(options.readAt !== undefined && { readAt: options.readAt }),
    ...(options.cooldown && { cooldown: options.cooldown }),
    ...(options.topology && { topology: options.topology }),
  };
}

function isFutureInstant(value: string | undefined, now: number): value is string {
  if (!value) return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > now;
}

function laterInstant(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return compareIsoTimestamps(a, b) >= 0 ? a : b;
}

/**
 * Resolve whether a session's channel is in quota cooldown, from either the
 * structured last failure (`quota_exhausted` / `rate_limited` with a future
 * reset) or an exhausted quota overview window owned by the same channel.
 * Local sessions (no `device`) only match overview items for `localDeviceId`.
 */
export function resolveSessionCooldown(
  session: Session,
  quotaItems: readonly QuotaOverviewItem[],
  options: { now: number; localDeviceId?: string },
): HudCooldown | undefined {
  const now = options.now;
  const failure = session.lastFailure;
  let failureUntil: string | undefined;
  if (
    session.activity?.state === 'failed' &&
    failure &&
    (failure.kind === 'quota_exhausted' || failure.kind === 'rate_limited')
  ) {
    if (isFutureInstant(failure.resetsAt, now)) failureUntil = failure.resetsAt;
    else if (!failure.resetsAt) return { source: 'failure' };
  }

  const deviceId = session.device?.id ?? options.localDeviceId;
  let quotaExhausted = false;
  let quotaUntil: string | undefined;
  if (deviceId && quotaItems.length) {
    const provider = normalizeRoutingProvider(session.provider);
    const native = provider === normalizeRoutingProvider(undefined);
    for (const item of quotaItems) {
      if (item.deviceId !== deviceId) continue;
      for (const view of item.views) {
        const owner = view.target.owner;
        const owned = native
          ? owner.kind === 'runtime' && owner.agent === session.agent
          : owner.kind === 'provider' && owner.providerId === provider;
        if (!owned) continue;
        for (const window of currentQuotaSnapshot(view)?.windows ?? []) {
          if (!isQuotaWindowExhausted(window, now)) continue;
          quotaExhausted = true;
          if (isFutureInstant(window.resetsAt, now)) {
            quotaUntil = laterInstant(quotaUntil, window.resetsAt);
          }
        }
      }
    }
  }

  if (quotaExhausted) {
    const until = laterInstant(quotaUntil, failureUntil);
    return { source: 'quota', ...(until && { until }) };
  }
  if (failureUntil) return { source: 'failure', until: failureUntil };
  return undefined;
}

function statusRecency(entry: HudSessionEntry): string {
  const session = entry.session;
  if (entry.status === 'unread') return session.lastCompletedAt ?? sessionRecencyAt(session);
  if (entry.status === 'waiting' || entry.status === 'working') {
    return session.activity?.since ?? sessionRecencyAt(session);
  }
  return sessionRecencyAt(session);
}

/** Strict, stable HUD ordering: status priority, then most recent first, then ID. */
export function compareHudEntries(a: HudSessionEntry, b: HudSessionEntry): number {
  const rank = statusRank[a.status] - statusRank[b.status];
  if (rank !== 0) return rank;
  const recency = compareIsoTimestamps(statusRecency(b), statusRecency(a));
  if (recency !== 0) return recency;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function sortHudEntries(entries: readonly HudSessionEntry[]): HudSessionEntry[] {
  return [...entries].sort(compareHudEntries);
}

export function countHudStatuses(entries: readonly HudSessionEntry[]): HudStatusCounts {
  const counts = { waiting: 0, unread: 0, working: 0, cooldown: 0, idle: 0, total: 0 };
  for (const entry of entries) {
    counts[entry.status] += 1;
    counts.total += 1;
  }
  return counts;
}

export interface DeriveHudEntriesInput {
  sessions: readonly Session[];
  readCursors: Readonly<Record<string, string>>;
  quotaItems: readonly QuotaOverviewItem[];
  topology?: Readonly<Record<string, SessionTopologyInfo>>;
  now: number;
  localDeviceId?: string;
  /** Archived sessions are excluded by default. */
  includeArchived?: boolean;
}

/** Classify and sort a full catalog in one pass. */
export function deriveHudEntries(input: DeriveHudEntriesInput): HudSessionEntry[] {
  const entries: HudSessionEntry[] = [];
  for (const session of input.sessions) {
    if (session.archived && !input.includeArchived) continue;
    const readAt = Object.hasOwn(input.readCursors, session.id)
      ? input.readCursors[session.id]
      : undefined;
    const topology =
      input.topology && Object.hasOwn(input.topology, session.id)
        ? input.topology[session.id]
        : undefined;
    const cooldown = resolveSessionCooldown(session, input.quotaItems, {
      now: input.now,
      ...(input.localDeviceId && { localDeviceId: input.localDeviceId }),
    });
    entries.push(
      classifyHudSession(session, {
        ...(readAt !== undefined && { readAt }),
        ...(cooldown && { cooldown }),
        ...(topology && { topology }),
      }),
    );
  }
  return entries.sort(compareHudEntries);
}
