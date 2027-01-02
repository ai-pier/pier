import { randomUUID } from 'node:crypto';
import type { AttentionItem, Detail, PierEvent } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginSubject,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import type { CaptainCaptureExclusions } from './capture-exclusions.ts';
import { extractAssistantTextForTurn, type CollectorHostReader } from './collector-host-reads.ts';
import { archiveDeferredChildDigest, resolveActiveManagedParentLead } from './collector-lineage.ts';
import {
  buildEscalationDecisionOutcome,
  buildEscalationSourceTurnId,
  extractAttentionDelegationId,
  extractEscalationContextFromAttentionItem,
  extractEscalationContextFromEvent,
  isMattersEscalationAttentionItem,
  type EscalationContext,
} from './escalation-card.ts';
import type { CaptainEventPublisher } from './events.ts';
import type { CaptainInstance } from './model.ts';
import { selectCaptainForUpstream } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';
import type { CaptainWatchCallbackCoordinator } from './watch-callback-coordinator.ts';

export interface AttentionEscalationReconcileSummary {
  checked: number;
  created: number;
  skipped: number;
}

/**
 * Handles escalation capture from live `delegation.escalated` / `matter.escalated`
 * events and from startup/reset `/api/attention` read-only catch-up.
 *
 * Uses one shared idempotency key (`escalation:<delegationId>:<rev>`) and never
 * requires supervisor session history to be readable when constructing the L0 card.
 */
export class CollectorEscalationHandler {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly exclusions: CaptainCaptureExclusions;
  private readonly events: CaptainEventPublisher;
  private readonly reader: CollectorHostReader;
  private readonly watchCoordinator?: CaptainWatchCallbackCoordinator;
  private readonly isClosed: () => boolean;

  constructor(deps: {
    host: PierPluginServerHost;
    store: CaptainStore;
    exclusions: CaptainCaptureExclusions;
    events: CaptainEventPublisher;
    reader: CollectorHostReader;
    watchCoordinator?: CaptainWatchCallbackCoordinator;
    isClosed: () => boolean;
  }) {
    this.host = deps.host;
    this.store = deps.store;
    this.exclusions = deps.exclusions;
    this.events = deps.events;
    this.reader = deps.reader;
    this.watchCoordinator = deps.watchCoordinator;
    this.isClosed = deps.isClosed;
  }

