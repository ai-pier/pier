import { randomUUID } from 'node:crypto';
import { parsePeerMessageEnvelope, type Detail, type Message, type PierEvent } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';
import type { ActiveMatterCoordinatorEvidence } from './collector-host-reads.ts';
import type { CaptainEventPublisher } from './events.ts';
import type { CaptainInboxReconciler } from './inbox-reconciliation.ts';
import { stripPoliteClosingQuestions } from './inbox-rules.ts';
import type { CaptainInboxItem, CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import { selectCaptainForUpstream } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';
import { normalizeQuestionFingerprint } from './triage-analyzer.ts';
import type { TriageDecisionOutcome } from './triage-pipeline.ts';

export const PARENT_DECISION_CAUSAL_WINDOW_MS = 10 * 60_000;
export const SUPERSEDED_BY_PARENT_CLOSE_REASON = 'superseded_by_parent_decision';
export const CHILD_DEFERRED_TO_ACTIVE_PARENT_REASON = 'child_deferred_to_active_parent';

/**
 * Leading `<pier-...>` envelopes synthesized by the Pier runtime or plugins as
 * `role: 'user'` transcript entries (never genuine human replies).
 * Trailing role/matter/intake/mention pointers appended to human messages remain untouched.
 */
const SYNTHETIC_USER_ENVELOPE_PREFIX_RE =
  /^\s*<pier-(?:peer-message|[a-z0-9-]+-events|[a-z0-9-]+-escalation-alert|intake-wakeup|matter-context|matter-handover)(?=[\s/>])/i;

export type VerifyActiveMattersFn = (
  matterIds: readonly string[],
) => Promise<ReadonlyMap<string, ActiveMatterCoordinatorEvidence> | undefined>;

export type ActiveParentFallbackReason =
  | 'top_level_matter'
  | 'no_active_parent_lead'
  | 'parent_outside_captain_scope'
  | 'parent_unreadable_or_inactive';

export type ActiveParentLeadResolution =
  | {
      deferred: true;
      parentMatterId: string;
      parentMatterTitle: string;
      parentLeadSessionId: string;
    }
  | {
      deferred: false;
      fallbackReason: ActiveParentFallbackReason;
    };

export interface TurnLineageContext {
  isReplyEcho: boolean;
  repliedQuestionFingerprint?: string;
  activeParent: ActiveParentLeadResolution;
  hasManagedParentLead: boolean;
  childPeerSessionIds: string[];
  primaryPeerSourceSessionId?: string;
}

interface LineageScopeBase {
  store: CaptainStore;
  events: CaptainEventPublisher;
  captainId: string;
  ownerId: string;
  matterId: string;
  matterTitle: string;
  sessionId: string;
  sourceTurnId: string;
}

export function isSyntheticUserEnvelopeMessage(msg: Pick<Message, 'role' | 'text'>): boolean {
  if (msg.role !== 'user' || typeof msg.text !== 'string') return false;
  return (
    parsePeerMessageEnvelope(msg.text).meta !== undefined ||
    SYNTHETIC_USER_ENVELOPE_PREFIX_RE.test(msg.text)
  );
}

/**
 * Locate the committed `role: 'user'` message(s) that triggered the target assistant turn,
 * returned in chronological order. Handles both shared `turnId` runtimes and adapters whose
 * `send` and `completeTurn` allocate adjacent turn IDs without an intervening assistant turn.
 */
export function extractTurnTriggerUserMessages(
  messages: readonly Message[],
  turnId?: string,
): Message[] {
  if (!messages.length) return [];

  const findLastAssistant = (matchTurn: boolean, requireText: boolean): number => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || msg.provisional || msg.role !== 'assistant') continue;
      if (matchTurn && msg.turnId !== turnId) continue;
      if (requireText && !msg.text.trim()) continue;
      return i;
    }
    return -1;
  };
  let anchorIdx = findLastAssistant(Boolean(turnId), true);
  if (anchorIdx < 0 && turnId) anchorIdx = findLastAssistant(true, false);

  if (anchorIdx < 0) {
    if (turnId) {
      const exact = messages.filter(
        (m) => !m.provisional && m.role === 'user' && m.turnId === turnId,
      );
      if (exact.length) return exact;
    }
    const trailing: Message[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || msg.provisional) continue;
      if (msg.role === 'assistant') break;
      if (msg.role === 'user') trailing.push(msg);
    }
    return trailing.reverse();
  }

  const effectiveTurnId = turnId ?? messages[anchorIdx]?.turnId;
  const collected: Message[] = [];
  for (let i = anchorIdx - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.provisional || msg.role === 'tool' || msg.role === 'system') continue;
    if (msg.role === 'assistant') {
      if (effectiveTurnId && msg.turnId === effectiveTurnId && !collected.length) continue;
      break;
    }
    if (msg.role === 'user') collected.push(msg);
  }
  return collected.reverse();
}

