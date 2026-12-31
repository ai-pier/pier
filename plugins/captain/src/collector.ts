import { randomUUID } from 'node:crypto';
import { PierError, type Detail, type PierEvent } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import type { CaptainCaptureExclusions } from './capture-exclusions.ts';
import type { CaptainEventPublisher } from './events.ts';
import type { CaptainInboxReconciler } from './inbox-reconciliation.ts';
import type { MattersRoutingEvidenceResponse } from './matters-client.ts';
import { CAPTAIN_DEFAULT_OWNER_ID, type CaptainInstance } from './model.ts';
import { selectCaptainForUpstream } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';
import { isEscalationEventType, runCaptainTriagePipeline } from './triage-pipeline.ts';

const COLLECTOR_CONSUMER_ID = 'upstream-collector';

const WATCHED_EVENT_TYPES: readonly string[] = [
  'turn.started',
  'turn.completed',
  'turn.failed',
  'session.failed',
  'approval.requested',
  'approval.resolved',
  'message.added',
  'transcript.changed',
  'session.updated',
  'session.activity',
  'session.discovered',
  'plugin.matters.delegation.escalated',
  'plugin.matters.delegation.completed',
  'plugin.matters.delegation.cancelled',
  'plugin.matters.matter.escalated',
  'matter.escalated',
  'delegation.completed',
  'delegation.cancelled',
];

function delegationTerminalStatus(eventType: string): 'completed' | 'cancelled' | undefined {
  if (eventType === 'plugin.matters.delegation.completed' || eventType === 'delegation.completed') {
    return 'completed';
  }
  if (eventType === 'plugin.matters.delegation.cancelled' || eventType === 'delegation.cancelled') {
    return 'cancelled';
  }
  return undefined;
}

function isOriginProgressSignalEvent(event: PierEvent): boolean {
  if (event.type.startsWith('plugin.captain.')) return false;
  if (
    event.type === 'turn.started' ||
    event.type === 'approval.resolved' ||
    event.type === 'message.added' ||
    event.type === 'transcript.changed' ||
    event.type === 'session.updated'
  ) {
    return true;
  }
  if (event.type === 'session.activity') {
    const state = event.activity?.state;
    return state !== 'waiting-approval' && state !== 'waiting-input';
  }
  return false;
}

function isTurnOutcomeEvent(event: PierEvent): boolean {
  return (
    event.type === 'turn.completed' ||
    event.type === 'turn.failed' ||
    event.type === 'session.failed'
  );
}

function extractAssistantTextForTurn(
  messages: readonly { role: string; text?: string; turnId?: string }[],
  turnId?: string,
): string {
  if (turnId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (
        msg &&
        msg.role === 'assistant' &&
        msg.turnId === turnId &&
        typeof msg.text === 'string' &&
        msg.text.trim()
      ) {
        return msg.text.trim();
      }
    }
  }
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

function isRelevantCollectorEvent(event: PierEvent): boolean {
  if (event.type.startsWith('plugin.captain.')) return false;
  if (isEscalationEventType(event.type)) return true;
  if (event.source === 'plugin') return false;
  if (
    event.type === 'turn.completed' ||
    event.type === 'turn.failed' ||
    event.type === 'session.failed' ||
    event.type === 'approval.requested'
  ) {
    return true;
  }
  if (event.type === 'session.activity' || event.type === 'session.discovered') {
    const state = event.activity?.state;
    return state === 'waiting-approval' || state === 'waiting-input';
  }
  return false;
}

function resolveTargetSessionId(event: PierEvent): string | undefined {
  if (isEscalationEventType(event.type)) {
    const supervisorId =
      event.payload && typeof event.payload.supervisorSessionId === 'string'
        ? event.payload.supervisorSessionId.trim()
        : '';
    if (supervisorId) return supervisorId;
  }
  return event.sessionId?.trim() || undefined;
}

function resolveSourceTurnId(event: PierEvent, detail: Detail): string {
  const payloadTurnId =
    event.payload && typeof event.payload.turnId === 'string' ? event.payload.turnId : undefined;
  const baseTurnId = event.turnId || payloadTurnId || detail.turns?.at(-1)?.id;

  if (isEscalationEventType(event.type)) {
    const delegationId =
      event.payload && typeof event.payload.delegationId === 'string'
        ? event.payload.delegationId
        : event.resourceId || 'matter';
    const escRev =
      event.payload &&
      (typeof event.payload.escalationRevision === 'number' ||
        typeof event.payload.escalationRevision === 'string')
        ? String(event.payload.escalationRevision)
        : String(event.cursor);
    return `escalation:${delegationId}:${escRev}`;
  }

  const activityState = event.activity?.state ?? detail.session?.activity?.state;
  if (event.type === 'approval.requested' || activityState === 'waiting-approval') {
    const approvalKey =
      detail.approvals?.find((a) => !a.outcome)?.key ?? detail.approvals?.[0]?.key;
    return `approval:${approvalKey || baseTurnId || event.cursor}`;
  }
  if (
    activityState === 'waiting-input' ||
    (detail.pendingQuestions && detail.pendingQuestions.length > 0)
  ) {
    const questionKey = detail.pendingQuestions?.[0]?.key;
    return `input:${questionKey || baseTurnId || event.cursor}`;
  }

  return baseTurnId || `cursor:${event.cursor}`;
}

export class CaptainUpstreamCollector {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly exclusions: CaptainCaptureExclusions;
  private readonly events: CaptainEventPublisher;
  private readonly reconciler?: CaptainInboxReconciler;
  private stopWatch?: () => void;

