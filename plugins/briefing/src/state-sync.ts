import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { BriefingItem } from './model.ts';
import type { BriefingStoreLike, ExpectedActiveItemTarget } from './store-schema.ts';

const READ_CURSOR_CHUNK_SIZE = 200;
const LIST_SESSIONS_TIMEOUT_MS = 2_000;
const RECONCILE_COOLDOWN_MS = 3_000;
const EMPTY_RECONCILE_RESULT: ReconcileInboxStateResult = {
  resolvedByRead: 0,
  resolvedByArchive: 0,
  skippedQueueCount: 0,
  changed: false,
};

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
 * Best-effort write-back to Core's persistent read cursors after inbox items are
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
  for (let i = 0; i < unique.length; i += READ_CURSOR_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + READ_CURSOR_CHUNK_SIZE);
    try {
      await host.markSessionsRead(chunk, { principalId: ownerId });
    } catch (err) {
      host.log('warn', 'pier.briefing.mark_sessions_read_failed', {
        ownerId,
        sessionIds: chunk,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Writes back read cursors ONLY for candidate sessions that no longer have any open/snoozed items,
 * preventing premature session-wide read cursors from closing sibling active items on the same session.
 */
export async function markSessionsReadIfNoPendingItems(
  host: PierPluginServerHost,
  store: BriefingStoreLike,
  ownerId: string,
  candidateSessionIds: readonly string[],
): Promise<void> {
  if (!host.markSessionsRead || candidateSessionIds.length === 0) return;
  const unique = [...new Set(candidateSessionIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return;
  const stillActive = await store.listActiveItemsBySessionIds(ownerId, unique);
  const busySessions = new Set(stillActive.map((item) => item.sessionId));
  const settled = unique.filter((id) => !busySessions.has(id));
  if (settled.length > 0) {
    await markSessionsReadSafe(host, settled, ownerId);
  }
}

/**
 * Resolves open/snoozed items and skips queued/processing triage entries for a session across all
 * known owners (optionally excluding the active turnId so current-turn items are never touched).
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

/**
 * Atomically progresses a session to a strictly newer turn across all known owners.
 * Rejects blank turnIds or stale/out-of-order cursors so newer open items are never cleared.
 */
export async function progressSessionTurnAcrossOwners(input: {
  store: BriefingStoreLike;
  sessionId: string;
  newTurnId: string;
  resolvedBy: string;
  nowIso: string;
  eventCursor?: number;
  eventAt?: string;
  defaultOwnerId?: string;
  explicitOwner?: string;
  onOwnerChanged?(ownerId: string): void;
}): Promise<number> {
  const trimmed = input.newTurnId.trim();
  if (!trimmed) return 0;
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
    const res = await input.store.progressSessionTurn(
      owner,
      input.sessionId,
      trimmed,
      input.resolvedBy,
      input.nowIso,
      {
        ...(input.eventCursor !== undefined && { eventCursor: input.eventCursor }),
        ...(input.eventAt && { eventAt: input.eventAt }),
      },
    );
    if (res.resolved > 0 || res.skippedQueue > 0) {
      totalResolved += res.resolved;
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

export function isItemReadByCursor(item: BriefingItem, readAtMs: number): boolean {
  const activeSinceMs = parseValidTimestampMs(item.activeSince);
  if (activeSinceMs !== undefined) {
    const createdAtMs = parseValidTimestampMs(item.createdAt);
    const floorMs =
      createdAtMs !== undefined ? Math.max(createdAtMs, activeSinceMs) : activeSinceMs;
    return readAtMs > floorMs;
  }
  const createdAtMs = parseValidTimestampMs(item.createdAt);
  return createdAtMs !== undefined && readAtMs >= createdAtMs;
}

/**
 * Computes a durable `activeSince` floor when a closed item is manually reopened, ensuring it is
 * at least as new as the session's existing read cursor so the next reconciliation won't re-close it.
 */
export async function resolveReopenActiveSinceIso(
  host: PierPluginServerHost,
  ownerId: string,
  sessionId: string,
  nowMs: number = Date.now(),
): Promise<string> {
  let floorMs = nowMs;
  if (host.readSessionReadCursors) {
    try {
      const cursors = await host.readSessionReadCursors({
        principalId: ownerId,
        sessionIds: [sessionId],
      });
      const curMs = parseValidTimestampMs(cursors[sessionId]);
      if (curMs !== undefined && curMs > floorMs) floorMs = curMs;
    } catch (err) {
      host.log('warn', 'pier.briefing.reopen_read_cursor_failed', {
        ownerId,
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return new Date(floorMs).toISOString();
}

/**
 * Single-flight state synchronizer that reconciles all open/snoozed briefing items (without
 * pagination caps) against Core's persistent read cursors and archived session flags using
 * exact millisecond comparison and atomic ID-targeted DB updates.
 */
export class BriefingStateSynchronizer {
  private readonly host: PierPluginServerHost;
  private readonly store: BriefingStoreLike;
  private readonly now: () => number;
  private readonly defaultOwnerId: string;
  private readonly listSessionsTimeoutMs: number;
  private readonly reconcileCooldownMs: number;
  private closed = false;
  private readonly closeWaiters = new Set<() => void>();
  private coldStartPromise: Promise<void> | null = null;
  private seq = 0;
  private globalInvalidatedSeq = 0;
  private readonly lastReconcileAtMs = new Map<string, number>();
  private readonly invalidatedSeq = new Map<string, number>();
  private readonly inFlight = new Map<
    string,
    { startedAtSeq: number; promise: Promise<ReconcileInboxStateResult> }
  >();

  constructor(
    host: PierPluginServerHost,
    store: BriefingStoreLike,
    now: () => number = Date.now,
    defaultOwnerId = 'admin',
    listSessionsTimeoutMs = LIST_SESSIONS_TIMEOUT_MS,
    reconcileCooldownMs = RECONCILE_COOLDOWN_MS,
  ) {
    this.host = host;
    this.store = store;
    this.now = now;
    this.defaultOwnerId = defaultOwnerId;
    this.listSessionsTimeoutMs =
      typeof listSessionsTimeoutMs === 'number' &&
      Number.isFinite(listSessionsTimeoutMs) &&
      listSessionsTimeoutMs > 0
        ? Math.max(10, Math.trunc(listSessionsTimeoutMs))
        : LIST_SESSIONS_TIMEOUT_MS;
    this.reconcileCooldownMs =
      typeof reconcileCooldownMs === 'number' &&
      Number.isFinite(reconcileCooldownMs) &&
      reconcileCooldownMs >= 0
        ? Math.trunc(reconcileCooldownMs)
        : RECONCILE_COOLDOWN_MS;
  }

  private getInvalidatedSeq(ownerId: string): number {
    return Math.max(this.globalInvalidatedSeq, this.invalidatedSeq.get(ownerId) ?? 0);
  }

  invalidateCooldown(ownerId?: string): void {
    const mark = ++this.seq;
    if (ownerId) {
      this.lastReconcileAtMs.delete(ownerId);
      this.invalidatedSeq.set(ownerId, mark);
    } else {
      this.lastReconcileAtMs.clear();
      this.globalInvalidatedSeq = mark;
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
    for (const wake of this.closeWaiters) wake();
    this.closeWaiters.clear();
  }

  async drain(): Promise<void> {
    while (this.coldStartPromise || this.inFlight.size > 0) {
      const pending: Promise<unknown>[] = [];
      if (this.coldStartPromise) pending.push(this.coldStartPromise);
      for (const entry of this.inFlight.values()) pending.push(entry.promise);
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  startColdStart(afterReconcile: () => Promise<void>): void {
    if (this.closed || this.coldStartPromise) return;
    const task = (async () => {
      try {
        await this.reconcileAllKnownOwners();
      } catch (err) {
        if (!this.closed) {
          this.host.log('warn', 'pier.briefing.cold_start_reconcile_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (this.closed) return;
      try {
        await afterReconcile();
      } catch (err) {
        if (!this.closed) {
          this.host.log('warn', 'pier.briefing.cold_start_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();
    const wrapped = task.finally(() => {
      if (this.coldStartPromise === wrapped) this.coldStartPromise = null;
    });
    this.coldStartPromise = wrapped;
  }

  async reconcileInboxState(
    ownerId: string,
    options?: { notifyWorkspace?: boolean; requireFresh?: boolean },
  ): Promise<ReconcileInboxStateResult> {
    if (this.closed) return { ...EMPTY_RECONCILE_RESULT };
    const requireFresh = Boolean(options?.requireFresh);
    if (!requireFresh && this.reconcileCooldownMs > 0) {
      const lastAt = this.lastReconcileAtMs.get(ownerId);
      if (lastAt !== undefined && this.now() - lastAt < this.reconcileCooldownMs) {
        return { ...EMPTY_RECONCILE_RESULT };
      }
    }
    const requestedAtSeq = requireFresh ? ++this.seq : 0;

    while (true) {
      if (this.closed) return { ...EMPTY_RECONCILE_RESULT };
      const existing = this.inFlight.get(ownerId);
      if (existing) {
        const invalidatedAt = this.getInvalidatedSeq(ownerId);
        const staleByInvalidation = invalidatedAt > existing.startedAtSeq;
        const staleByFreshRequest = requireFresh && existing.startedAtSeq < requestedAtSeq;
        if (!staleByInvalidation && !staleByFreshRequest) {
          return existing.promise;
        }
        await existing.promise;
        continue;
      }

      const startedAtSeq = ++this.seq;
      const promise = this.runReconcile(ownerId, options?.notifyWorkspace !== false)
        .then((res) => {
          if (!this.closed && startedAtSeq > this.getInvalidatedSeq(ownerId)) {
            this.lastReconcileAtMs.set(ownerId, this.now());
          }
          return res;
        })
        .finally(() => {
          if (this.inFlight.get(ownerId)?.promise === promise) {
            this.inFlight.delete(ownerId);
          }
        });
      this.inFlight.set(ownerId, { startedAtSeq, promise });
      return promise;
    }
  }

  async reconcileAllKnownOwners(): Promise<void> {
    if (this.closed) return;
    const known = await this.store.listKnownOwners();
    if (this.closed) return;
    const owners = [...new Set([this.defaultOwnerId, ...known])];
    for (const ownerId of owners) {
      if (this.closed) return;
      await this.reconcileInboxState(ownerId, { notifyWorkspace: true });
    }
  }

  private async runReconcile(
    ownerId: string,
    notifyWorkspace: boolean,
  ): Promise<ReconcileInboxStateResult> {
    if (this.closed) return { ...EMPTY_RECONCILE_RESULT };
    const sessionIds = await this.store.listActiveSessionIds(ownerId);
    if (this.closed || sessionIds.length === 0) {
      return { ...EMPTY_RECONCILE_RESULT };
    }

    const [cursors, sessionCatalog, activeItems] = await Promise.all([
      this.readCursorsChunkedSafe(ownerId, sessionIds),
      this.listSessionsSafe(),
      this.store.listActiveItemsBySessionIds(ownerId, sessionIds),
    ]);

    if (this.closed || activeItems.length === 0) {
      return { ...EMPTY_RECONCILE_RESULT };
    }

    const archivedSessions = new Set<string>();
    if (sessionCatalog) {
      for (const s of sessionCatalog) {
        if (s.archived) archivedSessions.add(s.id);
      }
    }

    const readTargetsByTimestamp = new Map<string, ExpectedActiveItemTarget[]>();
    const archivedTargets: ExpectedActiveItemTarget[] = [];

    for (const item of activeItems) {
      const target: ExpectedActiveItemTarget = {
        id: item.id,
        expectedActiveSince: item.activeSince ?? item.createdAt,
      };
      const readAtMs = parseValidTimestampMs(cursors[item.sessionId]);
      if (readAtMs !== undefined && isItemReadByCursor(item, readAtMs)) {
        const readAtIso = new Date(readAtMs).toISOString();
        const group = readTargetsByTimestamp.get(readAtIso);
        if (group) group.push(target);
        else readTargetsByTimestamp.set(readAtIso, [target]);
        continue;
      }
      if (archivedSessions.has(item.sessionId)) {
        archivedTargets.push(target);
      }
    }

    const nowIso = new Date(this.now()).toISOString();
    let resolvedByRead = 0;
    let resolvedByArchive = 0;
    let skippedQueueCount = 0;

    for (const [readAtIso, targets] of readTargetsByTimestamp) {
      if (this.closed) return { ...EMPTY_RECONCILE_RESULT };
      const res = await this.store.resolveItemsByIds(ownerId, targets, 'session_read', readAtIso);
      resolvedByRead += res.resolved;
      skippedQueueCount += res.skippedQueue;
    }

    if (archivedTargets.length > 0) {
      if (this.closed) return { ...EMPTY_RECONCILE_RESULT };
      const res = await this.store.resolveItemsByIds(
        ownerId,
        archivedTargets,
        'session_archived',
        nowIso,
      );
      resolvedByArchive += res.resolved;
      skippedQueueCount += res.skippedQueue;
    }

    const changed = resolvedByRead > 0 || resolvedByArchive > 0 || skippedQueueCount > 0;
    if (changed && notifyWorkspace && !this.closed) {
      this.host.notifyWorkspaceChange();
    }
    return { resolvedByRead, resolvedByArchive, skippedQueueCount, changed };
  }

  private async readCursorsChunkedSafe(
    ownerId: string,
    sessionIds: readonly string[],
  ): Promise<Record<string, string>> {
    if (!this.host.readSessionReadCursors || sessionIds.length === 0) return {};
    const merged: Record<string, string> = {};
    for (let i = 0; i < sessionIds.length; i += READ_CURSOR_CHUNK_SIZE) {
      if (this.closed) return merged;
      const chunk = sessionIds.slice(i, i + READ_CURSOR_CHUNK_SIZE);
      let onClose: (() => void) | undefined;
      try {
        const reqPromise = this.host.readSessionReadCursors({
          principalId: ownerId,
          sessionIds: chunk,
        });
        let closedDuringCall = false;
        void reqPromise.catch((err: unknown) => {
          if (closedDuringCall) {
            this.host.log('warn', 'pier.briefing.read_cursors_failed_after_close', {
              ownerId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
        const res = await Promise.race([
          reqPromise,
          new Promise<null>((resolve) => {
            onClose = () => {
              closedDuringCall = true;
              resolve(null);
            };
            this.closeWaiters.add(onClose);
          }),
        ]);
        if (this.closed) return merged;
        if (res && typeof res === 'object') {
          for (const [k, v] of Object.entries(res)) {
            if (typeof v === 'string') merged[k] = v;
          }
        }
      } catch (err) {
        if (!this.closed) {
          this.host.log('warn', 'pier.briefing.read_cursors_failed', {
            ownerId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (onClose) this.closeWaiters.delete(onClose);
      }
    }
    return merged;
  }

  private async listSessionsSafe(): Promise<readonly { id: string; archived?: boolean }[] | null> {
    if (this.closed) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onClose: (() => void) | undefined;
    let timedOut = false;
    try {
      const listPromise = this.host.listSessions();
      void listPromise.catch((err: unknown) => {
        if (timedOut && !this.closed) {
          this.host.log('warn', 'pier.briefing.reconcile_list_sessions_late_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
      const list = await Promise.race([
        listPromise,
        new Promise<null>((resolve) => {
          onClose = () => resolve(null);
          this.closeWaiters.add(onClose);
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, this.listSessionsTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (this.closed) return null;
      if (timedOut || list === null) {
        this.host.log('warn', 'pier.briefing.reconcile_list_sessions_timeout', {
          timeoutMs: this.listSessionsTimeoutMs,
        });
        return null;
      }
      return list.sessions;
    } catch (err) {
      if (!this.closed) {
        this.host.log('warn', 'pier.briefing.reconcile_list_sessions_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return null;
    } finally {
      if (timer) clearTimeout(timer);
      if (onClose) this.closeWaiters.delete(onClose);
    }
  }
}
