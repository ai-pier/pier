import { setTimeout as delay } from 'node:timers/promises';
import {
  PierError,
  compareIsoTimestamps,
  normalizeSourceIssueSeverity,
  sessionRecencyAt,
} from '@ai-pier/core';
import type { Session, SessionList, SourceIssue } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type {
  EventStorage,
  EventStoreInput,
  PublishedCatalogSnapshot,
} from './storage/event-types.ts';
import { asEventStorage } from './storage/sqlite.ts';

type PublishedCatalog = PublishedCatalogSnapshot;

export interface SessionDirectoryOptions {
  /** How long to wait for the requested catalog generation before serving the last snapshot as stale. */
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface CachedCatalogSummary {
  sessionCount: number;
  issues: SourceIssue[];
  cached: boolean;
}

export type LocalCatalog = PublishedCatalog & { stale?: boolean };

function compareSessionsByRecency(a: Session, b: Session): number {
  const diff = compareIsoTimestamps(sessionRecencyAt(b), sessionRecencyAt(a));
  if (diff !== 0) return diff;
  return a.id.localeCompare(b.id);
}

/** All directory consumers read the observer's published inventory. Native authority stays with session operations. */
export class SessionDirectory {
  private readonly events: EventStorage;
  private readonly service: PierService;
  private readonly shutdown: AbortSignal;
  private readonly annotate?: (list: SessionList) => Promise<SessionList>;
  private readonly readyTimeoutMs: number;
  private readonly pollIntervalMs: number;
  /**
   * Authoritative local snapshot cached by monotonic `catalog_revision`.
   * On reads where `events.catalogAfter(cachedRevision)` returns `undefined`,
   * the underlying `local_catalog` and `catalog_issues` have not changed,
   * avoiding full-table JSON deserialization across 1,000+ sessions.
   */
  private cachedRawLocal?: PublishedCatalog;
  /** Monotonic invalidation epoch bumped on federated/external catalog state changes. */
  private summaryEpoch = 0;
  /**
   * Cached projection of `scoped()` keyed by `catalogRevision`, source list identity,
   * `ownershipGeneration`, `bindingRevision`, and `summaryEpoch` so repeated reads
   * skip O(N log N) filtering and recency sorting when nothing changed.
   */
  private cachedScoped?: {
    catalogRevision: number;
    sourceList: SessionList;
    ownershipGeneration: number | undefined;
    bindingRevision: number | undefined;
    summaryEpoch: number;
    sessions: readonly Session[];
  };
  /**
   * In-memory summary populated by `read()`, bound to its exact `directoryRevision`,
   * `ownershipGeneration`, and `summaryEpoch` so stale summaries are never served.
   */
  private lastSummary?: {
    directoryRevision: number;
    ownershipGeneration: number | undefined;
    summaryEpoch: number;
    sessionCount: number;
    issues: SourceIssue[];
  };

  constructor(
    events: EventStoreInput,
    service: PierService,
    shutdown: AbortSignal,
    annotate?: (list: SessionList) => Promise<SessionList>,
    options: SessionDirectoryOptions = {},
  ) {
    this.events = asEventStorage(events);
    this.service = service;
    this.shutdown = shutdown;
    this.annotate = annotate;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 45_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 50;

    const unsubscribe = this.events.subscribeDirectoryChanges?.((revision) => {
      if (this.lastSummary && this.lastSummary.directoryRevision !== revision) {
        this.lastSummary = undefined;
      }
    });
    if (unsubscribe) {
      if (this.shutdown.aborted) {
        unsubscribe();
      } else {
        this.shutdown.addEventListener('abort', unsubscribe, { once: true });
      }
    }
  }

  /** Current invalidation epoch for downstream response caches. */
  get invalidationEpoch(): number {
    return this.summaryEpoch;
  }

  /**
   * Explicitly invalidate any cached summary (e.g. when a federated remote node's
   * online/offline status changes and alters merged remote issues).
   */
  invalidateSummary(): void {
    this.summaryEpoch += 1;
    this.lastSummary = undefined;
    this.cachedScoped = undefined;
  }

  /**
   * Pure in-memory read-only snapshot summary for high-frequency status probes.
   * Never triggers SQLite/Postgres catalog scans, disk reads, or adapter fan-out.
   * When `currentDirectoryRevision` is supplied, validates that the summary matches
   * the authoritative revision and ownership generation, returning `cached: false` if stale.
   */
  cachedSummary(currentDirectoryRevision?: number): CachedCatalogSummary {
    const summary = this.lastSummary;
    if (!summary) {
      return { sessionCount: 0, issues: [], cached: false };
    }
    if (
      summary.summaryEpoch !== this.summaryEpoch ||
      summary.ownershipGeneration !== this.service.ownershipGeneration ||
      (currentDirectoryRevision !== undefined &&
        summary.directoryRevision !== currentDirectoryRevision)
    ) {
      return { sessionCount: 0, issues: [], cached: false };
    }
    return {
      sessionCount: summary.sessionCount,
      issues: [...summary.issues],
      cached: true,
    };
  }

  /**
   * Authoritative lightweight status check (~0.05-0.2ms): validates `lastSummary` against
   * a single primary-key `events.directoryRevision()` lookup without running `read()`,
   * deserializing full session catalogs, or fanning out to adapters.
   */
  async freshCachedSummary(): Promise<CachedCatalogSummary> {
    if (!this.lastSummary) {
      return { sessionCount: 0, issues: [], cached: false };
    }
    const currentRevision = await this.events.directoryRevision();
    const summary = this.cachedSummary(currentRevision);
    if (!summary.cached) {
      this.lastSummary = undefined;
    }
    return summary;
  }

