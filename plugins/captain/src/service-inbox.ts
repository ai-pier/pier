import { randomUUID } from 'node:crypto';
import { PierError, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import { isInboxItemAuthorized, loadRequestAclContext } from './acl-filter.ts';
import {
  buildArchiveDigestEntryInput,
  buildArchivePolicyInput,
  buildDelegateToCaptainPrompt,
  formatDecisionOptionReply,
} from './delegate-prompt.ts';
import type { CaptainEventPublisher } from './events.ts';
import { captureRecoverableSubject, resolveOwnerId } from './identity.ts';
import {
  inspectDeliveryOperation,
  isDefinitiveClientRejection,
  parsePendingHandoffCloseReason,
  resolvePriorDeliveryTarget,
} from './inbox-delivery-reconcile.ts';
import type { CaptainInboxItem, CaptainInstance, CaptainTriagePolicy } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import { evaluateCaptainScope } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';
import { inboxItemToDecisionCard } from './triage-pipeline.ts';

export interface DecideInboxInput {
  optionId?: string;
  replyText?: string;
  delegateToCaptain?: boolean;
  expectedVersion?: number;
  requestId?: string;
}

export interface LearnProgressInput {
  scope?: 'matter' | 'global';
  note?: string;
  expectedVersion?: number;
}

export interface DeliverSubjectInboxMessageInput {
  subject: PluginSubject;
  ownerId: string;
  captain: CaptainInstance;
  item: CaptainInboxItem;
  expectedVersion: number;
  requestId: string;
  targetSessionId: string;
  origin: 'human' | 'automation';
  targetState?: 'replied' | 'delegated' | 'dismissed';
  text: string | ((claimed: CaptainInboxItem) => string);
  extraPayload?: Record<string, unknown>;
  pendingCloseReason?: string;
  closeReason?: string;
  eventExtra?: Record<string, unknown>;
}

export interface ArchiveInboxDigestInput {
  ownerId: string;
  item: CaptainInboxItem;
  expectedVersion: number;
  learnScope: 'none' | 'matter' | 'category';
  closeReason?: string;
  note?: string;
  extraEvent?: Record<string, unknown>;
}

export class CaptainInboxService {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly events: CaptainEventPublisher;

  constructor(deps: {
    host: PierPluginServerHost;
    store: CaptainStore;
    events: CaptainEventPublisher;
  }) {
    this.host = deps.host;
    this.store = deps.store;
    this.events = deps.events;
  }

  private async loadItemContext(
    req: unknown,
    itemId: string,
    checkAcl: boolean,
  ): Promise<{ ownerId: string; captain: CaptainInstance; existing: CaptainInboxItem }> {
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getInboxItem(itemId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const captain = await this.store.getCaptain(
      this.host.workspace().id,
      ownerId,
      existing.captainId,
    );
    if (checkAcl) {
      const acl = await loadRequestAclContext(this.host, req);
      const ok = await isInboxItemAuthorized({
        acl,
        captain,
        item: existing,
        checkMutedForOpen: false,
      });
      if (!ok || !captain) {
        throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
      }
      return { ownerId, captain, existing };
    }
    if (!captain) {
      throw new PierError('forbidden', '无权操作该待拍板条目。', 403);
    }
    return { ownerId, captain, existing };
  }

  async emitInboxUpdated(
    ownerId: string,
    item: CaptainInboxItem,
    options?: { sessionId?: string; extra?: Record<string, unknown> },
  ): Promise<void> {
    await this.events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: item.id,
      ...(options?.sessionId && { sessionId: options.sessionId }),
      payload: {
        captainId: item.captainId,
        itemId: item.id,
        matterId: item.matterId,
        state: item.state,
        ...options?.extra,
      },
    });
  }

  private async verifyDeliveryAcl(
    req: unknown,
    captain: CaptainInstance,
    item: CaptainInboxItem,
    mode: 'lead' | 'delegate',
  ): Promise<string> {
    const acl = await loadRequestAclContext(this.host, req);
    const ancestors = acl.ancestorIdsByMatter.get(item.matterId) ?? [];
    const scope = evaluateCaptainScope(
      captain.scope,
      item.matterId,
      ancestors,
      captain.scopeCorrupted,
    );
    if (scope.isolated || captain.scopeCorrupted) {
      throw new PierError(
        'matter_isolated',
        mode === 'delegate'
          ? '该事项已被完全隔离，禁止交由船长核查。'
          : '该事项已被完全隔离，禁止原地回复。',
        403,
      );
    }
    if (acl.topologyAvailable && !acl.authorizedMatterIds.has(item.matterId)) {
      throw new PierError('forbidden', '无权访问该原事项。', 403);
    }

    if (mode === 'delegate') {
      if (!(await this.host.authorizeSession(req, 'read', item.sessionId))) {
        throw new PierError('session_access_denied', '无权访问该事项原会话。', 403);
      }
      if (!captain.sessionId) {
        throw new PierError('captain_not_started', '船长会话尚未启动，无法交给船长甄别。', 409);
      }
      if (!(await this.host.authorizeSession(req, 'reply', captain.sessionId))) {
        throw new PierError('session_access_denied', '无权向船长会话发送甄别委托。', 403);
      }
      return captain.sessionId;
    }

    if (typeof this.host.readSessionTopology === 'function') {
      const topo = (await this.host.readSessionTopology({ request: req })).get(item.sessionId);
      if (!topo || topo.groupId !== item.matterId || topo.role !== 'lead') {
        throw new PierError(
          'lead_session_changed',
          '原事项主控已变更或失效，请前往事项确认后再回复。',
          409,
        );
      }
    }
    if (!(await this.host.authorizeSession(req, 'reply', item.sessionId))) {
      throw new PierError('session_access_denied', '无权向该事项主控发送回复。', 403);
    }
    return item.sessionId;
  }

  private releaseClaim(captainId: string, target: CaptainInboxItem, requestId: string) {
    const clearPendingClose = Boolean(parsePendingHandoffCloseReason(target.closeReason));
    if (target.state === 'open' && !clearPendingClose) {
      return this.store.releaseInboxReplyClaim(target.id, captainId, target.version, requestId);
    }
    return this.store.updateInboxState(target.id, captainId, target.version, {
      state: target.state,
      replyRequestId: null,
      ...(clearPendingClose && { closeReason: null }),
    });
  }

  private async finalizeDeliveredItem(
    ownerId: string,
    captain: CaptainInstance,
    item: CaptainInboxItem,
    requestId: string,
    targetSessionId: string,
    targetState: 'replied' | 'delegated' | 'dismissed',
    closeReason?: string,
    eventExtra?: Record<string, unknown>,
  ): Promise<CaptainInboxItem> {
    const updated = await this.store.updateInboxState(item.id, captain.id, item.version, {
      state: targetState,
      replyRequestId: targetState === 'replied' ? requestId : null,
      ...(closeReason !== undefined && { closeReason }),
    });
    if (!updated) {
      const latest = await this.store.getInboxItem(item.id);
      if (
        (targetState === 'replied' &&
          latest?.state === 'replied' &&
          latest.replyRequestId === requestId) ||
        (targetState === 'delegated' && latest?.state === 'delegated' && !latest.replyRequestId) ||
        (targetState === 'dismissed' &&
          latest?.state === 'dismissed' &&
          (!closeReason || latest.closeReason === closeReason))
      ) {
        return latest;
      }
      throw new PierError('version_conflict', '指令已投递，待拍板条目状态已变更。', 409);
    }
    await this.emitInboxUpdated(ownerId, updated, {
      sessionId: targetSessionId,
      extra: eventExtra,
    });
    return updated;
  }

  /**
   * Single durable claim-before-send + operation-reconciliation delivery path shared
   * by human inline replies, delegate-to-captain triage handoffs, and authorized MCP replies.
   */
  async deliverSubjectInboxMessage(
    params: DeliverSubjectInboxMessageInput,
  ): Promise<{ item: CaptainInboxItem; receipt: Receipt }> {
    const {
      subject,
      ownerId,
      captain,
      requestId,
      targetSessionId,
      origin,
      targetState = 'replied',
      text,
      extraPayload,
      pendingCloseReason,
      closeReason,
      eventExtra,
    } = params;
    let current = params.item;
    let expectedVersion = params.expectedVersion;

    // A claim is durable before requestAs registers its operation. Only an explicit
    // terminal result lets another request reconcile or release it.
    if (
      (current.state === 'open' || current.state === 'delegated' || current.state === 'snoozed') &&
      current.replyRequestId
    ) {
      const prior = await inspectDeliveryOperation(this.host, current.replyRequestId);
      if (prior.kind === 'mismatch') {
        throw new PierError(
          'request_conflict',
          '历史回复操作身份与当前待拍板条目不匹配，已拒绝自动结案。',
          409,
        );
      }
      if (prior.kind === 'completed') {
        const priorTarget = resolvePriorDeliveryTarget({
          captain,
          item: current,
          completedSessionId: prior.sessionId,
          receipt: prior.receipt,
        });
        const reconciled = await this.finalizeDeliveredItem(
          ownerId,
          captain,
          current,
          current.replyRequestId,
          priorTarget.targetSessionId,
          priorTarget.targetState,
          priorTarget.closeReason ?? closeReason,
          priorTarget.wasDelegation ? { delegated: true } : eventExtra,
        );
        if (current.replyRequestId === requestId) {
          if (
            targetSessionId !== priorTarget.targetSessionId ||
            targetState !== priorTarget.targetState
          ) {
            throw new PierError('request_conflict', '该请求标识已用于其他回复目标。', 409);
          }
          return {
            item: reconciled,
            receipt: prior.receipt ?? { nativeId: targetSessionId, sessionId: targetSessionId },
          };
        }
        throw new PierError('version_conflict', '该待拍板条目已完成处理。', 409);
      }
      if (prior.kind !== 'failed' || expectedVersion !== current.version) {
        throw new PierError('version_conflict', '该待拍板条目正在处理或版本已变更。', 409);
      }
      const released = await this.releaseClaim(captain.id, current, current.replyRequestId);
      if (!released) throw new PierError('version_conflict', '该待拍板条目的回复状态已变更。', 409);
      current = released;
      expectedVersion = released.version;
    }

    const claimed =
      current.state === 'open' && !pendingCloseReason
        ? await this.store.claimInboxReply(current.id, captain.id, expectedVersion, requestId)
        : current.state === 'open' || current.state === 'delegated' || current.state === 'snoozed'
          ? await this.store.updateInboxState(current.id, captain.id, expectedVersion, {
              state: current.state,
              replyRequestId: requestId,
              ...(pendingCloseReason !== undefined && { closeReason: pendingCloseReason }),
            })
          : undefined;
    if (!claimed) throw new PierError('version_conflict', '该待拍板条目已被处理或版本冲突。', 409);

    const outboundText = typeof text === 'function' ? text(claimed) : text;
    let receipt: Receipt;
    try {
      receipt = await this.host.requestAs<Receipt>(subject, {
        origin,
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(targetSessionId)}/messages`,
        payload: { text: outboundText, requestId, ...extraPayload },
      });
    } catch (error) {
      // Never recover deterministic 4xx rejections (notably 409 request_conflict) from
      // another completed Journal operation: release our un-dispatched claim and fail closed.
      if (isDefinitiveClientRejection(error)) {
        await this.releaseClaim(captain.id, claimed, requestId);
        throw error;
      }
      const outcome = await inspectDeliveryOperation(this.host, requestId, targetSessionId);
      if (outcome.kind === 'completed') {
        receipt = outcome.receipt ?? { nativeId: targetSessionId, sessionId: targetSessionId };
      } else if (outcome.kind === 'mismatch') {
        await this.releaseClaim(captain.id, claimed, requestId);
        throw new PierError(
          'request_conflict',
          '操作回执与当前回复目标或身份不匹配，已拒绝结案。',
          409,
        );
      } else {
        if (outcome.kind === 'failed') {
          await this.releaseClaim(captain.id, claimed, requestId);
        }
        throw error;
      }
    }

    const settled = await this.finalizeDeliveredItem(
      ownerId,
      captain,
      claimed,
      requestId,
      targetSessionId,
      targetState,
      closeReason,
      eventExtra,
    );
    return { item: settled, receipt };
  }

  /**
   * Inline reply directly to the originating Matter lead session (`origin: 'human'`).
   * Hard invariant: ZERO interaction with the Captain session, ZERO Captain turns or model calls.
   */
  async replyToItem(
    req: unknown,
    itemId: string,
    input: { text: string; expectedVersion: number; requestId?: string },
  ): Promise<{ item: CaptainInboxItem; receipt: Receipt }> {
    const { ownerId, captain, existing } = await this.loadItemContext(req, itemId, false);
    await this.verifyDeliveryAcl(req, captain, existing, 'lead');
    return this.deliverSubjectInboxMessage({
      subject: captureRecoverableSubject(this.host, req),
      ownerId,
      captain,
      item: existing,
      expectedVersion: input.expectedVersion,
      requestId: input.requestId ?? randomUUID(),
      targetSessionId: existing.sessionId,
      origin: 'human',
      targetState: 'replied',
      text: input.text,
    });
  }

  /**
   * Unified decision handler: recommended option, custom text, or delegate-to-captain triage.
   * Strictly re-verifies Owner ACL on both the original matter and target session before delivery.
   */
  async decideItem(
    req: unknown,
    itemId: string,
    input: DecideInboxInput,
  ): Promise<{ ok: true; receiptNote: string; item: CaptainInboxItem; receipt: Receipt }> {
    const { ownerId, captain, existing } = await this.loadItemContext(req, itemId, false);
    const card = inboxItemToDecisionCard(existing);
    const selectedOption = input.optionId
      ? card.options.find((opt) => opt.id === input.optionId)
      : undefined;

    if (input.optionId && !selectedOption && !input.replyText?.trim() && !input.delegateToCaptain) {
      throw new PierError('invalid_option', '未找到对应的推荐决策选项。', 400);
    }

    if (input.delegateToCaptain) {
      const captainSessionId = await this.verifyDeliveryAcl(req, captain, existing, 'delegate');
      const { item: delegated, receipt } = await this.deliverSubjectInboxMessage({
        subject: captureRecoverableSubject(this.host, req),
        ownerId,
        captain,
        item: existing,
        expectedVersion: input.expectedVersion ?? existing.version,
        requestId: input.requestId ?? randomUUID(),
        targetSessionId: captainSessionId,
        origin: 'human',
        targetState: 'delegated',
        text: (claimed) =>
          buildDelegateToCaptainPrompt({
            item: existing,
            card,
            delegatedVersion: claimed.version + 1,
            userNote: input.replyText,
          }),
        eventExtra: { delegated: true },
      });
      return {
        ok: true,
        receiptNote: `已交给船长甄别「${existing.matterTitle}」`,
        item: delegated,
        receipt,
      };
    }

    await this.verifyDeliveryAcl(req, captain, existing, 'lead');
    const { outboundText, receiptNote } = formatDecisionOptionReply({
      matterTitle: existing.matterTitle,
      selectedOption,
      customReply: input.replyText?.trim() ?? '',
    });

    const { item: replied, receipt } = await this.deliverSubjectInboxMessage({
      subject: captureRecoverableSubject(this.host, req),
      ownerId,
      captain,
      item: existing,
      expectedVersion: input.expectedVersion ?? existing.version,
      requestId: input.requestId ?? randomUUID(),
      targetSessionId: existing.sessionId,
      origin: 'human',
      targetState: 'replied',
      text: outboundText,
      eventExtra: { delegated: false, ...(selectedOption && { optionId: selectedOption.id }) },
    });
    return { ok: true, receiptNote, item: replied, receipt };
  }

  /**
   * Archives an inbox item into `digest_archive` and optionally persists a `captain_triage_policies`
   * rule, with ZERO outbound messages to the originating Matter lead.
   */
  async archiveItemToDigest(
    input: ArchiveInboxDigestInput,
  ): Promise<{ item: CaptainInboxItem; policy?: CaptainTriagePolicy }> {
    const { ownerId, item, expectedVersion, learnScope, closeReason, extraEvent } = input;
    let policy: CaptainTriagePolicy | undefined;
    if (learnScope === 'matter' || learnScope === 'category') {
      const created = await this.store.createTriagePolicy(
        buildArchivePolicyInput({ ownerId, item, learnScope, note: input.note }),
      );
      policy = created.policy;
    }

    const archived = await this.store.updateInboxState(item.id, item.captainId, expectedVersion, {
      state: 'archived',
      replyRequestId: null,
      ...(closeReason !== undefined && { closeReason }),
    });
    if (!archived) throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);

    await this.store.createDigestEntry(
      buildArchiveDigestEntryInput({ ownerId, item, filtered: Boolean(policy) }),
    );
    await this.emitInboxUpdated(ownerId, archived, {
      sessionId: item.sessionId,
      extra: { ...extraEvent, ...(policy && { policyId: policy.id }) },
    });
    return { item: archived, ...(policy && { policy }) };
  }

  async learnProgressFromItem(
    req: unknown,
    itemId: string,
    input: LearnProgressInput,
  ): Promise<{ ok: true; policy: CaptainTriagePolicy }> {
    const { ownerId, existing } = await this.loadItemContext(req, itemId, true);
    const { policy } = await this.archiveItemToDigest({
      ownerId,
      item: existing,
      expectedVersion: input.expectedVersion ?? existing.version,
      learnScope: input.scope === 'global' ? 'category' : 'matter',
      note: input.note,
    });
    return { ok: true, policy: policy! };
  }

  async listTriagePolicies(req: unknown, captainId?: string): Promise<CaptainTriagePolicy[]> {
    const ownerId = resolveOwnerId(this.host, req);
    if (captainId) {
      const captain = await this.store.getCaptain(this.host.workspace().id, ownerId, captainId);
      if (!captain) throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    }
    return this.store.listTriagePolicies({
      ownerSubject: ownerId,
      ...(captainId && { captainId }),
      includeGlobal: true,
    });
  }

  async deleteTriagePolicy(req: unknown, policyId: string): Promise<boolean> {
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getTriagePolicy(policyId);
    if (!existing || existing.ownerSubject !== ownerId) {
      throw new PierError('policy_not_found', '未找到指定的分诊策略。', 404);
    }
    if (!(await this.store.deleteTriagePolicy(ownerId, policyId))) {
      throw new PierError('policy_not_found', '未找到指定的分诊策略。', 404);
    }
    return true;
  }

  async snoozeItem(
    req: unknown,
    itemId: string,
    input: { until?: string; durationMinutes?: number; expectedVersion: number },
  ): Promise<CaptainInboxItem> {
    const { ownerId, existing } = await this.loadItemContext(req, itemId, true);
    const snoozeUntil =
      input.until ?? new Date(Date.now() + (input.durationMinutes ?? 60) * 60_000).toISOString();
    const updated = await this.store.updateInboxState(
      existing.id,
      existing.captainId,
      input.expectedVersion,
      { state: 'snoozed', snoozeUntil },
    );
    if (!updated) throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);
    await this.emitInboxUpdated(ownerId, updated);
    return updated;
  }

  async dismissItem(
    req: unknown,
    itemId: string,
    expectedVersion: number,
    reason?: string,
  ): Promise<CaptainInboxItem> {
    const { ownerId, existing } = await this.loadItemContext(req, itemId, true);
    const cleanReason = reason?.trim()
      ? `user_dismiss:${sanitizeProjectionText(reason, 200, 'dismissed')}`
      : undefined;
    const updated = await this.store.updateInboxState(
      existing.id,
      existing.captainId,
      expectedVersion,
      { state: 'dismissed', ...(cleanReason && { closeReason: cleanReason }) },
    );
    if (!updated) throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);
    await this.emitInboxUpdated(ownerId, updated);
    return updated;
  }
}
