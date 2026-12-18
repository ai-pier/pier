import { setTimeout as delay } from 'node:timers/promises';
import { PierError, normalizeSourceIssueSeverity } from '@ai-pier/core';
import type { SessionList } from '@ai-pier/core';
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

export type LocalCatalog = PublishedCatalog & { stale?: boolean };

/** All directory consumers read the observer's published inventory. Native authority stays with session operations. */
export class SessionDirectory {
  private readonly events: EventStorage;
  private readonly service: PierService;
  private readonly shutdown: AbortSignal;
  private readonly annotate?: (list: SessionList) => Promise<SessionList>;
  private readonly readyTimeoutMs: number;
  private readonly pollIntervalMs: number;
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
  }

  async local(minimumRequest = 0): Promise<LocalCatalog> {
    await this.service.initializeOwnership();
    const signal = AbortSignal.any([this.shutdown, AbortSignal.timeout(this.readyTimeoutMs)]);
    // Remember the newest durable snapshot so a missed generation can still be
    // served as degraded data instead of turning a populated catalog into 503.
    let snapshot: PublishedCatalog | undefined;
    while (!signal.aborted) {
      const current = await this.events.catalogAfter(0);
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
    const durable = snapshot ?? (await this.events.catalogAfter(0));
    if (durable) {
      return { ...this.scoped(durable), stale: true };
    }
    // No catalog has ever been published: this is a genuine first-init failure,
    // not a slow runtime with cached content.
    throw new PierError('catalog_unavailable', '会话目录尚未采集完成。', 503);
  }

  scoped(current: PublishedCatalog): PublishedCatalog {
    const unavailable = new Set(
      current.list.issues
        .filter((issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error')
        .map(({ agent }) => agent),
    );
    const sessions = current.list.sessions
      .filter(({ id, cwd }) => this.service.visibleRecord(id, cwd))
      .map((session) =>
        unavailable.has(session.agent)
          ? { ...session, activity: { state: 'unknown' as const } }
          : session,
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return { ...current, list: { ...current.list, sessions } };
  }

  async read(minimumRequest = 0) {
    // Publish the same workspace revision as the catalog SSE event. The local
    // inventory revision remains the device publisher's replication cursor.
    const {
      list,
      directoryRevision: revision,
      observedAt,
      reconciledAt,
      stale,
    } = await this.local(minimumRequest);
    const merged =
      'mergeCatalogAsync' in this.service &&
      typeof (this.service as { mergeCatalogAsync?: (l: SessionList) => Promise<SessionList> })
        .mergeCatalogAsync === 'function'
        ? await (
            this.service as { mergeCatalogAsync: (l: SessionList) => Promise<SessionList> }
          ).mergeCatalogAsync(list)
        : this.service.mergeCatalog(list);
    const decorated = this.annotate ? await this.annotate(merged) : merged;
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
