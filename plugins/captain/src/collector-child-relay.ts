import { createHash } from 'node:crypto';
import {
  parsePeerMessageEnvelope,
  parseSystemEnvelopes,
  peerSessionIdPattern,
  type Message,
  type Receipt,
} from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import { sanitizeProjectionText } from './redaction.ts';
import type { TriageDecisionOutcome } from './triage-pipeline.ts';

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Wraps Captain-routed tasks in a canonical `<pier-route>` system envelope so origin reconcilers never misread them as human replies. */
export function formatCaptainRouteEnvelope(params: {
  routeId: string;
  requestId: string;
  matterId: string;
  matterTitle: string;
  intent: string;
}): string {
  return (
    `<pier-route routeId="${escapeXmlAttr(params.routeId)}" requestId="${escapeXmlAttr(params.requestId)}" matterId="${escapeXmlAttr(params.matterId)}" title="${escapeXmlAttr(params.matterTitle)}">\n` +
    '船长路由派发\n' +
    '</pier-route>\n\n' +
    params.intent
  );
}

/** Returns true for synthetic/automated `role: 'user'` messages (system envelopes, peer envelopes, or known Captain route/reply requestIds). */
export function isSyntheticUserEnvelopeMessage(
  msg: Pick<Message, 'role' | 'text' | 'operationId' | 'sourceMessageId'>,
  automatedRequestIds?: ReadonlySet<string>,
): boolean {
  if (msg.role !== 'user' || typeof msg.text !== 'string') return false;
  if (
    automatedRequestIds &&
    ((msg.operationId && automatedRequestIds.has(msg.operationId)) ||
      (msg.sourceMessageId && automatedRequestIds.has(msg.sourceMessageId)))
  ) {
    return true;
  }
  return (
    parsePeerMessageEnvelope(msg.text).meta !== undefined ||
    parseSystemEnvelopes(msg.text).hasSystemEnvelope
  );
}

export interface RelayChildDecisionInput {
  host: PierPluginServerHost;
  subject: PluginSubject;
  captainId: string;
  childMatterId: string;
  childMatterTitle: string;
  childSessionId: string;
  sourceTurnId: string;
  parentMatterId: string;
  parentMatterTitle: string;
  parentLeadSessionId?: string;
  outcome: TriageDecisionOutcome;
}

export type RelayChildDecisionResult =
  | { relayed: true; requestId: string; parentLeadSessionId: string; alreadyDelivered?: boolean }
  | { relayed: false; reason: string };

/**
 * Deterministic RFC-4122 UUID derived from the exact child decision turn so daemon restarts
 * or duplicate event replays never double-send the same child escalation to the parent lead.
 */