  constructor(deps: {
    host: PierPluginServerHost;
    store: CaptainStore;
    exclusions: CaptainCaptureExclusions;
    events: CaptainEventPublisher;
    reconciler?: CaptainInboxReconciler;
  }) {
    this.host = deps.host;
    this.store = deps.store;
    this.exclusions = deps.exclusions;
    this.events = deps.events;
    this.reconciler = deps.reconciler;
  }

  async start(): Promise<void> {
    if (typeof this.host.watchEvents !== 'function') return;
    const workspaceId = this.host.workspace().id;
    const persisted = await this.store.getCursor(workspaceId, COLLECTOR_CONSUMER_ID);
    this.stopWatch = this.host.watchEvents(
      {
        types: WATCHED_EVENT_TYPES,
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
        url: `/api/sessions/${encodeURIComponent(sessionId)}?turns=2`,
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
    const terminalDelStatus = delegationTerminalStatus(event.type);
    if (terminalDelStatus) {
      const delegationId =
        (event.payload && typeof event.payload.delegationId === 'string'
          ? event.payload.delegationId
          : undefined) ?? event.resourceId;
      if (delegationId) {
        await this.reconciler?.resolveByDelegationTerminal(delegationId, terminalDelStatus);
      }
      return;
    }

    if (isOriginProgressSignalEvent(event)) {
      const originSessionId = event.sessionId?.trim();
      if (originSessionId) {
        await this.reconciler?.reconcileSessionOpenItems(originSessionId);
      }
      return;
    }

    if (!isRelevantCollectorEvent(event)) return;
    const sessionId = resolveTargetSessionId(event);
    if (!sessionId) return;

    // 1. Exclude Captain sessions, host-protected sessions, and Briefing targets.
    const exclusion = await this.exclusions.isExcludedFromUpstreamCapture(sessionId);
    if (exclusion.excluded) return;

    // 2. Fail closed if topology capability is unavailable.
    if (typeof this.host.readSessionTopology !== 'function') return;

    // 3. Evaluate each owner independently under their persisted principal ACL.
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

      // Re-verify full policy-backed Matter ACL and Session ACL before reading transcript or persisting.
      if (!(await this.canSubjectReadMatter(winnerSubject, topo.groupId))) continue;
      const detail = await this.readAuthorizedSessionDetail(winnerSubject, sessionId);
      if (!detail) continue;

      const eventTurnId =
        event.turnId ||
        (event.payload && typeof event.payload.turnId === 'string'
          ? event.payload.turnId
          : undefined);
      const assistantText = extractAssistantTextForTurn(detail.messages, eventTurnId);
      const policies = await this.store.listTriagePolicies({
        ownerSubject: ownerId,
        captainId: winner.id,
        matterId: topo.groupId,
        includeGlobal: true,
      });

      const matterTitle = topo.groupTitle || topo.groupId;
      const sessionTitle = detail.session?.title || undefined;
      const outcome = runCaptainTriagePipeline({
        event,
        captainId: winner.id,
        matterId: topo.groupId,
        matterTitle,
        sessionId,
        sessionTitle,
        assistantText,
        detail,
        policies,
      });

      const sourceTurnId = resolveSourceTurnId(event, detail);
      const isTurnEvent = isTurnOutcomeEvent(event);

      if (outcome.verdict === 'decision') {
        const { item, created } = await this.store.createInboxItem({
          id: randomUUID(),
          captainId: winner.id,
          ownerId,
          matterId: topo.groupId,
          matterTitle,
          sessionId,
          sessionTitle,
          sourceTurnId,
          eventCursor: event.cursor,
          bucket: outcome.bucket,
          priority: outcome.priority,
          severity: outcome.severity,
          sourceKind: outcome.sourceKind,
          question: outcome.question,
          whyNeedsUser: outcome.whyNeedsUser,
          evidence: outcome.evidence,
          options: outcome.options,
          triageReason: outcome.triageReason,
          verdict: 'decision',
          summary: outcome.summary,
        });

        if (isTurnEvent) {
          await this.reconciler?.supersedeOlderForSession({
            captainId: winner.id,
            sessionId,
            excludeSourceTurnId: sourceTurnId,
            excludeItemId: item.id,
          });
        }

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
              severity: outcome.severity,
              sourceKind: outcome.sourceKind,
            },
          });
        }
        continue;
      }

      // A newer routine progress/completion turn on the same origin session supersedes
      // older open turn-based decision cards from that session.
      if (isTurnEvent) {
        await this.reconciler?.supersedeOlderForSession({
          captainId: winner.id,
          sessionId,
          excludeSourceTurnId: sourceTurnId,
        });
      }

      // Non-decision progress/completion/policy-filtered updates archive silently into digest_archive.
      if (!assistantText.trim() && outcome.verdict === 'ignore' && !outcome.matchedPolicyId) {
        continue;
      }
      const { entry, created } = await this.store.createDigestEntry({
        id: randomUUID(),
        captainId: winner.id,
        ownerId,
        matterId: topo.groupId,
        matterTitle,
        sessionId,
        sourceTurnId,
        title: outcome.title,
        summary: outcome.summary,
        kind: outcome.kind,
        needsLook: outcome.needsLook,
      });

      if (created) {
        await this.events.emit({
          type: 'digest.ready',
          ownerId,
          resourceId: entry.id,
          sessionId,
          payload: {
            captainId: winner.id,
            digestEntryId: entry.id,
            matterId: topo.groupId,
            kind: entry.kind,
            needsLook: entry.needsLook,
          },
        });
      }
    }
  }
}