  private async resolveEscalationParentDeferral(params: {
    winner: CaptainInstance;
    winnerSubject: PluginSubject;
    sessionId: string;
    ancestorGroupIds: readonly string[];
    ownerTopology: ReadonlyMap<string, SessionTopologyInfo>;
    ownerCaptains: readonly CaptainInstance[];
    defaultCaptainId?: string;
    ctx: EscalationContext;
  }): Promise<
    | {
        deferred: true;
        parentMatterId: string;
        parentMatterTitle: string;
        parentLeadSessionId?: string;
      }
    | { deferred: false }
  > {
    // 1. Authoritative negative fact from Matters: never suppress into a silent black hole,
    //    even if a grandparent matter has an active coordinator.
    if (params.ctx.parentAlertHandled === false) {
      return { deferred: false };
    }

    // 2. Authoritative positive fact from Matters: suppress only after verifying the claimed
    //    parentAlertMatterId is within this Captain's scope and readable by winnerSubject.
    if (params.ctx.parentAlertHandled === true) {
      const parentMatterId = params.ctx.parentAlertMatterId?.trim();
      if (!parentMatterId || parentMatterId === params.ctx.matterId) {
        return { deferred: false };
      }
      let topoTitle: string | undefined;
      let topoLeadSessionId: string | undefined;
      let topoAncestors: readonly string[] | undefined;
      let topoSeen = false;
      for (const [candidateSessionId, info] of params.ownerTopology) {
        if (info.groupId !== parentMatterId) continue;
        topoSeen = true;
        topoTitle ??= info.groupTitle;
        topoAncestors ??= info.ancestorGroupIds;
        if (info.role === 'lead' && !info.isManagedChild && !topoLeadSessionId) {
          topoLeadSessionId = candidateSessionId;
          topoTitle = info.groupTitle || topoTitle;
          topoAncestors = info.ancestorGroupIds ?? topoAncestors;
        }
      }
      const idxInAncestors = params.ancestorGroupIds.indexOf(parentMatterId);
      const parentAncestors =
        topoAncestors ??
        (idxInAncestors >= 0 ? params.ancestorGroupIds.slice(idxInAncestors + 1) : []);

      const parentWinner = selectCaptainForUpstream(
        params.ownerCaptains,
        params.defaultCaptainId,
        parentMatterId,
        parentAncestors,
      );
      if (parentWinner?.id !== params.winner.id) {
        return { deferred: false };
      }

      const claimedSessionId = params.ctx.parentAlertSessionId?.trim() || undefined;
      const verified = await this.reader.readActiveManagedMatters(params.winnerSubject, [
        parentMatterId,
      ]);
      if (verified !== undefined) {
        const evidence = verified.get(parentMatterId);
        if (!evidence || evidence.hasActiveCoordinator !== true) {
          return { deferred: false };
        }
        if (
          claimedSessionId &&
          evidence.activeCoordinatorSessionId &&
          evidence.activeCoordinatorSessionId !== claimedSessionId
        ) {
          return { deferred: false };
        }
        const parentLeadSessionId =
          evidence.activeCoordinatorSessionId ?? claimedSessionId ?? topoLeadSessionId;
        return {
          deferred: true,
          parentMatterId,
          parentMatterTitle: evidence.title || topoTitle || parentMatterId,
          ...(parentLeadSessionId && { parentLeadSessionId }),
        };
      }

      if (!topoSeen) {
        return { deferred: false };
      }
      const parentLeadSessionId = claimedSessionId ?? topoLeadSessionId;
      return {
        deferred: true,
        parentMatterId,
        parentMatterTitle: topoTitle || parentMatterId,
        ...(parentLeadSessionId && { parentLeadSessionId }),
      };
    }

    // 3. Legacy payload/attention without authoritative parentAlertHandled: strictly enforce
    //    single-hop direct parent check (`ancestorGroupIds[0]`) to match Matters' contract
    //    and never skip a lead-less direct parent to match a grandparent.
    const activeParent = await resolveActiveManagedParentLead({
      sessionId: params.sessionId,
      ancestorGroupIds: params.ancestorGroupIds,
      ownerTopology: params.ownerTopology,
      ownerCaptains: params.ownerCaptains,
      defaultCaptainId: params.defaultCaptainId,
      winnerCaptainId: params.winner.id,
      verifyActiveMatters: (ids) => this.reader.readActiveManagedMatters(params.winnerSubject, ids),
      singleHopOnly: true,
    });
    return activeParent.deferred ? activeParent : { deferred: false };
  }

  private async deferIfManagedParentActive(params: {
    ownerId: string;
    winner: CaptainInstance;
    winnerSubject: PluginSubject;
    sessionId: string;
    ancestorGroupIds: readonly string[];
    ownerTopology: ReadonlyMap<string, SessionTopologyInfo>;
    ownerCaptains: readonly CaptainInstance[];
    defaultCaptainId?: string;
    ctx: EscalationContext;
    assistantText?: string;
  }): Promise<boolean> {
    const activeParent = await this.resolveEscalationParentDeferral(params);
    if (!activeParent.deferred) return false;

    const sourceTurnId = buildEscalationSourceTurnId(
      params.ctx.delegationId,
      params.ctx.escalationRevision,
    );
    const summaryText =
      [params.ctx.goal, params.ctx.reason, params.assistantText]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join('：') ||
      `${params.ctx.matterTitle} 委托升级已交由父事项「${activeParent.parentMatterTitle}」统筹处理。`;
    await archiveDeferredChildDigest({
      store: this.store,
      events: this.events,
      captainId: params.winner.id,
      ownerId: params.ownerId,
      matterId: params.ctx.matterId,
      matterTitle: params.ctx.matterTitle,
      sessionId: params.sessionId,
      sourceTurnId,
      summaryText,
      parentMatterId: activeParent.parentMatterId,
      parentMatterTitle: activeParent.parentMatterTitle,
      parentLeadSessionId: activeParent.parentLeadSessionId,
    });
    return true;
  }

