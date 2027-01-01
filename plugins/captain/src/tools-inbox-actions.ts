import { randomUUID } from 'node:crypto';
import { peerSessionIdPattern, PierError, type Receipt } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import { toMcpInboxItemView, type CaptainMcpInboxItemView } from './delegate-prompt.ts';
import {
  inspectDeliveryOperation,
  isDefinitiveClientRejection,
} from './inbox-delivery-reconcile.ts';
import {
  assertItemReadableByCaptain,
  buildCaptainHandoffBody,
  createSubjectInboxAcl,
  findLeadSessionInTopology,
  loadFullCaptainInboxItemDetail,
  resolveMatterTopologyLineage,
  type SubjectInboxAcl,
} from './inbox-detail-loader.ts';
import type { CaptainInboxItem, CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import {
  assertMutableInboxItem,
  CAPTAIN_INBOX_BATCH_MAX_ITEMS,
  DEFAULT_INBOX_LIST_STATES,
  RESOLVABLE_INBOX_STATES,
  type CaptainInboxBatchFailedEntry,
  type CaptainInboxBatchMcpInput,
  type CaptainInboxBatchProcessedEntry,
  type CaptainInboxBatchResult,
  type CaptainInboxBatchSkippedEntry,
  type CaptainInboxHandoffHttpBody,
  type CaptainInboxHandoffResult,
} from './schemas-inbox-governance.ts';
import type { CaptainService } from './service.ts';

interface ResolvedHandoffTarget {
  matterId: string;
  matterTitle: string;
  sessionId: string;
}

type CoordinatorLookup =
  | { status: 'ok'; target: ResolvedHandoffTarget }
  | { status: 'forbidden' | 'ambiguous' | 'unavailable' | 'same_session' };

const ACL_DENY_CODES = new Set(['matter_isolated', 'forbidden', 'session_access_denied']);

function batchFail(
  itemId: string,
  code: string,
  message: string,
  matterId?: string,
): CaptainInboxBatchFailedEntry {
  return { itemId, ...(matterId && { matterId }), code, message };
}

async function checkBatchItemAccess(
  acl: SubjectInboxAcl,
  item: CaptainInboxItem,
): Promise<CaptainInboxBatchFailedEntry | undefined> {
  const access = await acl.checkMatterAccess(item.matterId, { checkMuted: false });
  if (access === 'isolated') {
    return batchFail(
      item.id,
      'matter_isolated',
      '该事项已被隔离或超出当前船长作用域。',
      item.matterId,
    );
  }
  if (access !== 'ok') {
    return batchFail(item.id, 'forbidden', '无权访问该原事项。', item.matterId);
  }
  if (!(await acl.canReadSession(item.sessionId))) {
    return batchFail(item.id, 'session_access_denied', '无权访问该事项原会话。', item.matterId);
  }
  return undefined;
}

async function settleBatchItem(params: {
  service: CaptainService;
  item: CaptainInboxItem;
  captain: CaptainInstance;
  input: CaptainInboxBatchMcpInput;
  resolvedBy: 'captain_mcp' | 'user_http';
  learnedPolicyKeys: Set<string>;
  processed: CaptainInboxBatchProcessedEntry[];
  skipped: CaptainInboxBatchSkippedEntry[];
  failed: CaptainInboxBatchFailedEntry[];
}): Promise<void> {
  const {
    service,
    item,
    captain,
    input,
    resolvedBy,
    learnedPolicyKeys,
    processed,
    skipped,
    failed,
  } = params;
  if (!RESOLVABLE_INBOX_STATES.has(item.state)) {
    skipped.push({
      itemId: item.id,
      matterId: item.matterId,
      state: item.state,
      reason: 'invalid_inbox_state',
    });
    return;
  }
  if (item.replyRequestId) {
    skipped.push({
      itemId: item.id,
      matterId: item.matterId,
      state: item.state,
      reason: 'reply_in_progress',
    });
    return;
  }

  const prefix = resolvedBy === 'captain_mcp' ? 'captain' : 'user';
  if (input.action === 'dismiss') {
    const closeReason = input.reason
      ? `${prefix}_dismiss:${sanitizeProjectionText(input.reason, 200, 'dismissed')}`
      : `${prefix}_dismiss:batch_dismiss`;
    const updated = await service.store.updateInboxState(item.id, captain.id, item.version, {
      state: 'dismissed',
      replyRequestId: null,
      closeReason,
    });
    if (!updated) {
      failed.push(batchFail(item.id, 'version_conflict', '该收件箱条目版本冲突。', item.matterId));
      return;
    }
    await service.inbox.emitInboxUpdated(captain.ownerId, updated, {
      extra: { resolvedBy, batch: true },
    });
    processed.push({
      itemId: updated.id,
      matterId: updated.matterId,
      version: updated.version,
      state: updated.state,
      ...(updated.closeReason && { closeReason: updated.closeReason }),
    });
    return;
  }

  const closeReason = input.reason
    ? `${prefix}_archive:${sanitizeProjectionText(input.reason, 200, 'archived')}`
    : `${prefix}_archive:batch_progress`;
  const learnKey =
    input.learnScope === 'none'
      ? ''
      : `${captain.id}:${input.learnScope}:${input.learnScope === 'matter' ? item.matterId : 'category'}`;
  try {
    const { item: archived, policy } = await service.inbox.archiveItemToDigest({
      ownerId: captain.ownerId,
      item,
      expectedVersion: item.version,
      learnScope: learnKey && !learnedPolicyKeys.has(learnKey) ? input.learnScope : 'none',
      closeReason,
      note: input.note,
      extraEvent: { resolvedBy, batch: true },
    });
    if (learnKey && policy) learnedPolicyKeys.add(learnKey);
    processed.push({
      itemId: archived.id,
      matterId: archived.matterId,
      version: archived.version,
      state: archived.state,
      ...(archived.closeReason && { closeReason: archived.closeReason }),
      ...(policy && { policyId: policy.id }),
    });
  } catch (error) {
    if (error instanceof PierError) {
      failed.push(batchFail(item.id, error.code, error.message, item.matterId));
      return;
    }
    console.warn(
      '[pier.captain] Batch archive item failed unexpectedly:',
      error instanceof Error ? error.message : String(error),
    );
    failed.push(
      batchFail(
        item.id,
        'batch_item_failed',
        error instanceof Error ? error.message : '批量归档条目失败。',
        item.matterId,
      ),
    );
  }
}

export async function executeCaptainInboxBatch(params: {
  service: CaptainService;
  ownerId: string;
  subject: PluginSubject;
  captains: readonly CaptainInstance[];
  restrictedCaptainId?: string;
  input: CaptainInboxBatchMcpInput;
  resolvedBy: 'captain_mcp' | 'user_http';
  request?: unknown;
}): Promise<CaptainInboxBatchResult> {
  const { service, ownerId, subject, captains, restrictedCaptainId, input, resolvedBy, request } =
    params;
  const captainById = new Map(captains.map((c) => [c.id, c]));
  const aclCache = new Map<string, Promise<SubjectInboxAcl>>();
  const getAcl = (captain: CaptainInstance): Promise<SubjectInboxAcl> => {
    let pending = aclCache.get(captain.id);
    if (!pending) {
      pending = createSubjectInboxAcl({
        host: service.host,
        matters: service.matters,
        captain,
        subject,
        request,
      });
      aclCache.set(captain.id, pending);
    }
    return pending;
  };

  const processed: CaptainInboxBatchProcessedEntry[] = [];
  const skipped: CaptainInboxBatchSkippedEntry[] = [];
  const failed: CaptainInboxBatchFailedEntry[] = [];
  const candidates: Array<{ item: CaptainInboxItem; captain: CaptainInstance }> = [];

  if (input.itemIds?.length) {
    for (const itemId of [...new Set(input.itemIds)].slice(0, CAPTAIN_INBOX_BATCH_MAX_ITEMS)) {
      const item = await service.store.getInboxItem(itemId);
      if (
        !item ||
        item.ownerId !== ownerId ||
        (restrictedCaptainId && item.captainId !== restrictedCaptainId)
      ) {
        failed.push(batchFail(itemId, 'inbox_item_not_found', '未找到属于当前主体的收件箱条目。'));
        continue;
      }
      const captain = captainById.get(item.captainId);
      if (!captain) {
        failed.push(batchFail(itemId, 'forbidden', '无权操作该收件箱条目。', item.matterId));
        continue;
      }
      if (input.matterId && item.matterId !== input.matterId) {
        skipped.push({
          itemId: item.id,
          matterId: item.matterId,
          state: item.state,
          reason: 'matter_mismatch',
        });
        continue;
      }
      const denied = await checkBatchItemAccess(await getAcl(captain), item);
      if (denied) failed.push(denied);
      else candidates.push({ item, captain });
    }
  } else if (input.matterId) {
    const scopeCaptains = restrictedCaptainId
      ? captains.filter((c) => c.id === restrictedCaptainId)
      : [...captains];
    let anyOk = false;
    let sawIsolated = false;
    for (const cap of scopeCaptains) {
      const access = await (
        await getAcl(cap)
      ).checkMatterAccess(input.matterId, {
        checkMuted: false,
      });
      if (access === 'ok') anyOk = true;
      else if (access === 'isolated') sawIsolated = true;
    }
    if (!anyOk) {
      throw new PierError(
        sawIsolated ? 'matter_isolated' : 'forbidden',
        sawIsolated ? '该事项已被隔离或超出当前船长作用域。' : '无权访问该事项。',
        403,
      );
    }

    const rawItems = await service.store.listInboxItems({
      ownerId,
      ...(restrictedCaptainId && { captainId: restrictedCaptainId }),
      states: input.states ?? DEFAULT_INBOX_LIST_STATES,
      limit: 200,
    });
    const matched = rawItems
      .filter((row) => row.matterId === input.matterId)
      .slice(0, CAPTAIN_INBOX_BATCH_MAX_ITEMS);
    for (const item of matched) {
      const captain = captainById.get(item.captainId);
      if (!captain) continue;
      const denied = await checkBatchItemAccess(await getAcl(captain), item);
      if (denied) failed.push(denied);
      else candidates.push({ item, captain });
    }
    if (
      candidates.length === 0 &&
      failed.length > 0 &&
      failed.length === matched.length &&
      failed.every((entry) => ACL_DENY_CODES.has(entry.code))
    ) {
      throw new PierError(failed[0]!.code, failed[0]!.message, 403);
    }
  }

  const learnedPolicyKeys = new Set<string>();
  for (const { item, captain } of candidates) {
    await settleBatchItem({
      service,
      item,
      captain,
      input,
      resolvedBy,
      learnedPolicyKeys,
      processed,
      skipped,
      failed,
    });
  }
  return { ok: failed.length === 0, action: input.action, processed, skipped, failed };
}

async function lookupMatterCoordinator(
  acl: SubjectInboxAcl,
  matterId: string,
  excludeSessionId: string,
): Promise<CoordinatorLookup> {
  if (acl.mattersEnabled) {
    const candidate = await acl.loadMatterCandidate(matterId);
    if (!candidate) return { status: 'forbidden' };
    if (candidate.status === 'ambiguous') return { status: 'ambiguous' };
    if (candidate.status === 'unavailable' || !candidate.activeCoordinatorSessionId) {
      return { status: 'unavailable' };
    }
    if (candidate.activeCoordinatorSessionId === excludeSessionId) {
      return { status: 'same_session' };
    }
    return {
      status: 'ok',
      target: {
        matterId,
        matterTitle: candidate.title || matterId,
        sessionId: candidate.activeCoordinatorSessionId,
      },
    };
  }
  const lead = findLeadSessionInTopology(acl.topology, matterId, excludeSessionId);
  return lead
    ? { status: 'ok', target: { matterId, matterTitle: lead.title, sessionId: lead.sessionId } }
    : { status: 'unavailable' };
}

async function resolveHandoffTarget(
  acl: SubjectInboxAcl,
  item: CaptainInboxItem,
  input: CaptainInboxHandoffHttpBody,
): Promise<ResolvedHandoffTarget> {
  if (input.target === 'matter') {
    const targetMatterId = input.targetMatterId!.trim();
    if (targetMatterId === item.matterId) {
      throw new PierError('invalid_handoff_target', '不能将条目转交回原事项本身。', 400);
    }
    const access = await acl.checkMatterAccess(targetMatterId, { checkMuted: false });
    if (access === 'isolated') {
      throw new PierError('matter_isolated', '目标事项已被隔离或超出当前船长作用域。', 403);
    }
    if (access !== 'ok') throw new PierError('forbidden', '无权向目标事项转交条目。', 403);
    const looked = await lookupMatterCoordinator(acl, targetMatterId, item.sessionId);
    if (looked.status === 'ok') return looked.target;
    if (looked.status === 'forbidden') throw new PierError('forbidden', '无权访问目标事项。', 403);
    if (looked.status === 'ambiguous') {
      throw new PierError(
        'target_matter_ambiguous',
        '目标事项存在多个活跃主控，无法确定目标。',
        409,
      );
    }
    if (looked.status === 'same_session') {
      throw new PierError(
        'invalid_handoff_target',
        '目标主控与原会话相同，禁止转交回原主控。',
        409,
      );
    }
    throw new PierError(
      'target_matter_unavailable',
      '目标事项当前没有活跃主控会话，无法转交。',
      409,
    );
  }

  const lineage = resolveMatterTopologyLineage({
    topology: acl.topology,
    matterId: item.matterId,
    sessionId: item.sessionId,
  });
  if (!lineage.ancestorMatterIds.length) {
    throw new PierError('no_parent_matter', '当前事项为顶层事项，不存在可转交的父事项。', 409);
  }

  let sawIsolated = false;
  let sawForbidden = false;
  let sawAmbiguous = false;
  for (const ancestorId of lineage.ancestorMatterIds) {
    const access = await acl.checkMatterAccess(ancestorId, { checkMuted: false });
    if (access === 'isolated') {
      sawIsolated = true;
      break;
    }
    if (access !== 'ok') {
      sawForbidden = true;
      continue;
    }
    const looked = await lookupMatterCoordinator(acl, ancestorId, item.sessionId);
    if (looked.status === 'ok') return looked.target;
    if (looked.status === 'forbidden') sawForbidden = true;
    else if (looked.status === 'ambiguous') sawAmbiguous = true;
  }

  if (sawIsolated) throw new PierError('matter_isolated', '父事项已被隔离或超出作用域。', 403);
  if (sawForbidden) throw new PierError('forbidden', '无权访问可转交的父事项。', 403);
  if (sawAmbiguous) {
    throw new PierError('target_matter_ambiguous', '父事项存在多个活跃主控，无法确定目标。', 409);
  }
  throw new PierError('no_active_parent_lead', '未找到活跃且可访问的父事项主控。', 409);
}

export async function handoffInboxItemForActor(params: {
  service: CaptainService;
  captain: CaptainInstance;
  subject: PluginSubject;
  item: CaptainInboxItem;
  input: CaptainInboxHandoffHttpBody;
  origin: 'automation' | 'human';
  resolvedBy: 'captain_mcp' | 'user_http';
  request?: unknown;
}): Promise<CaptainInboxHandoffResult> {
  const { service, captain, subject, item, input, origin, resolvedBy, request } = params;
  const acl = await createSubjectInboxAcl({
    host: service.host,
    matters: service.matters,
    captain,
    subject,
    request,
  });
  await assertItemReadableByCaptain(acl, item);
  const expectedVersion = assertMutableInboxItem(
    item,
    input.expectedVersion,
    RESOLVABLE_INBOX_STATES,
    '转交',
  );

  const target = await resolveHandoffTarget(acl, item, input);
  if (request !== undefined) {
    if (!(await service.host.authorizeSession(request, 'reply', target.sessionId))) {
      throw new PierError('session_access_denied', '无权向目标主控会话发送转交消息。', 403);
    }
  } else if (!(await acl.canReadSession(target.sessionId))) {
    throw new PierError('session_access_denied', '无权访问目标主控会话。', 403);
  }

  const detail = await loadFullCaptainInboxItemDetail({
    host: service.host,
    subject,
    item,
    topology: acl.topology,
  });
  const outboundText = buildCaptainHandoffBody({
    detail,
    targetMatterId: target.matterId,
    targetMatterTitle: target.matterTitle,
    note: input.note,
  });
  const fromSessionId =
    captain.sessionId &&
    captain.sessionId !== target.sessionId &&
    peerSessionIdPattern.test(captain.sessionId)
      ? captain.sessionId
      : item.sessionId !== target.sessionId && peerSessionIdPattern.test(item.sessionId)
        ? item.sessionId
        : undefined;
  const requestId = input.requestId ?? randomUUID();

  let receipt: Receipt;
  try {
    receipt = await service.host.requestAs<Receipt>(subject, {
      origin,
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(target.sessionId)}/messages`,
      payload: {
        text: outboundText,
        requestId,
        replyMode: 'none',
        ...(fromSessionId && { fromSessionId }),
      },
    });
  } catch (error) {
    if (isDefinitiveClientRejection(error)) throw error;
    const outcome = await inspectDeliveryOperation(service.host, requestId, target.sessionId);
    if (outcome.kind === 'completed') {
      receipt = outcome.receipt ?? { nativeId: target.sessionId, sessionId: target.sessionId };
    } else if (outcome.kind === 'mismatch') {
      throw new PierError(
        'request_conflict',
        '转交操作回执与目标主控不匹配，已拒绝关闭卡片。',
        409,
      );
    } else {
      throw error;
    }
  }

  const closeReason = `captain_handoff:${target.matterId}`;
  const updated = await service.store.updateInboxState(item.id, captain.id, expectedVersion, {
    state: 'dismissed',
    replyRequestId: null,
    closeReason,
  });
  if (!updated) {
    const latest = await service.store.getInboxItem(item.id);
    if (latest?.state === 'dismissed' && latest.closeReason === closeReason) {
      return {
        ok: true,
        action: 'handoff',
        item: latest,
        targetMatterId: target.matterId,
        targetMatterTitle: target.matterTitle,
        targetSessionId: target.sessionId,
        receipt,
        requestId,
      };
    }
    throw new PierError('version_conflict', '转交已送达，但当前卡片版本已变更。', 409);
  }

  await service.inbox.emitInboxUpdated(captain.ownerId, updated, {
    sessionId: target.sessionId,
    extra: {
      resolvedBy,
      handoff: true,
      targetMatterId: target.matterId,
      targetSessionId: target.sessionId,
      requestId,
    },
  });

  return {
    ok: true,
    action: 'handoff',
    item: updated,
    targetMatterId: target.matterId,
    targetMatterTitle: target.matterTitle,
    targetSessionId: target.sessionId,
    receipt,
    requestId,
  };
}

export function formatMcpHandoffResult(
  result: CaptainInboxHandoffResult,
): Omit<CaptainInboxHandoffResult, 'item'> & { item: CaptainMcpInboxItemView } {
  return { ...result, item: toMcpInboxItemView(result.item) };
}
