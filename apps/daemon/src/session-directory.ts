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
import { filterDaemonRestartIssues } from './storage/observation/restart-source-issues.ts';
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

export type ReadDirectoryResult = SessionList & {
  catalog: {
    revision: number;
    observedAt?: string;
    reconciledAt?: string;
    refreshState?: 'stale';
  };
};

function compareSessionsByRecency(a: Session, b: Session): number {
  const diff = compareIsoTimestamps(sessionRecencyAt(b), sessionRecencyAt(a));
  if (diff !== 0) return diff;
  return a.id.localeCompare(b.id);
}

function isNewerOrEqualSnapshot(
  candidate: PublishedCatalog,
  current: PublishedCatalog | undefined,
): boolean {
  if (!current) return true;
  if (candidate.revision !== current.revision) return candidate.revision > current.revision;
  if (candidate.directoryRevision !== current.directoryRevision) {
    return candidate.directoryRevision > current.directoryRevision;
  }
  return candidate.completed >= current.completed;
}

function cloneLocalCatalog(catalog: LocalCatalog): LocalCatalog {
  return {
    ...catalog,
    list: {
      ...catalog.list,
      sessions: [...catalog.list.sessions],
      issues: [...catalog.list.issues],
    },
  };
}

function cloneReadResult(result: ReadDirectoryResult): ReadDirectoryResult {
  return {
    ...result,
    sessions: [...result.sessions],
    issues: [...result.issues],
    catalog: { ...result.catalog },
  };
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
   * Combined with single-flight `inFlightRawLocal` coalescing, concurrent callers
   * share at most one DB snapshot load and never overwrite a newer revision with a late older result.
   */
  private cachedRawLocal?: PublishedCatalog;
  private rawLocalGeneration = 0;
  private inFlightRawLocal?: {
    generation: number;
    promise: Promise<PublishedCatalog | undefined>;
  };
  private inFlightInitOwnership?: Promise<void>;
  private inFlightRefreshOwnership?: Promise<void>;
  private readonly inFlightLocal = new Map<string, Promise<LocalCatalog>>();
  private readonly inFlightRead = new Map<string, Promise<ReadDirectoryResult>>();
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
    issues: readonly SourceIssue[];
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
      this.rawLocalGeneration += 1;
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
    this.rawLocalGeneration += 1;
    this.lastSummary = undefined;
    this.cachedScoped = undefined;
  }

  /**
   * Pure in-memory read-only snapshot summary for high-frequency status probes.
   * Never triggers SQLite/Postgres catalog scans, disk reads, or adapter fan-out.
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

  private flightIsolationKey(minimumRequest: number): string {
    const ownershipGeneration = this.service.ownershipGeneration ?? '';
    const bindingRevision = (this.service as { bindingRevision?: number }).bindingRevision ?? '';
    return `${minimumRequest}\0${this.summaryEpoch}\0${this.rawLocalGeneration}\0${ownershipGeneration}\0${bindingRevision}`;
  }

  private initializeOwnershipCoalesced(): Promise<void> {
    if (!this.inFlightInitOwnership) {
      const p = Promise.resolve(this.service.initializeOwnership()).finally(() => {
        if (this.inFlightInitOwnership === p) this.inFlightInitOwnership = undefined;
      });
      this.inFlightInitOwnership = p;
    }
    return this.inFlightInitOwnership;
  }

  private refreshOwnershipLedgerCoalesced(): Promise<void> {
    if (!this.inFlightRefreshOwnership) {
      const p = Promise.resolve(this.service.refreshOwnershipLedger()).finally(() => {
        if (this.inFlightRefreshOwnership === p) this.inFlightRefreshOwnership = undefined;
      });
      this.inFlightRefreshOwnership = p;
    }
    return this.inFlightRefreshOwnership;
  }

  /**
   * Single-flight raw snapshot loader: registers the shared Promise synchronously
   * BEFORE awaiting SQLite/PostgreSQL so 12 / 100 / 3,000 concurrent callers coalesce
   * onto at most one full catalog deserialization, with monotonic non-overwrite protection.
   */
  private readLocalSnapshot(): Promise<PublishedCatalog | undefined> {
    const targetGen = this.rawLocalGeneration;
    const active = this.inFlightRawLocal;
    if (active) {
      if (active.generation >= targetGen) {
        return active.promise;
      }
      return active.promise.then(
        () => this.readLocalSnapshot(),
        () => this.readLocalSnapshot(),
      );
    }

    const promise = (async (): Promise<PublishedCatalog | undefined> => {
      const baseRevision = this.cachedRawLocal?.revision ?? 0;
      const newer = await this.events.catalogAfter(baseRevision);
      if (newer) {
        if (isNewerOrEqualSnapshot(newer, this.cachedRawLocal)) {
          this.cachedRawLocal = newer;
          return newer;
        }
        return this.cachedRawLocal ?? newer;
      }
      if (!this.cachedRawLocal) {
        return undefined;
      }
      const snapshotBase = this.cachedRawLocal;
      const [directoryRevision, work] = await Promise.all([
        this.events.directoryRevision(),
        this.events.catalogWork(),
      ]);
      const currentCached = this.cachedRawLocal;
      if (currentCached && currentCached.revision > snapshotBase.revision) {
        return currentCached;
      }
      const reconciledAt =
        work.reconciledAt > 0
          ? new Date(work.reconciledAt).toISOString()
          : snapshotBase.reconciledAt;
      const nextDirectoryRevision = Math.max(directoryRevision, snapshotBase.directoryRevision);
      const nextCompleted = Math.max(work.completed, snapshotBase.completed);
      if (
        nextDirectoryRevision === snapshotBase.directoryRevision &&
        nextCompleted === snapshotBase.completed &&
        reconciledAt === snapshotBase.reconciledAt
      ) {
        return snapshotBase;
      }
      const updated: PublishedCatalog = {
        ...snapshotBase,
        directoryRevision: nextDirectoryRevision,
        completed: nextCompleted,
        reconciledAt,
      };
      if (isNewerOrEqualSnapshot(updated, this.cachedRawLocal)) {
        this.cachedRawLocal = updated;
      }
      return this.cachedRawLocal ?? updated;
    })();

    const entry = { generation: targetGen, promise };
    this.inFlightRawLocal = entry;
    const clear = () => {
      if (this.inFlightRawLocal === entry) {
        this.inFlightRawLocal = undefined;
      }
    };
    promise.then(clear, clear);
    return promise;
  }

  private async executeLocal(minimumRequest: number): Promise<LocalCatalog> {
    await this.initializeOwnershipCoalesced();
    const signal = AbortSignal.any([this.shutdown, AbortSignal.timeout(this.readyTimeoutMs)]);
    let snapshot: PublishedCatalog | undefined;
    while (!signal.aborted) {
      const current = await this.readLocalSnapshot();
      if (current) snapshot = current;
      if (current && current.completed >= minimumRequest) {
        await this.refreshOwnershipLedgerCoalesced();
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
    throw new PierError('catalog_unavailable', '会话目录尚未采集完成。', 503);
  }

  async local(minimumRequest = 0): Promise<LocalCatalog> {
    const key = this.flightIsolationKey(minimumRequest);
    let flight = this.inFlightLocal.get(key);
    if (!flight) {
      flight = this.executeLocal(minimumRequest);
      this.inFlightLocal.set(key, flight);
      const clear = () => {
        if (this.inFlightLocal.get(key) === flight) {
          this.inFlightLocal.delete(key);
        }
      };
      flight.then(clear, clear);
    }
    return cloneLocalCatalog(await flight);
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
      return {
        ...current,
        list: { ...current.list, issues: [...cached.issues], sessions: [...cached.sessions] },
      };
    }
    const issues = filterDaemonRestartIssues(current.list.issues);
    const unavailable = new Set(
      issues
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
      issues,
    };
    return { ...current, list: { ...current.list, issues, sessions: [...sessions] } };
  }

  private async executeRead(
    minimumRequest: number,
    readEpoch: number,
  ): Promise<ReadDirectoryResult> {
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
    if (
      this.summaryEpoch === readEpoch &&
      (!this.lastSummary ||
        this.lastSummary.summaryEpoch !== readEpoch ||
        revision >= this.lastSummary.directoryRevision)
    ) {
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

  async read(minimumRequest = 0): Promise<ReadDirectoryResult> {
    const readEpoch = this.summaryEpoch;
    const key = this.flightIsolationKey(minimumRequest);
    let flight = this.inFlightRead.get(key);
    if (!flight) {
      flight = this.executeRead(minimumRequest, readEpoch);
      this.inFlightRead.set(key, flight);
      const clear = () => {
        if (this.inFlightRead.get(key) === flight) {
          this.inFlightRead.delete(key);
        }
      };
      flight.then(clear, clear);
    }
    return cloneReadResult(await flight);
  }
}
