import { PierError, type Detail } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import {
  PARENT_DECISION_CAUSAL_WINDOW_MS,
  SUPERSEDED_BY_PARENT_CLOSE_REASON,
  isSyntheticUserEnvelopeMessage,
  supersedeChildDecisionsByParent,
} from './collector-lineage.ts';
import type { CaptainEventPublisher } from './events.ts';
import {
  CAPTAIN_DEFAULT_OWNER_ID,
  type CaptainInboxItem,
  type CaptainInboxState,
} from './model.ts';
import type { CaptainStore } from './store/contract.ts';

export interface ExternalResolutionDecision {
  state: Extract<CaptainInboxState, 'resolved_externally' | 'superseded'>;
  reason: string;
}

export interface InboxReconcileSummary {
  checked: number;
  resolvedExternally: number;
  superseded: number;
  skipped: number;
}

const DEFAULT_RECONCILE_LIMIT = 200;
const DEFAULT_RECONCILE_COOLDOWN_MS = 15_000;
const TERMINAL_DELEGATION_STATUSES = new Set(['completed', 'cancelled']);
const PROTECTED_DECISION_REASONS = new Set([
  'explicit_confirmation',
  'high_risk_confirmation',
  'option_tradeoff',
  'unresolved_blocker',
  'l0_turn_failed',
]);

function isProtectedUnansweredDecision(item: CaptainInboxItem): boolean {
  if (item.severity === 'urgent' || item.sourceKind === 'failed') return true;
  return Boolean(item.triageReason && PROTECTED_DECISION_REASONS.has(item.triageReason));
}

export function extractDelegationIdFromSourceTurnId(sourceTurnId: string): string | undefined {
  if (!sourceTurnId.startsWith('escalation:')) return undefined;
  const rest = sourceTurnId.slice('escalation:'.length);
  const sepIdx = rest.lastIndexOf(':');
  const raw = sepIdx > 0 ? rest.slice(0, sepIdx) : rest;
  const trimmed = raw.trim();
  return trimmed && trimmed !== 'matter' ? trimmed : undefined;
}

function extractSyntheticKey(
  sourceTurnId: string,
  prefix: 'approval:' | 'input:',
): string | undefined {
  if (!sourceTurnId.startsWith(prefix)) return undefined;
  const key = sourceTurnId.slice(prefix.length).trim();
  return key || undefined;
}

function parseMs(iso: string | undefined): number {
  if (!iso) return Number.NaN;
  return Date.parse(iso);
}

/**
 * Single authoritative evaluator determining whether an open Captain inbox item
 * has already been handled in its originating session or superseded by newer
 * progress/terminal delegation state.
 *
 * Shared by real-time event reconciliation and startup/on-demand catch-up.
 */
