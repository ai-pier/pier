import { randomUUID } from 'node:crypto';
import type { PierEvent } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CaptainCaptureExclusions } from './capture-exclusions.ts';
import type { CaptainEventPublisher } from './events.ts';
import { classifyUpstreamTurn } from './inbox-rules.ts';
import { selectCaptainForUpstream } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';

const COLLECTOR_CONSUMER_ID = 'upstream-collector';

function extractLastAssistantText(messages: readonly { role: string; text?: string }[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && msg.role === 'assistant' && typeof msg.text === 'string' && msg.text.trim()) {
      return msg.text.trim();
    }
  }
  return '';
}

export class CaptainUpstreamCollector {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly exclusions: CaptainCaptureExclusions;
  private readonly events: CaptainEventPublisher;
  private stopWatch?: () => void;

  constructor(deps: {
    host: PierPluginServerHost;
    store: CaptainStore;
    exclusions: CaptainCaptureExclusions;
    events: CaptainEventPublisher;
  }) {
    this.host = deps.host;
    this.store = deps.store;
    this.exclusions = deps.exclusions;
    this.events = deps.events;
  }

  async start(): Promise<void> {
    if (typeof this.host.watchEvents !== 'function') return;
    const workspaceId = this.host.workspace().id;
    const persisted = await this.store.getCursor(workspaceId, COLLECTOR_CONSUMER_ID);
    this.stopWatch = this.host.watchEvents(
      {
        types: ['turn.completed', 'turn.failed'],
        ...(persisted && { after: { epoch: persisted.epoch, cursor: persisted.cursor } }),
      },
      async (batch) => {
        for (const event of batch.events) {
          await this.handleEvent(event);
        }
        await this.store.saveCursor(workspaceId, COLLECTOR_CONSUMER_ID, batch.epoch, batch.cursor);
      },
    );
  }

  close(): void {
    this.stopWatch?.();
    this.stopWatch = undefined;
  }

  async handleEvent(event: PierEvent): Promise<void> {
    if (event.source === 'plugin') return;
    if (event.type !== 'turn.completed' && event.type !== 'turn.failed') return;
    const sessionId = event.sessionId;
    if (!sessionId) return;

    // 1. Exclude Captain sessions, host-protected sessions, and Briefing targets.
    const exclusion = await this.exclusions.isExcludedFromUpstreamCapture(sessionId);
    if (exclusion.excluded) return;

    // 2. Strictly lead-only via readSessionTopology (fail-closed if topology unavailable).
    if (typeof this.host.readSessionTopology !== 'function') return;
    const topologyMap = await this.host.readSessionTopology();
    const topo = topologyMap.get(sessionId);
    if (!topo || topo.role !== 'lead' || topo.isManagedChild || !topo.groupId) return;

    // 3. Find enabled captains in this workspace and converge to a single winning captain.
    const workspaceId = this.host.workspace().id;
    const captains = await this.store.listCaptains({ workspaceId });
    if (!captains.length) return;

    // Group captains by owner so each owner's scope is evaluated independently.
    const byOwner = new Map<string, typeof captains>();
    for (const c of captains) {
      const list = byOwner.get(c.ownerId) ?? [];
      list.push(c);
      byOwner.set(c.ownerId, list);
    }

    const detail = await this.host.readSession(sessionId, 1);
    const assistantText = extractLastAssistantText(detail.messages);
    const classification = classifyUpstreamTurn({
      eventType: event.type,
      text: assistantText,
    });
    if (!classification.shouldSurface) return;

    const sourceTurnId =
      (event.payload && typeof event.payload.turnId === 'string' && event.payload.turnId) ||
      detail.turns?.at(-1)?.id ||
      `cursor:${event.cursor}`;
    const summary =
      assistantText.length > 2000
        ? assistantText.slice(0, 1999) + '…'
        : assistantText || '任务异常中断，请查看处理。';

    for (const [ownerId, ownerCaptains] of byOwner) {
      const pref = await this.store.getPreference(workspaceId, ownerId);
      const winner = selectCaptainForUpstream(
        ownerCaptains,
        pref?.defaultCaptainId,
        topo.groupId,
        topo.ancestorGroupIds ?? [],
      );
      if (!winner) continue;

      const { item, created } = await this.store.createInboxItem({
        id: randomUUID(),
        captainId: winner.id,
        ownerId,
        matterId: topo.groupId,
        matterTitle: topo.groupTitle || topo.groupId,
        sessionId,
        sourceTurnId,
        eventCursor: event.cursor,
        bucket: classification.bucket,
        priority: classification.priority,
        summary,
      });

      if (created) {
        await this.events.emit({
          type: 'inbox.updated',
          ownerId,
          resourceId: item.id,
          sessionId,
          payload: {
            captainId: winner.id,
            itemId: item.id,
            matterId: item.matterId,
            state: item.state,
            bucket: item.bucket,
            priority: item.priority,
          },
        });
      }
    }
  }
}
