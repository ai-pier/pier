import { setTimeout as delay } from 'node:timers/promises';
import { PierError } from '@ai-pier/core';
import type { SessionList } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type {
  EventStorage,
  EventStoreInput,
  PublishedCatalogSnapshot,
} from './storage/event-types.ts';
import { asEventStorage } from './storage/sqlite.ts';

type PublishedCatalog = PublishedCatalogSnapshot;

/** All directory consumers read the observer's published inventory. Native authority stays with session operations. */
export class SessionDirectory {
  private readonly events: EventStorage;
  private readonly service: PierService;
  private readonly shutdown: AbortSignal;
  private readonly annotate?: (list: SessionList) => Promise<SessionList>;
  constructor(
    events: EventStoreInput,
    service: PierService,
    shutdown: AbortSignal,
    annotate?: (list: SessionList) => Promise<SessionList>,
  ) {
    this.events = asEventStorage(events);
    this.service = service;
    this.shutdown = shutdown;
    this.annotate = annotate;
  }

  async local(minimumRequest = 0) {
    await this.service.initializeOwnership();
    const signal = AbortSignal.any([this.shutdown, AbortSignal.timeout(45_000)]);
    while (!signal.aborted) {
      const current = await this.events.catalogAfter(0);
      if (current && current.completed >= minimumRequest) {
        await this.service.refreshOwnershipLedger();
        return this.scoped(current);
      }
      try {
        await delay(50, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
    throw new PierError('catalog_unavailable', '会话目录尚未采集完成。', 503);
  }

  scoped(current: PublishedCatalog): PublishedCatalog {
    const unavailable = new Set(current.list.issues.map(({ agent }) => agent));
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
    return { ...decorated, catalog: { revision, observedAt, reconciledAt } };
  }
}