export function evaluateOpenItemExternalResolution(params: {
  item: CaptainInboxItem;
  detail?: Detail;
  delegationStatus?: string;
  automatedRequestIds?: ReadonlySet<string>;
}): ExternalResolutionDecision | undefined {
  const { item, detail, delegationStatus, automatedRequestIds } = params;
  if (item.state !== 'open' || item.replyRequestId) return undefined;

  // 1. Linked delegation reached a terminal state (`completed` / `cancelled`).
  if (delegationStatus && TERMINAL_DELEGATION_STATUSES.has(delegationStatus)) {
    return {
      state: 'resolved_externally',
      reason: `auto_close:delegation_${delegationStatus}`,
    };
  }

  if (!detail) return undefined;

  // 2. Originating session archived.
  if (detail.session?.archived === true) {
    return {
      state: 'resolved_externally',
      reason: 'auto_close:origin_session_archived',
    };
  }

  // Captain self-created cards stay open until explicitly dismissed/replied by the user
  // or closed by Captain via captain_inbox_resolve — ordinary chats in Captain's session
  // must NEVER auto-close them.
  if (item.sourceKind === 'captain') {
    return undefined;
  }

  const activityState = detail.session?.activity?.state;

  // 3. L0 approval / waiting-input items close once the blocking prompt is cleared.
  if (item.sourceKind === 'approval' || item.sourceTurnId.startsWith('approval:')) {
    const key = extractSyntheticKey(item.sourceTurnId, 'approval:');
    const unresolved = detail.approvals?.filter((a) => !a.outcome) ?? [];
    const stillWaiting =
      activityState === 'waiting-approval' &&
      (unresolved.length === 0 || !key || unresolved.some((a) => a.key === key));
    if (!stillWaiting && (!key || !unresolved.some((a) => a.key === key))) {
      return {
        state: 'resolved_externally',
        reason: 'auto_close:approval_resolved',
      };
    }
    return undefined;
  }

  if (item.sourceKind === 'input' || item.sourceTurnId.startsWith('input:')) {
    const key = extractSyntheticKey(item.sourceTurnId, 'input:');
    const pending = detail.pendingQuestions ?? [];
    const stillWaiting =
      activityState === 'waiting-input' &&
      (pending.length === 0 || !key || pending.some((q) => q.key === key));
    if (!stillWaiting && (!key || !pending.some((q) => q.key === key))) {
      return {
        state: 'resolved_externally',
        reason: 'auto_close:input_answered',
      };
    }
    return undefined;
  }

  const isSyntheticTurn =
    item.sourceTurnId.startsWith('escalation:') || item.sourceTurnId.startsWith('cursor:');
  const messages = detail.messages ?? [];
  const turns = detail.turns ?? [];

  // 4. Exact turn-order check when `sourceTurnId` appears in the recent transcript window.
  const protectedDecision = isProtectedUnansweredDecision(item);
  if (!isSyntheticTurn) {
    let lastSourceMsgIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.turnId === item.sourceTurnId) {
        lastSourceMsgIdx = i;
        break;
      }
    }
    const syntheticTurns = new Set<string>();
    let sawAnySyntheticUserAfter = false;
    let sawNewerNonSyntheticTurn = false;
    if (lastSourceMsgIdx >= 0) {
      for (let i = lastSourceMsgIdx + 1; i < messages.length; i += 1) {
        const msg = messages[i];
        if (!msg || msg.provisional) continue;
        if (msg.role === 'user') {
          if (isSyntheticUserEnvelopeMessage(msg, automatedRequestIds)) {
            sawAnySyntheticUserAfter = true;
            if (msg.turnId) syntheticTurns.add(msg.turnId);
            continue;
          }
          return {
            state: 'resolved_externally',
            reason: 'auto_close:user_replied_in_origin',
          };
        }
        if (
          msg.turnId &&
          msg.turnId !== item.sourceTurnId &&
          !syntheticTurns.has(msg.turnId) &&
          !sawAnySyntheticUserAfter
        ) {
          sawNewerNonSyntheticTurn = true;
        }
      }
    }

    const sourceTurnIdx = turns.findIndex((t) => t.id === item.sourceTurnId);
    const hasCompletedNonSyntheticNewerTurn =
      !sawAnySyntheticUserAfter &&
      sourceTurnIdx >= 0 &&
      turns
        .slice(sourceTurnIdx + 1)
        .some((t) => t.status !== 'running' && !syntheticTurns.has(t.id));
    if (!protectedDecision && (sawNewerNonSyntheticTurn || hasCompletedNonSyntheticNewerTurn)) {
      return { state: 'superseded', reason: 'auto_close:superseded_by_newer_turn' };
    }
    if (lastSourceMsgIdx >= 0 || sourceTurnIdx >= 0) return undefined;
  }

  // 5. Fallback check when the inbox item predates the recent turn window
  //    or uses a synthetic turn ID (e.g. `escalation:*` / `cursor:*`).
  const itemCreatedMs = parseMs(item.createdAt);
  if (Number.isFinite(itemCreatedMs)) {
    let sawAnyMessageTimestamp = false;
    let sawAnySyntheticUserAfter = false;
    const syntheticTurns = new Set<string>();
    let sawNewerNonSyntheticTurn = false;
    for (const msg of messages) {
      if (!msg || msg.provisional) continue;
      const msgMs = parseMs(msg.at);
      if (!Number.isFinite(msgMs)) continue;
      sawAnyMessageTimestamp = true;
      if (msgMs <= itemCreatedMs) continue;
      if (msg.role === 'user') {
        if (isSyntheticUserEnvelopeMessage(msg, automatedRequestIds)) {
          sawAnySyntheticUserAfter = true;
          if (msg.turnId) syntheticTurns.add(msg.turnId);
          continue;
        }
        return { state: 'resolved_externally', reason: 'auto_close:user_replied_in_origin' };
      }
      if (
        !isSyntheticTurn &&
        msg.turnId &&
        msg.turnId !== item.sourceTurnId &&
        !syntheticTurns.has(msg.turnId) &&
        !sawAnySyntheticUserAfter
      ) {
        sawNewerNonSyntheticTurn = true;
      }
    }
    if (!protectedDecision && sawNewerNonSyntheticTurn) {
      return { state: 'superseded', reason: 'auto_close:superseded_by_newer_turn' };
    }

    const sessionUpdatedMs = parseMs(detail.session?.updatedAt);
    if (
      !isSyntheticTurn &&
      !sawAnyMessageTimestamp &&
      turns.length > 0 &&
      Number.isFinite(sessionUpdatedMs) &&
      sessionUpdatedMs > itemCreatedMs
    ) {
      const hasHuman = messages.some(
        (m) =>
          !m.provisional &&
          m.role === 'user' &&
          !isSyntheticUserEnvelopeMessage(m, automatedRequestIds) &&
          m.turnId !== item.sourceTurnId,
      );
      if (hasHuman) {
        return { state: 'resolved_externally', reason: 'auto_close:user_replied_in_origin' };
      }
      const hasSynthetic = messages.some(
        (m) =>
          !m.provisional &&
          m.role === 'user' &&
          isSyntheticUserEnvelopeMessage(m, automatedRequestIds) &&
          m.turnId !== item.sourceTurnId,
      );
      if (!protectedDecision && !hasSynthetic) {
        return { state: 'superseded', reason: 'auto_close:superseded_by_newer_turn' };
      }
    }
  }

  return undefined;
}