  private async persistDecision(params: {
    ownerId: string;
    winner: CaptainInstance;
    sessionId: string;
    ctx: EscalationContext;
    detail?: Detail;
    eventTurnId?: string;
    eventCursor?: number;
  }): Promise<boolean> {
    const { ownerId, winner, sessionId, ctx, detail, eventTurnId, eventCursor } = params;
    const assistantText = detail ? extractAssistantTextForTurn(detail.messages, eventTurnId) : '';
    const outcome = buildEscalationDecisionOutcome(ctx, assistantText);
    const sourceTurnId = buildEscalationSourceTurnId(ctx.delegationId, ctx.escalationRevision);
    const sessionTitle = detail?.session?.title || undefined;

    const { item, created } = await this.store.createInboxItem({
      id: randomUUID(),
      captainId: winner.id,
      ownerId,
      matterId: ctx.matterId,
      matterTitle: ctx.matterTitle,
      sessionId,
      ...(sessionTitle && { sessionTitle }),
      sourceTurnId,
      ...(eventCursor !== undefined && { eventCursor }),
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
    await this.watchCoordinator?.suppressForDecision({
      captainId: winner.id,
      sessionId,
      matterId: ctx.matterId,
      sourceTurnId,
    });
    return created;
  }

  async handleEventForOwner(params: {
    event: PierEvent;
    sessionId: string;
    ownerId: string;
    ownerCaptains: readonly CaptainInstance[];
    defaultCaptainId?: string;
    eventDelegationId?: string;
    payloadMatterId?: string;
    payloadMatterTitle?: string;
    eventTurnId?: string;
  }): Promise<void> {
    const {
      event,
      sessionId,
      ownerId,
      ownerCaptains,
      defaultCaptainId,
      eventDelegationId,
      payloadMatterId,
      payloadMatterTitle,
      eventTurnId,
    } = params;
    const defaultCaptain = defaultCaptainId
      ? ownerCaptains.find((c) => c.id === defaultCaptainId)
      : undefined;
    const baseSubject = await this.reader.resolveOwnerSubject(
      ownerId,
      defaultCaptain,
      ownerCaptains,
    );

    const ownerTopology = await this.reader.readOwnerTopology(baseSubject);
    if (!ownerTopology) return;

    const routing = this.reader.resolveEscalationRouting({
      ownerTopology,
      targetSessionId: sessionId,
      fallbackMatterId: payloadMatterId,
      fallbackMatterTitle: payloadMatterTitle,
      fromAttention: false,
    });
    if (!routing) return;

    const winner = selectCaptainForUpstream(
      ownerCaptains,
      defaultCaptainId,
      routing.matterId,
      routing.ancestorGroupIds,
    );
    if (!winner) return;

    const winnerSubject = await this.reader.resolveOwnerSubject(ownerId, winner, ownerCaptains);
    if (!(await this.reader.canSubjectReadMatter(winnerSubject, routing.matterId))) return;

    const attentionRes = await this.reader.fetchAttention(winnerSubject);
    if (attentionRes.status === 'denied') return;
    const matchedAttention: AttentionItem | undefined = eventDelegationId
      ? (attentionRes.snapshot.items ?? []).find(
          (item) =>
            isMattersEscalationAttentionItem(item) &&
            extractAttentionDelegationId(item) === eventDelegationId,
        )
      : undefined;

    const detailRes = await this.reader.readAuthorizedSessionDetail(winnerSubject, sessionId, {
      allowUnavailable: true,
    });
    if (detailRes.status === 'denied') return;

    const ctx = extractEscalationContextFromEvent({
      event,
      attentionItem: matchedAttention,
      fallbackMatterId: routing.matterId,
      fallbackMatterTitle: routing.matterTitle,
      fallbackSupervisorSessionId: sessionId,
    });

    const assistantText =
      detailRes.status === 'ok'
        ? extractAssistantTextForTurn(detailRes.detail.messages, eventTurnId)
        : '';
    if (
      await this.deferIfManagedParentActive({
        ownerId,
        winner,
        winnerSubject,
        sessionId,
        ancestorGroupIds: routing.ancestorGroupIds,
        ownerTopology,
        ownerCaptains,
        defaultCaptainId,
        ctx,
        assistantText,
      })
    ) {
      return;
    }

    await this.persistDecision({
      ownerId,
      winner,
      sessionId,
      ctx,
      detail: detailRes.status === 'ok' ? detailRes.detail : undefined,
      eventTurnId,
      eventCursor: event.cursor,
    });
  }

  async reconcileFromAttentionOnce(): Promise<AttentionEscalationReconcileSummary> {
    const summary: AttentionEscalationReconcileSummary = { checked: 0, created: 0, skipped: 0 };
    if (typeof this.host.readSessionTopology !== 'function') return summary;

    const workspaceId = this.host.workspace().id;
    const byOwner = await this.reader.listCaptainsByOwner();
    if (!byOwner.size) return summary;

    for (const [ownerId, ownerCaptains] of byOwner) {
      if (this.isClosed()) break;
      const pref = await this.store.getPreference(workspaceId, ownerId);
      const defaultCaptain = pref?.defaultCaptainId
        ? ownerCaptains.find((c) => c.id === pref.defaultCaptainId)
        : undefined;
      const baseSubject = await this.reader.resolveOwnerSubject(
        ownerId,
        defaultCaptain,
        ownerCaptains,
      );

      const attentionRes = await this.reader.fetchAttention(baseSubject);
      if (attentionRes.status === 'denied') continue;
      const escalations = (attentionRes.snapshot.items ?? []).filter(
        isMattersEscalationAttentionItem,
      );
      if (!escalations.length) continue;

      const ownerTopology = await this.reader.readOwnerTopology(baseSubject);
      if (!ownerTopology) continue;

      for (const item of escalations) {
        if (this.isClosed()) break;
        const ctx = extractEscalationContextFromAttentionItem(item);
        if (!ctx) continue;
        const targetSessionId =
          ctx.supervisorSessionId || ctx.childSessionId || item.sessionId?.trim();
        if (!targetSessionId) continue;

        summary.checked += 1;
        const exclusion = await this.exclusions.isExcludedFromUpstreamCapture(targetSessionId);
        if (exclusion.excluded) {
          summary.skipped += 1;
          continue;
        }

        const routing = this.reader.resolveEscalationRouting({
          ownerTopology,
          targetSessionId,
          fallbackMatterId: ctx.matterId,
          fallbackMatterTitle: ctx.matterTitle,
          fromAttention: true,
        });
        if (!routing) {
          summary.skipped += 1;
          continue;
        }

        const winner = selectCaptainForUpstream(
          ownerCaptains,
          pref?.defaultCaptainId,
          routing.matterId,
          routing.ancestorGroupIds,
        );
        if (!winner) {
          summary.skipped += 1;
          continue;
        }

        const winnerSubject = await this.reader.resolveOwnerSubject(ownerId, winner, ownerCaptains);
        if (!(await this.reader.canSubjectReadMatter(winnerSubject, routing.matterId))) {
          summary.skipped += 1;
          continue;
        }

        const detailRes = await this.reader.readAuthorizedSessionDetail(
          winnerSubject,
          targetSessionId,
          { allowUnavailable: true },
        );
        if (detailRes.status === 'denied') {
          summary.skipped += 1;
          continue;
        }

        const resolvedCtx = {
          ...ctx,
          matterId: routing.matterId,
          matterTitle: ctx.matterTitle || routing.matterTitle,
        };
        if (
          await this.deferIfManagedParentActive({
            ownerId,
            winner,
            winnerSubject,
            sessionId: targetSessionId,
            ancestorGroupIds: routing.ancestorGroupIds,
            ownerTopology,
            ownerCaptains,
            defaultCaptainId: pref?.defaultCaptainId,
            ctx: resolvedCtx,
          })
        ) {
          summary.skipped += 1;
          continue;
        }

        const created = await this.persistDecision({
          ownerId,
          winner,
          sessionId: targetSessionId,
          ctx: resolvedCtx,
          detail: detailRes.status === 'ok' ? detailRes.detail : undefined,
        });
        if (created) summary.created += 1;
        else summary.skipped += 1;
      }
    }

    if (summary.created > 0) {
      console.info(
        '[pier.captain] Backfilled live needs-human escalations from /api/attention:',
        JSON.stringify(summary),
      );
    }
    return summary;
  }
}