  private async readLocalSnapshot(): Promise<PublishedCatalog | undefined> {
    if (!this.cachedRawLocal) {
      const initial = await this.events.catalogAfter(0);
      if (initial) this.cachedRawLocal = initial;
      return initial;
    }
    const newer = await this.events.catalogAfter(this.cachedRawLocal.revision);
    if (newer) {
      this.cachedRawLocal = newer;
      return newer;
    }
    const [directoryRevision, work] = await Promise.all([
      this.events.directoryRevision(),
      this.events.catalogWork(),
    ]);
    const reconciledAt =
      work.reconciledAt > 0
        ? new Date(work.reconciledAt).toISOString()
        : this.cachedRawLocal.reconciledAt;
    if (
      directoryRevision === this.cachedRawLocal.directoryRevision &&
      work.completed === this.cachedRawLocal.completed &&
      reconciledAt === this.cachedRawLocal.reconciledAt
    ) {
      return this.cachedRawLocal;
    }
    const updated: PublishedCatalog = {
      ...this.cachedRawLocal,
      directoryRevision,
      completed: work.completed,
      reconciledAt,
    };
    this.cachedRawLocal = updated;
    return updated;
  }

  async local(minimumRequest = 0): Promise<LocalCatalog> {
    await this.service.initializeOwnership();
    const signal = AbortSignal.any([this.shutdown, AbortSignal.timeout(this.readyTimeoutMs)]);
    // Remember the newest durable snapshot so a missed generation can still be
    // served as degraded data instead of turning a populated catalog into 503.
    let snapshot: PublishedCatalog | undefined;
    while (!signal.aborted) {
      const current = await this.readLocalSnapshot();
      if (current) snapshot = current;
      if (current && current.completed >= minimumRequest) {
        await this.service.refreshOwnershipLedger();
        return this.scoped(current);
      }
      try {
        await delay(this.pollIntervalMs, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
    const durable = snapshot ?? (await this.readLocalSnapshot());
    if (durable) {
      return { ...this.scoped(durable), stale: true };
    }
    // No catalog has ever been published: this is a genuine first-init failure,
    // not a slow runtime with cached content.
    throw new PierError('catalog_unavailable', '会话目录尚未采集完成。', 503);
  }

  scoped(current: PublishedCatalog): PublishedCatalog {
    const ownershipGeneration = this.service.ownershipGeneration;
    const bindingRevision = (this.service as { bindingRevision?: number }).bindingRevision;
    const cached = this.cachedScoped;
    if (
      cached &&
      cached.catalogRevision === current.revision &&
      cached.sourceList === current.list &&
      cached.ownershipGeneration === ownershipGeneration &&
      cached.bindingRevision === bindingRevision &&
      cached.summaryEpoch === this.summaryEpoch
    ) {
      return { ...current, list: { ...current.list, sessions: [...cached.sessions] } };
    }
    const unavailable = new Set(
      current.list.issues
        .filter((issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error')
        .map(({ agent }) => agent),
    );
    const visibleSessions = current.list.sessions.filter(({ id, cwd }) =>
      this.service.visibleRecord(id, cwd),
    );
    const sessions = (
      unavailable.size > 0
        ? visibleSessions.map((session) =>
            unavailable.has(session.agent)
              ? { ...session, activity: { state: 'unknown' as const } }
              : session,
          )
        : visibleSessions
    ).sort(compareSessionsByRecency);
    this.cachedScoped = {
      catalogRevision: current.revision,
      sourceList: current.list,
      ownershipGeneration,
      bindingRevision,
      summaryEpoch: this.summaryEpoch,
      sessions,
    };
    return { ...current, list: { ...current.list, sessions: [...sessions] } };
  }

  async read(minimumRequest = 0) {
    // Capture the invalidation epoch before reading so concurrent federated status
    // changes cannot be overwritten by an in-flight snapshot from an earlier state.
    const readEpoch = this.summaryEpoch;
    // Publish the same workspace revision as the catalog SSE event. The local
    // inventory revision remains the device publisher's replication cursor.
    const {
      list,
      directoryRevision: revision,
      observedAt,
      reconciledAt,
      stale,
    } = await this.local(minimumRequest);
    const ownershipGeneration = this.service.ownershipGeneration;
    const merged =
      'mergeCatalogAsync' in this.service &&
      typeof (this.service as { mergeCatalogAsync?: (l: SessionList) => Promise<SessionList> })
        .mergeCatalogAsync === 'function'
        ? await (
            this.service as { mergeCatalogAsync: (l: SessionList) => Promise<SessionList> }
          ).mergeCatalogAsync(list)
        : this.service.mergeCatalog(list);
    const decorated = this.annotate ? await this.annotate(merged) : merged;
    let visibleCount = 0;
    for (const session of decorated.sessions) {
      if (session.visibility !== 'hidden') visibleCount += 1;
    }
    if (this.summaryEpoch === readEpoch) {
      this.lastSummary = {
        directoryRevision: revision,
        ownershipGeneration,
        summaryEpoch: readEpoch,
        sessionCount: visibleCount,
        issues: [...decorated.issues],
      };
    }
    return {
      ...decorated,
      catalog: {
        revision,
        observedAt,
        reconciledAt,
        ...(stale ? { refreshState: 'stale' as const } : {}),
      },
    };
  }
}
