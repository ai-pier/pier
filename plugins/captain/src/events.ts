import { randomUUID } from 'node:crypto';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CaptainEventType } from './model.ts';
import type { CaptainStore } from './store/contract.ts';

export class CaptainEventPublisher {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;

  constructor(host: PierPluginServerHost, store: CaptainStore) {
    this.host = host;
    this.store = store;
  }

  /**
   * Emits a plugin event via `host.emitPluginEvent` using the unprefixed logical
   * event type (e.g. `route.dispatched`), so the host emits `plugin.captain.route.dispatched`.
   */
  async emit(input: {
    type: CaptainEventType;
    ownerId: string;
    resourceId: string;
    sessionId?: string;
    payload: Record<string, unknown>;
    eventKey?: string;
  }): Promise<void> {
    const revision = await this.store.getRevision();
    const eventKey =
      input.eventKey ?? `${input.type}:${input.resourceId}:${revision}:${randomUUID()}`;
    const payload = { ...input.payload, revision };
    await this.store.recordOutbox({
      eventKey,
      ownerId: input.ownerId,
      type: input.type,
      resourceId: input.resourceId,
      revision,
      payload,
    });
    this.host.emitPluginEvent({
      type: input.type,
      ownerId: input.ownerId,
      resourceId: input.resourceId,
      ...(input.sessionId && { sessionId: input.sessionId }),
      payload,
    });
    await this.store.markOutboxPublished(eventKey);
  }
}