function isPermanentReadFailure(error: unknown): boolean {
  return (
    error instanceof PierError &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  );
}

export class CaptainInboxReconciler {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly events: CaptainEventPublisher;
  private closed = false;
  private lastFullReconcileMs = 0;
  private inflightFullReconcile?: Promise<InboxReconcileSummary>;

  constructor(deps: {
    host: PierPluginServerHost;
    store: CaptainStore;
    events: CaptainEventPublisher;
  }) {
    this.host = deps.host;
    this.store = deps.store;
    this.events = deps.events;
  }

  close(): void {
    this.closed = true;
  }

  private async resolveSubject(ownerId: string, captainId: string): Promise<PluginSubject> {
    const persisted = await this.store.getSubject(captainId);
    if (persisted?.subject) return persisted.subject;
    return {
      id: ownerId,
      role: ownerId === CAPTAIN_DEFAULT_OWNER_ID ? 'admin' : 'user',
    };
  }

  private async readSessionDetail(
    subject: PluginSubject,
    sessionId: string,
  ): Promise<Detail | undefined> {
    try {
      return await this.host.requestAs<Detail>(subject, {
        origin: 'automation',
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}?turns=4`,
      });
    } catch (error) {
      if (!isPermanentReadFailure(error)) {
        console.warn(
          '[pier.captain] Reconciler session read failed; keeping item open:',
          error instanceof Error ? error.message : String(error),
        );
      }
      return undefined;
    }
  }

  private async readDelegationStatus(
    subject: PluginSubject,
    delegationId: string,
  ): Promise<string | undefined> {
    if (this.host.workspace().sessionGroupingPluginId !== 'matters') return undefined;
    try {
      const res = await this.host.requestAs<{ status?: string; delegation?: { status?: string } }>(
        subject,
        {
          origin: 'automation',
          method: 'GET',
          url: `/api/matters/delegations/${encodeURIComponent(delegationId)}`,
        },
      );
      const status = res?.status ?? res?.delegation?.status;
      return typeof status === 'string' ? status : undefined;
    } catch (error) {
      if (!isPermanentReadFailure(error)) {
        console.warn(
          '[pier.captain] Reconciler delegation read failed; keeping item open:',
          error instanceof Error ? error.message : String(error),
        );
      }
      return undefined;
    }
  }

  private async applyExternalResolution(
    item: CaptainInboxItem,
    decision: ExternalResolutionDecision,
  ): Promise<boolean> {
    const updated = await this.store.resolveInboxExternally(item.id, item.captainId, item.version, {
      state: decision.state,
      closeReason: decision.reason,
    });
    if (!updated) return false;
    await this.events.emit({
      type: 'inbox.updated',
      ownerId: item.ownerId,
      resourceId: updated.id,
      sessionId: item.sessionId,
      payload: {
        captainId: updated.captainId,
        itemId: updated.id,
        matterId: updated.matterId,
        state: updated.state,
        closeReason: decision.reason,
        ...(updated.triageReason && { triageReason: updated.triageReason }),
      },
    });
    return true;
  }

  async supersedeChildrenConsolidatedByParent(params: {
    captainId: string;
    parentItemId: string;
    childSessionIds: readonly string[];
    causalWindowMs?: number;
    closeReason?: string;
  }): Promise<CaptainInboxItem[]> {
    return supersedeChildDecisionsByParent({
      store: this.store,
      events: this.events,
      captainId: params.captainId,
      parentItemId: params.parentItemId,
      childSessionIds: params.childSessionIds,
      causalWindowMs: params.causalWindowMs ?? PARENT_DECISION_CAUSAL_WINDOW_MS,
      closeReason: params.closeReason ?? SUPERSEDED_BY_PARENT_CLOSE_REASON,
    });
  }

  async resolveByDelegationTerminal(
    delegationId: string,
    terminalStatus: 'completed' | 'cancelled',
  ): Promise<number> {
    const trimmed = delegationId.trim();
    if (!trimmed) return 0;
    const openItems = await this.store.listOpenInboxByDelegation(trimmed);
    let closed = 0;
    for (const item of openItems) {
      if (item.replyRequestId) continue;
      const ok = await this.applyExternalResolution(item, {
        state: 'resolved_externally',
        reason: `auto_close:delegation_${terminalStatus}`,
      });
      if (ok) closed += 1;
    }
    return closed;
  }

  async supersedeOlderForSession(params: {
    captainId: string;
    sessionId: string;
    excludeSourceTurnId?: string;
    excludeItemId?: string;
    reason?: string;
  }): Promise<number> {
    const { captainId, sessionId, excludeSourceTurnId, excludeItemId } = params;
    const reason = params.reason ?? 'auto_close:superseded_by_newer_turn';
    const openItems = await this.store.listOpenInboxBySession(sessionId);
    let closed = 0;
    for (const item of openItems) {
      if (item.captainId !== captainId) continue;
      if (item.replyRequestId) continue;
      if (excludeItemId && item.id === excludeItemId) continue;
      if (excludeSourceTurnId && item.sourceTurnId === excludeSourceTurnId) continue;
      // Preserve live approval/input/escalation gates and Captain self-created cards.
      if (
        item.sourceKind === 'approval' ||
        item.sourceKind === 'input' ||
        item.sourceKind === 'escalation' ||
        item.sourceKind === 'captain' ||
        item.sourceTurnId.startsWith('approval:') ||
        item.sourceTurnId.startsWith('input:') ||
        item.sourceTurnId.startsWith('escalation:') ||
        item.sourceTurnId.startsWith('captain:')
      ) {
        continue;
      }
      const ok = await this.applyExternalResolution(item, {
        state: 'superseded',
        reason,
      });
      if (ok) closed += 1;
    }
    return closed;
  }

  async reconcileSessionOpenItems(
    sessionId: string,
    prefetchedDetail?: Detail,
  ): Promise<InboxReconcileSummary> {
    const summary: InboxReconcileSummary = {
      checked: 0,
      resolvedExternally: 0,
      superseded: 0,
      skipped: 0,
    };
    const openItems = await this.store.listOpenInboxBySession(sessionId);
    if (!openItems.length) return summary;

    const detailByGroup = new Map<string, Detail | undefined>();
    const delegationStatusCache = new Map<string, string | undefined>();
    const automatedRequestIdsByCaptain = new Map<string, ReadonlySet<string>>();

    for (const item of openItems) {
      if (item.replyRequestId) {
        summary.skipped += 1;
        continue;
      }
      summary.checked += 1;
      const subject = await this.resolveSubject(item.ownerId, item.captainId);
      const groupKey = `${subject.id}\0${subject.role}`;

      let automatedRequestIds = automatedRequestIdsByCaptain.get(item.captainId);
      if (!automatedRequestIds) {
        const routes = await this.store.listRoutes({ captainId: item.captainId, limit: 200 });
        const ids = new Set<string>();
        for (const r of routes) {
          if (r.requestId) ids.add(r.requestId);
          if (r.callbackRequestId) ids.add(r.callbackRequestId);
        }
        automatedRequestIds = ids;
        automatedRequestIdsByCaptain.set(item.captainId, ids);
      }

      let detail = prefetchedDetail;
      if (!detail) {
        if (detailByGroup.has(groupKey)) {
          detail = detailByGroup.get(groupKey);
        } else {
          detail = await this.readSessionDetail(subject, sessionId);
          detailByGroup.set(groupKey, detail);
        }
      }

      let delegationStatus: string | undefined;
      const delegationId = extractDelegationIdFromSourceTurnId(item.sourceTurnId);
      if (delegationId) {
        const delKey = `${groupKey}\0${delegationId}`;
        if (delegationStatusCache.has(delKey)) {
          delegationStatus = delegationStatusCache.get(delKey);
        } else {
          delegationStatus = await this.readDelegationStatus(subject, delegationId);
          delegationStatusCache.set(delKey, delegationStatus);
        }
      }

      const decision = evaluateOpenItemExternalResolution({
        item,
        detail,
        delegationStatus,
        automatedRequestIds,
      });
      if (!decision) continue;

      const applied = await this.applyExternalResolution(item, decision);
      if (!applied) continue;
      if (decision.state === 'resolved_externally') summary.resolvedExternally += 1;
      else summary.superseded += 1;
    }

    return summary;
  }

  async reconcileAllOpenItems(options?: {
    limit?: number;
    ownerId?: string;
    captainId?: string;
  }): Promise<InboxReconcileSummary> {
    const summary: InboxReconcileSummary = {
      checked: 0,
      resolvedExternally: 0,
      superseded: 0,
      skipped: 0,
    };
    const openItems = await this.store.listInboxItems({
      ...(options?.ownerId && { ownerId: options.ownerId }),
      ...(options?.captainId && { captainId: options.captainId }),
      state: 'open',
      limit: Math.max(1, Math.min(200, options?.limit ?? DEFAULT_RECONCILE_LIMIT)),
    });
    if (!openItems.length) {
      this.lastFullReconcileMs = Date.now();
      return summary;
    }

    const sessionIds = [...new Set(openItems.map((i) => i.sessionId))];
    for (const sessionId of sessionIds) {
      if (this.closed) break;
      const part = await this.reconcileSessionOpenItems(sessionId);
      summary.checked += part.checked;
      summary.resolvedExternally += part.resolvedExternally;
      summary.superseded += part.superseded;
      summary.skipped += part.skipped;
    }

    if (!this.closed) {
      this.lastFullReconcileMs = Date.now();
    }
    if (summary.resolvedExternally > 0 || summary.superseded > 0) {
      console.info(
        '[pier.captain] Reconciled open inbox items against origins:',
        JSON.stringify(summary),
      );
    }
    return summary;
  }

  /**
   * Coalesced, cooldown-bounded on-demand reconciliation for bootstrap/status reads
   * when open items exist and no full check ran recently.
   */
  async ensureRecentlyReconciled(
    cooldownMs = DEFAULT_RECONCILE_COOLDOWN_MS,
  ): Promise<InboxReconcileSummary | undefined> {
    if (this.closed) return undefined;
    if (this.inflightFullReconcile) return this.inflightFullReconcile;
    if (Date.now() - this.lastFullReconcileMs < cooldownMs) return undefined;
    const pending = this.reconcileAllOpenItems().finally(() => {
      if (this.inflightFullReconcile === pending) {
        this.inflightFullReconcile = undefined;
      }
    });
    this.inflightFullReconcile = pending;
    return pending;
  }
}