export function extractTriggerRequestIds(
  triggerUsers: readonly Message[],
  event?: Pick<PierEvent, 'requestId' | 'inputId' | 'sourceMessageId'>,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (raw?: string) => {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ids.push(trimmed);
  };
  for (let i = triggerUsers.length - 1; i >= 0; i -= 1) {
    push(triggerUsers[i]!.operationId);
    push(triggerUsers[i]!.sourceMessageId);
  }
  if (event) {
    push(event.requestId);
    push(event.inputId);
    push(event.sourceMessageId);
  }
  return ids;
}

/**
 * Extract descendant child-lead session IDs that causally triggered this parent lead's turn
 * via `@ai-pier/core` `<pier-peer-message fromSessionId="...">` envelopes.
 */
export function extractDescendantPeerSources(params: {
  triggerUsers: readonly Message[];
  parentSessionId: string;
  parentMatterId: string;
  ownerTopology: ReadonlyMap<string, SessionTopologyInfo>;
}): string[] {
  const { triggerUsers, parentSessionId, parentMatterId, ownerTopology } = params;
  const sources: string[] = [];
  const seen = new Set<string>();
  for (let i = triggerUsers.length - 1; i >= 0; i -= 1) {
    const msg = triggerUsers[i]!;
    if (msg.role !== 'user' || typeof msg.text !== 'string') continue;
    const fromSessionId = parsePeerMessageEnvelope(msg.text).meta?.fromSessionId?.trim();
    if (!fromSessionId || fromSessionId === parentSessionId || seen.has(fromSessionId)) continue;
    const fromTopo = ownerTopology.get(fromSessionId);
    if (!fromTopo || fromTopo.role !== 'lead' || fromTopo.isManagedChild) continue;
    if (!fromTopo.groupId || fromTopo.groupId === parentMatterId) continue;
    if (!fromTopo.ancestorGroupIds?.includes(parentMatterId)) continue;
    seen.add(fromSessionId);
    sources.push(fromSessionId);
  }
  return sources;
}

/**
 * Entry-layer topology resolver for parent-child hierarchy gating:
 * - Ordinary L1 turns (`singleHopOnly` false/omitted): walks `ancestorGroupIds` nearest-first
 *   to find an active, readable, co-managed ancestor lead.
 * - Escalation fallback (`singleHopOnly: true`): strictly checks ONLY the direct parent
 *   `ancestorGroupIds[0]` (never skips a lead-less direct parent to match a grandparent),
 *   aligning with Matters' single-hop parent escalation contract.
 */
