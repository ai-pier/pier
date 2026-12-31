import { randomUUID } from 'node:crypto';
import { PierError, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { isInboxItemAuthorized, loadRequestAclContext } from './acl-filter.ts';
import type { CaptainEventPublisher } from './events.ts';
import { captureRecoverableSubject, resolveOwnerId } from './identity.ts';
import { inferTurnCategory, stripPoliteClosingQuestions } from './inbox-rules.ts';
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

  private async verifyLeadDeliveryAcl(params: {
    req: unknown;
    captain: CaptainInstance;
    item: CaptainInboxItem;
  }): Promise<void> {
    const { req, captain, item } = params;
    const acl = await loadRequestAclContext(this.host, req);
    const ancestors = acl.ancestorIdsByMatter.get(item.matterId) ?? [];
    const scopeDecision = evaluateCaptainScope(
      captain.scope,
      item.matterId,
      ancestors,
      captain.scopeCorrupted,
    );
    if (scopeDecision.isolated || captain.scopeCorrupted) {
      throw new PierError('matter_isolated', '该事项已被完全隔离，禁止原地回复。', 403);
    }

    if (acl.topologyAvailable && !acl.authorizedMatterIds.has(item.matterId)) {
      throw new PierError('forbidden', '无权访问该原事项。', 403);
    }

    if (typeof this.host.readSessionTopology === 'function') {
      const topology = await this.host.readSessionTopology({ request: req });
      const currentTopo = topology.get(item.sessionId);
      if (!currentTopo || currentTopo.groupId !== item.matterId || currentTopo.role !== 'lead') {
        throw new PierError(
          'lead_session_changed',
          '原事项主控已变更或失效，请前往事项确认后再回复。',
          409,
        );
      }
    }

    const allowed = await this.host.authorizeSession(req, 'reply', item.sessionId);
    if (!allowed) {
      throw new PierError('session_access_denied', '无权向该事项主控发送回复。', 403);
    }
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
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getInboxItem(itemId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const captain = await this.store.getCaptain(workspaceId, ownerId, existing.captainId);
    if (!captain) {
      throw new PierError('forbidden', '无权操作该待拍板条目。', 403);
    }

    await this.verifyLeadDeliveryAcl({ req, captain, item: existing });

    const requestId = input.requestId ?? randomUUID();
    const claimed = await this.store.claimInboxReply(
      existing.id,
      captain.id,
      input.expectedVersion,
      requestId,
    );
    if (!claimed) {
      throw new PierError('version_conflict', '该待拍板条目已被处理或版本冲突。', 409);
    }

    const subject = captureRecoverableSubject(this.host, req);
    const receipt = await this.host.requestAs<Receipt>(subject, {
      origin: 'human',
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(existing.sessionId)}/messages`,
      payload: {
        text: input.text,
        requestId,
      },
    });

    const replied =
      (await this.store.updateInboxState(claimed.id, captain.id, claimed.version, {
        state: 'replied',
        replyRequestId: requestId,
      })) ?? claimed;

    await this.events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: replied.id,
      sessionId: existing.sessionId,
      payload: {
        captainId: captain.id,
        itemId: replied.id,
        matterId: replied.matterId,
        state: replied.state,
      },
    });

    return { item: replied, receipt };
  }

  /**
   * Unified decision handler: recommended option, custom text, or delegate-to-captain.
   * Strictly re-verifies Owner ACL on both the original matter and lead session before delivery.
   */
  async decideItem(
    req: unknown,
    itemId: string,
    input: DecideInboxInput,
  ): Promise<{ ok: true; receiptNote: string; item: CaptainInboxItem; receipt: Receipt }> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getInboxItem(itemId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const captain = await this.store.getCaptain(workspaceId, ownerId, existing.captainId);
    if (!captain) {
      throw new PierError('forbidden', '无权操作该待拍板条目。', 403);
    }

    await this.verifyLeadDeliveryAcl({ req, captain, item: existing });

    const card = inboxItemToDecisionCard(existing);
    const selectedOption = input.optionId
      ? card.options.find((opt) => opt.id === input.optionId)
      : undefined;

    if (input.optionId && !selectedOption && !input.replyText?.trim() && !input.delegateToCaptain) {
      throw new PierError('invalid_option', '未找到对应的推荐决策选项。', 400);
    }

    let targetSessionId = existing.sessionId;
    let outboundText = '';
    let receiptNote = '';

    if (input.delegateToCaptain) {
      if (!captain.sessionId) {
        throw new PierError('captain_not_started', '船长会话尚未启动，无法委托船长代定。', 409);
      }
      const canReplyCaptain = await this.host.authorizeSession(req, 'reply', captain.sessionId);
      if (!canReplyCaptain) {
        throw new PierError('session_access_denied', '无权向船长会话发送委托指令。', 403);
      }
      targetSessionId = captain.sessionId;
      const extraHint = input.replyText?.trim() ? `\n补充要求：${input.replyText.trim()}` : '';
      outboundText = [
        `请代表我处理事项「${existing.matterTitle}」的待拍板问题并向原主控回复最终决定。`,
        `核心问题：${card.question}`,
        `事项 ID：${existing.matterId}`,
        ...(extraHint ? [extraHint.trim()] : []),
      ].join('\n');
      receiptNote = `已委托船长代为拍板「${existing.matterTitle}」`;
    } else {
      const custom = input.replyText?.trim() ?? '';
      if (selectedOption && custom) {
        outboundText = `${selectedOption.label}\n\n${custom}`;
        receiptNote = `已选择「${selectedOption.label}」并附言回复「${existing.matterTitle}」`;
      } else if (selectedOption) {
        outboundText = selectedOption.effect
          ? `${selectedOption.label}（${selectedOption.effect}）`
          : selectedOption.label;
        receiptNote = `已选择「${selectedOption.label}」并回复「${existing.matterTitle}」`;
      } else {
        outboundText = custom;
        receiptNote = `已直接回复「${existing.matterTitle}」`;
      }
    }

    const expectedVersion = input.expectedVersion ?? existing.version;
    const requestId = input.requestId ?? randomUUID();
    const claimed = await this.store.claimInboxReply(
      existing.id,
      captain.id,
      expectedVersion,
      requestId,
    );
    if (!claimed) {
      throw new PierError('version_conflict', '该待拍板条目已被处理或版本冲突。', 409);
    }

    const subject = captureRecoverableSubject(this.host, req);
    const receipt = await this.host.requestAs<Receipt>(subject, {
      origin: 'human',
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(targetSessionId)}/messages`,
      payload: {
        text: outboundText,
        requestId,
      },
    });

    const replied =
      (await this.store.updateInboxState(claimed.id, captain.id, claimed.version, {
        state: 'replied',
        replyRequestId: requestId,
      })) ?? claimed;

    await this.events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: replied.id,
      sessionId: targetSessionId,
      payload: {
        captainId: captain.id,
        itemId: replied.id,
        matterId: replied.matterId,
        state: replied.state,
        delegated: Boolean(input.delegateToCaptain),
        ...(selectedOption && { optionId: selectedOption.id }),
      },
    });

    return { ok: true, receiptNote, item: replied, receipt };
  }

  /**
   * Teaches Captain that similar updates should silently archive into `digest_archive`
   * without interrupting the user, persists a `captain_triage_policies` rule, moves the
   * item out of `open` into `digest_archive`, and emits `captain.inbox.updated`.
   */
  async learnProgressFromItem(
    req: unknown,
    itemId: string,
    input: LearnProgressInput,
  ): Promise<{ ok: true; policy: CaptainTriagePolicy }> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getInboxItem(itemId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const captain = await this.store.getCaptain(workspaceId, ownerId, existing.captainId);
    const acl = await loadRequestAclContext(this.host, req);
    if (
      !(await isInboxItemAuthorized({ acl, captain, item: existing, checkMutedForOpen: false }))
    ) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }

    const scope = input.scope ?? 'matter';
    const category = inferTurnCategory(existing.question ?? existing.summary);
    const patternKind = scope === 'global' ? 'category' : 'matter';
    const patternValue = scope === 'global' ? category : existing.matterId;
    const note =
      input.note?.trim() ||
      (scope === 'global'
        ? `全局归档同类（${category}）汇报至今日航志`
        : `将「${existing.matterTitle}」同类常规汇报归入今日航志`);

    const { policy } = await this.store.createTriagePolicy({
      id: randomUUID(),
      ownerSubject: ownerId,
      captainId: existing.captainId,
      ...(scope === 'matter' && { matterId: existing.matterId }),
      patternKind,
      patternValue,
      action: 'digest',
      note,
    });

    const expectedVersion = input.expectedVersion ?? existing.version;
    const archived = await this.store.updateInboxState(
      existing.id,
      existing.captainId,
      expectedVersion,
      { state: 'archived' },
    );
    if (!archived) {
      throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);
    }

    const digestSummary = sanitizeProjectionText(
      stripPoliteClosingQuestions(existing.question ?? existing.summary),
      280,
      `${existing.matterTitle} 已归入今日航志。`,
    );
    await this.store.createDigestEntry({
      id: randomUUID(),
      captainId: existing.captainId,
      ownerId,
      matterId: existing.matterId,
      matterTitle: existing.matterTitle,
      sessionId: existing.sessionId,
      sourceTurnId: existing.sourceTurnId,
      title: sanitizeProjectionText(existing.matterTitle, 80, '事项进展'),
      summary: digestSummary,
      kind: 'filtered',
      needsLook: false,
    });

    await this.events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: archived.id,
      sessionId: existing.sessionId,
      payload: {
        captainId: archived.captainId,
        itemId: archived.id,
        matterId: archived.matterId,
        state: archived.state,
        policyId: policy.id,
      },
    });

    return { ok: true, policy };
  }

  async listTriagePolicies(req: unknown, captainId?: string): Promise<CaptainTriagePolicy[]> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    if (captainId) {
      const captain = await this.store.getCaptain(workspaceId, ownerId, captainId);
      if (!captain) {
        throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
      }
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
    const deleted = await this.store.deleteTriagePolicy(ownerId, policyId);
    if (!deleted) {
      throw new PierError('policy_not_found', '未找到指定的分诊策略。', 404);
    }
    return true;
  }

  async snoozeItem(
    req: unknown,
    itemId: string,
    input: { until?: string; durationMinutes?: number; expectedVersion: number },
  ): Promise<CaptainInboxItem> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getInboxItem(itemId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const captain = await this.store.getCaptain(workspaceId, ownerId, existing.captainId);
    const acl = await loadRequestAclContext(this.host, req);
    if (
      !(await isInboxItemAuthorized({ acl, captain, item: existing, checkMutedForOpen: false }))
    ) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const snoozeUntil =
      input.until ?? new Date(Date.now() + (input.durationMinutes ?? 60) * 60_000).toISOString();
    const updated = await this.store.updateInboxState(
      existing.id,
      existing.captainId,
      input.expectedVersion,
      {
        state: 'snoozed',
        snoozeUntil,
      },
    );
    if (!updated) {
      throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);
    }
    await this.events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: updated.id,
      payload: {
        captainId: updated.captainId,
        itemId: updated.id,
        matterId: updated.matterId,
        state: updated.state,
      },
    });
    return updated;
  }

  async dismissItem(
    req: unknown,
    itemId: string,
    expectedVersion: number,
  ): Promise<CaptainInboxItem> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getInboxItem(itemId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const captain = await this.store.getCaptain(workspaceId, ownerId, existing.captainId);
    const acl = await loadRequestAclContext(this.host, req);
    if (
      !(await isInboxItemAuthorized({ acl, captain, item: existing, checkMutedForOpen: false }))
    ) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const updated = await this.store.updateInboxState(
      existing.id,
      existing.captainId,
      expectedVersion,
      {
        state: 'dismissed',
      },
    );
    if (!updated) {
      throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);
    }
    await this.events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: updated.id,
      payload: {
        captainId: updated.captainId,
        itemId: updated.id,
        matterId: updated.matterId,
        state: updated.state,
      },
    });
    return updated;
  }
}
