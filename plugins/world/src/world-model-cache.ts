import type { Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';

export interface CachedSessionModelInfo {
  model?: string;
  effort?: string;
  provider?: string;
  updatedAt: string;
  fetchedAt: number;
}

const MAX_CACHE_ENTRIES = 300;
const CACHE_TTL_MS = 5 * 60_000;
const MAX_HYDRATE_PER_WAVE = 16;
const MAX_CONCURRENCY = 3;
const INITIAL_WAIT_BUDGET_MS = 320;
const INITIAL_PRIORITY_COUNT = 8;

/**
 * Bounded, non-blocking model metadata cache backed by `host.readSessionConfiguration`.
 * Ensures world snapshots stay millisecond-fast even on 2,000-session workspaces while
 * keeping visible workers' Runtime + Model identities accurate and up to date.
 */
export class WorldModelCache {
  private readonly host: PierPluginServerHost;
  private readonly onHydrated: () => void;
  private readonly entries = new Map<string, CachedSessionModelInfo>();
  private readonly inFlight = new Set<string>();

  constructor(host: PierPluginServerHost, onHydrated: () => void) {
    this.host = host;
    this.onHydrated = onHydrated;
  }

  get(sessionId: string): CachedSessionModelInfo | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    // Refresh LRU order
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    return entry;
  }

  invalidate(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  private set(sessionId: string, info: CachedSessionModelInfo): void {
    if (this.entries.has(sessionId)) this.entries.delete(sessionId);
    else if (this.entries.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest) this.entries.delete(oldest);
    }
    this.entries.set(sessionId, info);
  }

  private needsRefresh(session: Session, nowMs: number): boolean {
    const existing = this.entries.get(session.id);
    if (!existing) return true;
    if (existing.updatedAt !== session.updatedAt) return true;
    return nowMs - existing.fetchedAt > CACHE_TTL_MS;
  }

  /**
   * Hydrates missing/stale model info for visible sessions.
   * Waits up to `INITIAL_WAIT_BUDGET_MS` for the top priority sessions so first paint
   * already carries real model badges when local adapters respond quickly, while
   * remaining sessions hydrate lazily in the background without blocking the snapshot.
   */
  async hydrateForSessions(sessions: readonly Session[], nowMs: number): Promise<void> {
    if (typeof this.host.readSessionConfiguration !== 'function') return;

    const pending: Session[] = [];
    for (const session of sessions) {
      if (pending.length >= MAX_HYDRATE_PER_WAVE) break;
      if (this.inFlight.has(session.id)) continue;
      if (this.needsRefresh(session, nowMs)) {
        pending.push(session);
      }
    }
    if (pending.length === 0) return;

    const priority = pending.slice(0, INITIAL_PRIORITY_COUNT);
    const background = pending.slice(INITIAL_PRIORITY_COUNT);

    const priorityTask = this.runBatch(priority, false);
    if (background.length > 0) {
      void this.runBatch(background, true);
    }

    await Promise.race([
      priorityTask,
      new Promise<void>((resolve) => {
        setTimeout(resolve, INITIAL_WAIT_BUDGET_MS);
      }),
    ]);
  }

  private async runBatch(sessions: readonly Session[], notifyWhenDone: boolean): Promise<void> {
    let discoveredAny = false;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < sessions.length) {
        const idx = cursor;
        cursor += 1;
        const session = sessions[idx];
        if (!session || this.inFlight.has(session.id)) continue;

        this.inFlight.add(session.id);
        try {
          const config = await this.host.readSessionConfiguration(session.id);
          const model = config.replySelection?.model?.trim() || undefined;
          const effort = config.replySelection?.effort?.trim() || undefined;
          const provider =
            config.provider?.trim() ||
            config.replySelection?.provider?.trim() ||
            session.provider?.trim() ||
            undefined;
          const prev = this.entries.get(session.id);
          this.set(session.id, {
            ...(model && { model }),
            ...(effort && { effort }),
            ...(provider && { provider }),
            updatedAt: session.updatedAt,
            fetchedAt: Date.now(),
          });
          if (prev?.model !== model || prev?.effort !== effort) {
            discoveredAny = true;
          }
        } catch {
          // Record negative cache entry so unavailable/read-only adapters are not re-probed every request.
          this.set(session.id, {
            ...(session.provider && { provider: session.provider }),
            updatedAt: session.updatedAt,
            fetchedAt: Date.now(),
          });
        } finally {
          this.inFlight.delete(session.id);
        }
      }
    };

    const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, sessions.length) }, () =>
      worker(),
    );
    await Promise.all(workers);
    if (notifyWhenDone && discoveredAny) {
      this.onHydrated();
    }
  }
}