export async function resolveActiveManagedParentLead(params: {
  sessionId: string;
  ancestorGroupIds: readonly string[];
  ownerTopology: ReadonlyMap<string, SessionTopologyInfo>;
  ownerCaptains: readonly CaptainInstance[];
  defaultCaptainId?: string;
  winnerCaptainId: string;
  verifyActiveMatters?: VerifyActiveMattersFn;
  singleHopOnly?: boolean;
}): Promise<ActiveParentLeadResolution> {
  const {
    sessionId,
    ancestorGroupIds,
    ownerTopology,
    ownerCaptains,
    defaultCaptainId,
    winnerCaptainId,
    verifyActiveMatters,
    singleHopOnly = false,
  } = params;
  if (!ancestorGroupIds.length) {
    return { deferred: false, fallbackReason: 'top_level_matter' };
  }
  const candidateAncestors = singleHopOnly ? ancestorGroupIds.slice(0, 1) : ancestorGroupIds;

  const leadByGroup = new Map<
    string,
    { leadSessionId: string; title: string; ancestorGroupIds: readonly string[] }
  >();
  for (const [candidateSessionId, info] of ownerTopology) {
    if (candidateSessionId === sessionId) continue;
    if (info.role !== 'lead' || info.isManagedChild || !info.groupId) continue;
    if (!leadByGroup.has(info.groupId)) {
      leadByGroup.set(info.groupId, {
        leadSessionId: candidateSessionId,
        title: info.groupTitle || info.groupId,
        ancestorGroupIds: info.ancestorGroupIds ?? [],
      });
    }
  }

  const orderedWithLead = candidateAncestors
    .map((matterId) => {
      const found = leadByGroup.get(matterId);
      return found ? { matterId, ...found } : undefined;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  if (!orderedWithLead.length) {
    return { deferred: false, fallbackReason: 'no_active_parent_lead' };
  }

  const inScope = orderedWithLead.filter(
    (anc) =>
      selectCaptainForUpstream(ownerCaptains, defaultCaptainId, anc.matterId, anc.ancestorGroupIds)
        ?.id === winnerCaptainId,
  );
  if (!inScope.length) {
    return { deferred: false, fallbackReason: 'parent_outside_captain_scope' };
  }

  if (verifyActiveMatters) {
    const verified = await verifyActiveMatters(inScope.map((anc) => anc.matterId));
    if (verified !== undefined) {
      let sawNoCoordinator = false;
      for (const anc of inScope) {
        const evidence = verified.get(anc.matterId);
        if (!evidence) continue;
        if (!evidence.hasActiveCoordinator) {
          sawNoCoordinator = true;
          continue;
        }
        return {
          deferred: true,
          parentMatterId: anc.matterId,
          parentMatterTitle: evidence.title || anc.title,
          parentLeadSessionId: evidence.activeCoordinatorSessionId || anc.leadSessionId,
        };
      }
      return {
        deferred: false,
        fallbackReason: sawNoCoordinator
          ? 'no_active_parent_lead'
          : 'parent_unreadable_or_inactive',
      };
    }
  }

  const nearest = inScope[0]!;
  return {
    deferred: true,
    parentMatterId: nearest.matterId,
    parentMatterTitle: nearest.title,
    parentLeadSessionId: nearest.leadSessionId,
  };
}

export async function resolveTurnLineage(params: {
  store: CaptainStore;
  captainId: string;
  sessionId: string;
  matterId: string;
  ancestorGroupIds: readonly string[];
  ownerTopology: ReadonlyMap<string, SessionTopologyInfo>;
  ownerCaptains: readonly CaptainInstance[];
  defaultCaptainId?: string;
  detail: Detail;
  event: PierEvent;
  eventTurnId?: string;
  verifyActiveMatters?: VerifyActiveMattersFn;
}): Promise<TurnLineageContext> {
  const triggerUsers = extractTurnTriggerUserMessages(params.detail.messages, params.eventTurnId);
  const triggerReqIds = extractTriggerRequestIds(triggerUsers, params.event);

  let isReplyEcho = false;
  let repliedQuestionFingerprint: string | undefined;
  for (const reqId of triggerReqIds) {
    const repliedItem = await params.store.findInboxByReplyRequestId(
      params.captainId,
      reqId,
      params.sessionId,
    );
    if (repliedItem) {
      isReplyEcho = true;
      const rawQuestion = repliedItem.question?.trim() || repliedItem.summary.trim();
      const fingerprint = rawQuestion ? normalizeQuestionFingerprint(rawQuestion) : '';
      if (fingerprint) repliedQuestionFingerprint = fingerprint;
      break;
    }
  }

  const activeParent = await resolveActiveManagedParentLead({
    sessionId: params.sessionId,
    ancestorGroupIds: params.ancestorGroupIds,
    ownerTopology: params.ownerTopology,
    ownerCaptains: params.ownerCaptains,
    defaultCaptainId: params.defaultCaptainId,
    winnerCaptainId: params.captainId,
    verifyActiveMatters: params.verifyActiveMatters,
  });

  const childPeerSessionIds = extractDescendantPeerSources({
    triggerUsers,
    parentSessionId: params.sessionId,
    parentMatterId: params.matterId,
    ownerTopology: params.ownerTopology,
  });

  return {
    isReplyEcho,
    ...(repliedQuestionFingerprint && { repliedQuestionFingerprint }),
    activeParent,
    hasManagedParentLead: activeParent.deferred,
    childPeerSessionIds,
    ...(childPeerSessionIds[0] && { primaryPeerSourceSessionId: childPeerSessionIds[0] }),
  };
}

async function persistLineageDigest(
  params: LineageScopeBase & {
    summaryText: string;
    fallbackSummary: string;
    triageReason: string;
    eventExtra?: Record<string, unknown>;
    onBeforeArchive?: () => Promise<void>;
  },
): Promise<boolean> {
  await params.onBeforeArchive?.();
  const summary = sanitizeProjectionText(
    stripPoliteClosingQuestions(params.summaryText),
    280,
    params.fallbackSummary,
  );
  const { entry, created } = await params.store.createDigestEntry({
    id: randomUUID(),
    captainId: params.captainId,
    ownerId: params.ownerId,
    matterId: params.matterId,
    matterTitle: params.matterTitle,
    sessionId: params.sessionId,
    sourceTurnId: params.sourceTurnId,
    title: sanitizeProjectionText(params.matterTitle, 80, '事项进展'),
    summary,
    kind: 'progress',
    needsLook: false,
  });
  if (created) {
    await params.events.emit({
      type: 'digest.ready',
      ownerId: params.ownerId,
      resourceId: entry.id,
      sessionId: params.sessionId,
      payload: {
        captainId: params.captainId,
        digestEntryId: entry.id,
        matterId: params.matterId,
        kind: entry.kind,
        needsLook: entry.needsLook,
        triageReason: params.triageReason,
        ...params.eventExtra,
      },
    });
  }
  return created;
}

/**
 * Archive a child-matter turn or escalation into `digest_archive` when an active
 * co-managed parent/ancestor lead owns upstream consolidation (no open inbox card).
 */
export async function archiveDeferredChildDigest(
  params: LineageScopeBase & {
    summaryText: string;
    parentMatterId: string;
    parentMatterTitle: string;
    parentLeadSessionId?: string;
    onBeforeArchive?: () => Promise<void>;
  },
): Promise<boolean> {
  return persistLineageDigest({
    ...params,
    fallbackSummary: `${params.matterTitle} 已交由活跃父事项「${params.parentMatterTitle}」统筹处理。`,
    triageReason: CHILD_DEFERRED_TO_ACTIVE_PARENT_REASON,
    eventExtra: {
      deferredToParentMatterId: params.parentMatterId,
      ...(params.parentLeadSessionId && {
        deferredToParentSessionId: params.parentLeadSessionId,
      }),
    },
  });
}

function causalWindowSinceIso(nowMs?: number, causalWindowMs?: number): string {
  return new Date(
    (nowMs ?? Date.now()) - (causalWindowMs ?? PARENT_DECISION_CAUSAL_WINDOW_MS),
  ).toISOString();
}

export async function findParentDecisionSupersedingChild(params: {
  store: CaptainStore;
  captainId: string;
  childSessionId: string;
  ancestorGroupIds: readonly string[];
  causalWindowMs?: number;
  nowMs?: number;
}): Promise<CaptainInboxItem | undefined> {
  if (!params.ancestorGroupIds.length) return undefined;
  return params.store.findRecentParentDecisionByPeerSource({
    captainId: params.captainId,
    peerSourceSessionId: params.childSessionId,
    parentMatterIds: params.ancestorGroupIds,
    sinceIso: causalWindowSinceIso(params.nowMs, params.causalWindowMs),
  });
}

export async function supersedeChildDecisionsByParent(params: {
  store: CaptainStore;
  events: CaptainEventPublisher;
  captainId: string;
  parentItemId: string;
  childSessionIds: readonly string[];
  causalWindowMs?: number;
  closeReason?: string;
  nowMs?: number;
}): Promise<CaptainInboxItem[]> {
  if (!params.childSessionIds.length) return [];
  const closeReason = params.closeReason ?? SUPERSEDED_BY_PARENT_CLOSE_REASON;
  const superseded = await params.store.supersedeOpenL1InboxBySessions({
    captainId: params.captainId,
    sessionIds: params.childSessionIds,
    sinceIso: causalWindowSinceIso(params.nowMs, params.causalWindowMs),
    supersededByItemId: params.parentItemId,
    closeReason,
    excludeItemId: params.parentItemId,
  });
  for (const item of superseded) {
    await params.events.emit({
      type: 'inbox.updated',
      ownerId: item.ownerId,
      resourceId: item.id,
      sessionId: item.sessionId,
      payload: {
        captainId: item.captainId,
        itemId: item.id,
        matterId: item.matterId,
        state: item.state,
        closeReason,
        supersededByItemId: params.parentItemId,
      },
    });
  }
  return superseded;
}

/**
 * Defense-in-depth persistence for triaged decisions:
 * - Out-of-order (`parent -> child`): suppresses late L1 child decision into `digest_archive`.
 * - In-order (`child -> parent`): persists `peerSourceSessionId` on parent L1 card and
 *   supersedes open L1 child cards (handling parent activation/handover races) while preserving L0.
 */
export async function persistTriagedDecision(
  params: LineageScopeBase & {
    reconciler?: CaptainInboxReconciler;
    sessionTitle?: string;
    eventCursor: number;
    isTurnEvent: boolean;
    ancestorGroupIds: readonly string[];
    assistantText: string;
    lineage: TurnLineageContext;
    outcome: TriageDecisionOutcome;
  },
): Promise<void> {
  const { store, events, reconciler, outcome, lineage } = params;
  const { captainId, ownerId, matterId, matterTitle, sessionId, sourceTurnId } = params;

  if (outcome.sourceKind === 'triage' && params.ancestorGroupIds.length > 0) {
    const parentDecision = await findParentDecisionSupersedingChild({
      store,
      captainId,
      childSessionId: sessionId,
      ancestorGroupIds: params.ancestorGroupIds,
    });
    if (parentDecision) {
      await persistLineageDigest({
        ...params,
        summaryText: params.assistantText,
        fallbackSummary: `${matterTitle} 已汇总至父事项「${parentDecision.matterTitle}」。`,
        triageReason: SUPERSEDED_BY_PARENT_CLOSE_REASON,
        eventExtra: { supersededByItemId: parentDecision.id },
        onBeforeArchive: params.isTurnEvent
          ? async () => {
              await reconciler?.supersedeOlderForSession({
                captainId,
                sessionId,
                excludeSourceTurnId: sourceTurnId,
              });
            }
          : undefined,
      });
      return;
    }
  }

  const peerSourceSessionId =
    outcome.sourceKind === 'triage' ? lineage.primaryPeerSourceSessionId : undefined;
  const { item, created } = await store.createInboxItem({
    id: randomUUID(),
    captainId,
    ownerId,
    matterId,
    matterTitle,
    sessionId,
    sessionTitle: params.sessionTitle,
    sourceTurnId,
    eventCursor: params.eventCursor,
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
    ...(peerSourceSessionId && { peerSourceSessionId }),
  });

  if (outcome.sourceKind === 'triage' && lineage.childPeerSessionIds.length > 0) {
    const supParams = {
      captainId,
      parentItemId: item.id,
      childSessionIds: lineage.childPeerSessionIds,
    };
    await (reconciler
      ? reconciler.supersedeChildrenConsolidatedByParent(supParams)
      : supersedeChildDecisionsByParent({ store, events, ...supParams }));
  }

  if (params.isTurnEvent) {
    await reconciler?.supersedeOlderForSession({
      captainId,
      sessionId,
      excludeSourceTurnId: sourceTurnId,
      excludeItemId: item.id,
    });
  }

  if (created) {
    await events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: item.id,
      sessionId,
      payload: {
        captainId,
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
}
