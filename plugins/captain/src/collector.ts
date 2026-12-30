import { randomUUID } from 'node:crypto';
import { PierError, type Detail, type PierEvent } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import type { CaptainCaptureExclusions } from './capture-exclusions.ts';
import type { CaptainEventPublisher } from './events.ts';
import { classifyUpstreamTurn } from './inbox-rules.ts';
import type { MattersRoutingEvidenceResponse } from './matters-client.ts';
import { CAPTAIN_DEFAULT_OWNER_ID, type CaptainInstance } from './model.ts';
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

function isAccessDeniedError(error: unknown): boolean {
  return (
    error instanceof PierError &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  );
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

  private async resolveOwnerSubject(
    ownerId: string,
    preferredCaptain: CaptainInstance | undefined,
    ownerCaptains: readonly CaptainInstance[],
  ): Promise<PluginSubject> {
    if (preferredCaptain) {
      const persisted = await this.store.getSubject(preferredCaptain.id);
      if (persisted?.subject) return persisted.subject;
    }
    for (const c of ownerCaptains) {
      if (preferredCaptain && c.id === preferredCaptain.id) continue;
      const persisted = await this.store.getSubject(c.id);
      if (persisted?.subject) return persisted.subject;
    }
    return {
      id: ownerId,
      role: ownerId === CAPTAIN_DEFAULT_OWNER_ID ? 'admin' : 'user',
    };
  }

  private async canSubjectReadMatter(subject: PluginSubject, matterId: string): Promise<boolean> {
    if (this.host.workspace().sessionGroupingPluginId !== 'matters') return true;
    try {
      const evidence = await this.host.requestAs<MattersRoutingEvidenceResponse>(subject, {
        origin: 'automation',
        method: 'GET',
        url: `/api/matters/routing-evidence?matterIds=${encodeURIComponent(matterId)}&limit=1`,
      });
      return evidence.candidates.some((c) => c.matterId === matterId);
    } catch (error) {
      if (!isAccessDeniedError(error)) {
        console.warn(
          '[pier.captain] Collector matter ACL check failed; failing closed:',
          error instanceof Error ? error.message : String(error),
        );
      }
      return false;
    }
  }

  private async readAuthorizedSessionDetail(
    subject: PluginSubject,
    sessionId: string,
  ): Promise<Detail | undefined> {
    try {
      return await this.host.requestAs<Detail>(subject, {
        origin: 'automation',
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}?turns=1`,
      });
    } catch (error) {
      if (!isAccessDeniedError(error)) {
        console.warn(
          '[pier.captain] Collector session read failed; failing closed:',
          error instanceof Error ? error.message : String(error),
        );
      }
      return undefined;
    }
  }

  async handleEvent(event: PierEvent): Promise<void> {
    if (event.source === 'plugin') return;
    if (event.type !== 'turn.completed' && event.type !== 'turn.failed') return;
    const sessionId = event.sessionId;
    if (!sessionId) return;

    // 1. Exclude Captain sessions, host-protected sessions, and Briefing targets.
    const exclusion = await this.exclusions.isExcludedFromUpstreamCapture(sessionId);
    if (exclusion.excluded) return;

    // 2. Fail closed if topology capability is unavailable.
    if (typeof this.host.readSessionTopology !== 'function') return;

    // 3. Find enabled captains in this workspace and evaluate each owner independently under their subject ACL.
    const workspaceId = this.host.workspace().id;
    const captains = await this.store.listCaptains({ workspaceId });
    if (!captains.length) return;

    const byOwner = new Map<string, CaptainInstance[]>();
    for (const c of captains) {
      const list = byOwner.get(c.ownerId) ?? [];
      list.push(c);
      byOwner.set(c.ownerId, list);
    }

    for (const [ownerId, ownerCaptains] of byOwner) {
      const pref = await this.store.getPreference(workspaceId, ownerId);
      const defaultCaptain = pref?.defaultCaptainId
        ? ownerCaptains.find((c) => c.id === pref.defaultCaptainId)
        : undefined;
      const baseSubject = await this.resolveOwnerSubject(ownerId, defaultCaptain, ownerCaptains);

      // Authorize Matter topology strictly under this owner's principal.
      const ownerTopology = await this.host.readSessionTopology({
        principal: { id: baseSubject.id, role: baseSubject.role },
      });
      const topo = ownerTopology.get(sessionId);
      if (!topo || topo.role !== 'lead' || topo.isManagedChild || !topo.groupId) continue;

      const winner = selectCaptainForUpstream(
        ownerCaptains,
        pref?.defaultCaptainId,
        topo.groupId,
        topo.ancestorGroupIds ?? [],
      );
      if (!winner) continue;

      const winnerSubject = await this.resolveOwnerSubject(ownerId, winner, ownerCaptains);

      // Re-verify full policy-backed Matter ACL and Session ACL as the winning Captain's subject
      // before reading transcript text or persisting any inbox record.
      if (!(await this.canSubjectReadMatter(winnerSubject, topo.groupId))) continue;
      const detail = await this.readAuthorizedSessionDetail(winnerSubject, sessionId);
      if (!detail) continue;

      const assistantText = extractLastAssistantText(detail.messages);
      const classification = classifyUpstreamTurn({
        eventType: event.type,
        text: assistantText,
      });
      if (!classification.shouldSurface) continue;

      const sourceTurnId =
        (event.payload && typeof event.payload.turnId === 'string' && event.payload.turnId) ||
        detail.turns?.at(-1)?.id ||
        `cursor:${event.cursor}`;
      const summary =
        assistantText.length > 2000
          ? assistantText.slice(0, 1999) + '…'
          : assistantText || '任务异常中断，请查看处理。';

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
