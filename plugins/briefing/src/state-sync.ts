import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { briefingLimits, type BriefingItem } from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';

const MAX_RECONCILE_PAGES = 10;

export interface ReconcileInboxStateResult {
  resolvedByRead: number;
  resolvedByArchive: number;
  skippedQueueCount: number;
  changed: boolean;
}

export function parseValidTimestampMs(raw?: string): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Best-effort write-back to Core's persistent read cursors after an inbox item is
 * resolved/dismissed/replied by the user. Never rolls back the already-persisted inbox action.
 */
export async function markSessionsReadSafe(
  host: PierPluginServerHost,
  sessionIds: readonly string[],
  ownerId: string,
): Promise<void> {
  if (!host.markSessionsRead || sessionIds.length === 0) return;
  const unique = [...new Set(sessionIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return;
  try {
    await host.markSessionsRead(unique, { principalId: ownerId });
  } catch (err) {
    host.log('warn', 'pier.briefing.mark_sessions_read_failed', {
      ownerId,
      sessionIds: unique,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Resolves open/snoozed items and skips queued triage entries for a session across all known
 * owners (optionally excluding the active turnId so current-turn items are never touched).
 */
export async function resolveSessionItemsAcrossOwners(input: {
  store: BriefingStoreLike;
  sessionId: string;
  resolvedBy: string;
  nowIso: string;
  defaultOwnerId?: string;
  explicitOwner?: string;
  excludeTurnId?: string;
  onOwnerChanged?(ownerId: string): void;
}): Promise<number> {
  const known = await input.store.listKnownOwners();
  const owners = [
    ...new Set([
      input.defaultOwnerId ?? 'admin',
      ...(input.explicitOwner ? [input.explicitOwner] : []),
      ...known,
    ]),
  ];
  let totalResolved = 0;
  for (const owner of owners) {
    const resolved = await input.store.resolveItemsBySession(
      owner,
      input.sessionId,
      input.resolvedBy,
      {
        ...(input.excludeTurnId && { excludeTurnId: input.excludeTurnId }),
        resolvedAt: input.nowIso,
      },
    );
    const skipped = await input.store.skipQueuedTriageBySession(
      owner,
      input.sessionId,
      input.nowIso,
      input.excludeTurnId ? { excludeTurnId: input.excludeTurnId } : undefined,
    );
    if (resolved > 0 || skipped > 0) {
      totalResolved += resolved;
      input.onOwnerChanged?.(owner);
    }
  }
  return totalResolved;
}

export async function isSessionArchivedInEvent(
  host: PierPluginServerHost,
  sessionId: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  if (typeof payload.archived === 'boolean') return payload.archived;
  const rawSession = payload.session;
  if (rawSession && typeof rawSession === 'object' && !Array.isArray(rawSession)) {
    const archived = (rawSession as Record<string, unknown>).archived;
    if (typeof archived === 'boolean') return archived;
  }
  try {
    const list = await host.listSessions();
    return list.sessions.find((s) => s.id === sessionId)?.archived === true;
  } catch (err) {
    host.log('warn', 'pier.briefing.session_updated_archive_check_failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function listActiveInboxItems(
  store: BriefingStoreLike,
  ownerId: string,
): Promise<BriefingItem[]> {
  const pageSize = briefingLimits.maxListLimit;
  const all: BriefingItem[] = [];
  for (let page = 0; page < MAX_RECONCILE_PAGES; page += 1) {
    const batch = await store.listItems({
      ownerId,
      statuses: ['open', 'snoozed'],
      limit: pageSize,
      offset: page * pageSize,
    });
    all.push(...batch);
    if (batch.length < pageSize) break;
  }
  return all;
}

/**
 * Lightweight, single-flight-deduplicated state synchronizer that reconciles open/snoozed
 * briefing inbox items against Core's persistent read cursors and archived session flags.
 */
export class BriefingStateSynchronizer {
  private readonly host: PierPluginServerHost;
  private readonly store: BriefingStoreLike;
  private readonly now: () => number;
  private readonly defaultOwnerId: string;
  private readonly inFlight = new Map<string, Promise<ReconcileInboxStateResult>>();

  constructor(
    host: PierPluginServerHost,
    store: BriefingStoreLike,
    now: () => number = Date.now,
    defaultOwnerId = 'admin',
  ) {
    this.host = host;
    this.store = store;
    this.now = now;
    this.defaultOwnerId = defaultOwnerId;
  }

  reconcileInboxState(
    ownerId: string,
    options?: { notifyWorkspace?: boolean },
  ): Promise<ReconcileInboxStateResult> {
    const existing = this.inFlight.get(ownerId);
    if (existing) return existing;
    const task = this.runReconcile(ownerId, options?.notifyWorkspace !== false).finally(() => {
      if (this.inFlight.get(ownerId) === task) {
        this.inFlight.delete(ownerId);
      }
    });
    this.inFlight.set(ownerId, task);
    return task;
  }

  async reconcileAllKnownOwners(): Promise<void> {
    const known = await this.store.listKnownOwners();
    const owners = [...new Set([this.defaultOwnerId, ...known])];
    for (const ownerId of owners) {
      await this.reconcileInboxState(ownerId, { notifyWorkspace: true });
    }
  }

  private async runReconcile(
    ownerId: string,
    notifyWorkspace: boolean,
  ): Promise<ReconcileInboxStateResult> {
    const activeItems = await listActiveInboxItems(this.store, ownerId);
    if (activeItems.length === 0) {
      return { resolvedByRead: 0, resolvedByArchive: 0, skippedQueueCount: 0, changed: false };
    }

    const itemsBySession = new Map<string, BriefingItem[]>();
    for (const item of activeItems) {
      const list = itemsBySession.get(item.sessionId);
      if (list) list.push(item);
      else itemsBySession.set(item.sessionId, [item]);
    }
    const sessionIds = [...itemsBySession.keys()];

    const [cursors, sessionCatalog] = await Promise.all([
      this.readCursorsSafe(ownerId, sessionIds),
      this.listSessionsSafe(),
    ]);

    const archivedSessions = new Set<string>();
    if (sessionCatalog) {
      for (const s of sessionCatalog) {
        if (s.archived) archivedSessions.add(s.id);
      }
    }

    const nowIso = new Date(this.now()).toISOString();
    let resolvedByRead = 0;
    let resolvedByArchive = 0;
    let skippedQueueCount = 0;

    for (const [sessionId, sessionItems] of itemsBySession) {
      const readAtMs = parseValidTimestampMs(cursors[sessionId]);
      const readMatchedIds = new Set<string>();

      if (readAtMs !== undefined) {
        const readAtIso = new Date(readAtMs).toISOString();
        for (const item of sessionItems) {
          const createdAtMs = parseValidTimestampMs(item.createdAt);
          if (createdAtMs !== undefined && readAtMs >= createdAtMs) {
            readMatchedIds.add(item.id);
          }
        }
        if (readMatchedIds.size > 0) {
          resolvedByRead += await this.store.resolveItemsBySession(
            ownerId,
            sessionId,
            'session_read',
            { upToIso: readAtIso, resolvedAt: readAtIso },
          );
          for (const itemId of readMatchedIds) {
            skippedQueueCount += await this.store.skipQueuedTriageByItem(ownerId, itemId, nowIso);
          }
        }
      }

      if (archivedSessions.has(sessionId) && readMatchedIds.size < sessionItems.length) {
        resolvedByArchive += await this.store.resolveItemsBySession(
          ownerId,
          sessionId,
          'session_archived',
          { resolvedAt: nowIso },
        );
        skippedQueueCount += await this.store.skipQueuedTriageBySession(ownerId, sessionId, nowIso);
      }
    }

    const changed = resolvedByRead > 0 || resolvedByArchive > 0 || skippedQueueCount > 0;
    if (changed && notifyWorkspace) {
      this.host.notifyWorkspaceChange();
    }
    return { resolvedByRead, resolvedByArchive, skippedQueueCount, changed };
  }

  private async readCursorsSafe(
    ownerId: string,
    sessionIds: readonly string[],
  ): Promise<Record<string, string>> {
    if (!this.host.readSessionReadCursors || sessionIds.length === 0) return {};
    try {
      const res = await this.host.readSessionReadCursors({ principalId: ownerId, sessionIds });
      return res && typeof res === 'object' ? res : {};
    } catch (err) {
      this.host.log('warn', 'pier.briefing.read_cursors_failed', {
        ownerId,
        error: err instanceof Error ? err.message : String(err),
      });
      return {};
    }
  }

  private async listSessionsSafe(): Promise<readonly { id: string; archived?: boolean }[] | null> {
    try {
      const list = await this.host.listSessions();
      return list.sessions;
    } catch (err) {
      this.host.log('warn', 'pier.briefing.reconcile_list_sessions_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }
}