export function buildChildDecisionRelayRequestId(params: {
  captainId: string;
  childSessionId: string;
  sourceTurnId: string;
  parentLeadSessionId: string;
}): string {
  const hex = createHash('sha256')
    .update(
      `captain_child_relay:${params.captainId}:${params.childSessionId}:${params.sourceTurnId}:${params.parentLeadSessionId}`,
    )
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function buildChildDecisionRelayBody(input: RelayChildDecisionInput): string {
  const question = sanitizeProjectionText(input.outcome.question, 220, '子事项存在待决策事项');
  const summary = sanitizeProjectionText(input.outcome.summary, 600, question);
  const lines = [
    `【子事项待决自动转呈 · ${input.childMatterTitle}】`,
    `子事项主控在轮次 ${input.sourceTurnId} 提出需确认/拍板事项（分类：${input.outcome.triageReason}）：`,
    `- 待决问题：${question}`,
    `- 关键上下文：${summary}`,
    '',
    '请父主控按层级职责承接处理：',
    '1. 若属于父事项权限范围内可直接拍板，请直接指示子事项主控继续推进；',
    '2. 若涉及对外发送消息、不可逆生产变更或需要用户本人授权的事项，请由父主控汇总建议后明确向用户请示（届时将由父事项统一进入船长待拍板）。',
  ];
  return lines.join('\n');
}

/**
 * Automatically relays a child matter's genuine `decision` / `l0_turn_failed` turn to the
 * nearest active co-managed parent lead so child-level requests never disappear into a
 * silent black hole when the child was triggered directly by a user or Captain route.
 *
 * Returns `{ relayed: false }` on any delivery error so the caller can fail open and
 * surface the decision card in Captain's inbox rather than dropping it silently.
 */
export async function relayChildDecisionToParent(
  input: RelayChildDecisionInput,
): Promise<RelayChildDecisionResult> {
  const parentLeadSessionId = input.parentLeadSessionId?.trim();
  if (!parentLeadSessionId || parentLeadSessionId === input.childSessionId) {
    return { relayed: false, reason: 'invalid_parent_lead' };
  }

  const requestId = buildChildDecisionRelayRequestId({
    captainId: input.captainId,
    childSessionId: input.childSessionId,
    sourceTurnId: input.sourceTurnId,
    parentLeadSessionId,
  });

  try {
    const existing = await input.host.readOperation(requestId);
    if (
      existing &&
      existing.requestId === requestId &&
      existing.sessionId === parentLeadSessionId &&
      existing.state === 'completed'
    ) {
      return { relayed: true, requestId, parentLeadSessionId, alreadyDelivered: true };
    }
  } catch (error) {
    console.warn(
      '[pier.captain] Child->parent relay readOperation check failed; attempting delivery:',
      error instanceof Error ? error.message : String(error),
    );
  }

  const fromSessionId = peerSessionIdPattern.test(input.childSessionId)
    ? input.childSessionId
    : undefined;
  try {
    await input.host.requestAs<Receipt>(input.subject, {
      origin: 'automation',
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(parentLeadSessionId)}/messages`,
      payload: {
        text: buildChildDecisionRelayBody(input),
        requestId,
        replyMode: 'none',
        ...(fromSessionId && { fromSessionId }),
      },
    });
    return { relayed: true, requestId, parentLeadSessionId };
  } catch (error) {
    console.warn(
      '[pier.captain] Child->parent decision relay failed; failing open to Captain inbox:',
      error instanceof Error ? error.message : String(error),
    );
    return {
      relayed: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface HandleDeferredChildTurnInput {
  host: PierPluginServerHost;
  subject: PluginSubject;
  captainId: string;
  ownerId: string;
  matterId: string;
  matterTitle: string;
  sessionId: string;
  sourceTurnId: string;
  parentMatterId: string;
  parentMatterTitle: string;
  parentLeadSessionId?: string;
  assistantText: string;
  isFailure: boolean;
  failureDetail?: string;
  isTurnEvent: boolean;
  triggeredByHuman: boolean;
  outcome: TriageDecisionOutcome | { verdict: 'digest' | 'ignore' };
  resolveDeferredSummary: (params: {
    assistantText: string;
    isFailure: boolean;
    parentMatterTitle: string;
    failureDetail?: string;
  }) => string;
  archiveDigest: (params: {
    summaryText: string;
    needsLook?: boolean;
    relayedToParent?: boolean;
    relayRequestId?: string;
    onBeforeArchive?: () => Promise<void>;
  }) => Promise<boolean>;
  supersedeOlder?: () => Promise<void>;
}

/**
 * Handles a child-matter turn when an active co-managed parent lead exists.
 * Returns `true` if handled (deferred silently for progress, or relayed to active parent
 * for genuine decisions); returns `false` if relaying a genuine decision failed so the
 * caller fails open and surfaces the card in Captain's inbox (zero black hole).
 */
export async function handleDeferredChildTurn(
  input: HandleDeferredChildTurnInput,
): Promise<boolean> {
  let relayResult: { relayed: true; requestId: string } | undefined;
  if (input.outcome.verdict === 'decision') {
    const attempted = await relayChildDecisionToParent({
      host: input.host,
      subject: input.subject,
      captainId: input.captainId,
      childMatterId: input.matterId,
      childMatterTitle: input.matterTitle,
      childSessionId: input.sessionId,
      sourceTurnId: input.sourceTurnId,
      parentMatterId: input.parentMatterId,
      parentMatterTitle: input.parentMatterTitle,
      parentLeadSessionId: input.parentLeadSessionId,
      outcome: input.outcome,
    });
    if (!attempted.relayed) return false;
    relayResult = { relayed: true, requestId: attempted.requestId };
  }

  const deferredSummary = input.resolveDeferredSummary({
    assistantText: input.assistantText,
    isFailure: input.isFailure,
    parentMatterTitle: input.parentMatterTitle,
    failureDetail: input.failureDetail,
  });
  const beforeArchive =
    input.isTurnEvent && input.triggeredByHuman ? input.supersedeOlder : undefined;
  if (deferredSummary) {
    await input.archiveDigest({
      summaryText: deferredSummary,
      ...((input.isFailure || Boolean(relayResult)) && { needsLook: true }),
      ...(relayResult && { relayedToParent: true, relayRequestId: relayResult.requestId }),
      onBeforeArchive: beforeArchive,
    });
  } else if (beforeArchive) {
    await beforeArchive();
  }
  return true;
}
