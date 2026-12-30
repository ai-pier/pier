import { createHash, randomUUID } from 'node:crypto';
import { PierError, type AttentionItem, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  briefingMemoryKeyPattern,
  bucketToPriority,
  GLOBAL_COORDINATOR_ID,
  parseDirectTargetSessionId,
  priorityToBucket,
  type BriefingAuditRecord,
  type BriefingBucket,
  type BriefingCoordinator,
  type BriefingItem,
  type BriefingMemoryEntry,
  type BriefingPriority,
} from './model.ts';
import { resolveCoordinatorForRequest } from './service-coordinators.ts';
import { markSessionsReadIfNoPendingItems, resolveReopenActiveSinceIso } from './state-sync.ts';
import type { BriefingStoreLike, ListBriefingItemsQuery } from './store-schema.ts';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function normalizeUuidRequestId(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return randomUUID();
  if (UUID_PATTERN.test(trimmed)) return trimmed.toLowerCase();
  const hash = createHash('sha256').update(`pier:briefing:req:${trimmed}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface ItemServiceDeps {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  readTopologySafe: () => Promise<ReadonlyMap<string, SessionTopologyInfo>>;
  assertSessionAccess: (
    request: unknown,
    action: 'read' | 'reply',
    sessionId: string,
  ) => Promise<void>;
}

function resolveTrustedAgentCallerSessionId(
  host: PierPluginServerHost,
  request: unknown,
): { isAgentRequest: boolean; callerSessionId?: string } {
  const trusted = host.getTrustedCallerSession?.(request);
  const mcpCaller = host.getMcpCaller?.(request);
  const isAgentRequest = Boolean(trusted || mcpCaller);
  const callerSessionId = trusted?.sessionId ?? mcpCaller?.sessionId;
  return { isAgentRequest, callerSessionId };
}

async function assertAgentAutoReplyAuthorized(
  deps: ItemServiceDeps,
  request: unknown,
  ownerId: string,
  item: BriefingItem,
  forceAgentAuth: boolean,
): Promise<boolean> {
  const { isAgentRequest, callerSessionId } = resolveTrustedAgentCallerSessionId(
    deps.host,
    request,
  );
  if (!forceAgentAuth && !isAgentRequest) return false;

  if (!callerSessionId) {
    throw new PierError(
      'auto_reply_forbidden',
      '缺少可信的 Agent 会话身份，禁止执行自动代回。',
      403,
    );
  }

  let effectiveCoord: BriefingCoordinator | undefined;
  const directTarget = item.coordinatorId
    ? parseDirectTargetSessionId(item.coordinatorId)
    : undefined;

  if (directTarget) {
    if (directTarget !== callerSessionId) {
      throw new PierError('auto_reply_forbidden', '调用者会话与消息定向路由目标不匹配。', 403);
    }
    const prefs = await deps.store.getOwnerPrefs(ownerId);
    effectiveCoord =
      (prefs.defaultCoordinatorId
        ? await deps.store.getCoordinator(ownerId, prefs.defaultCoordinatorId)
        : undefined) ?? (await deps.store.listCoordinators(ownerId))[0];
  } else if (item.coordinatorId) {
    effectiveCoord = await deps.store.getCoordinator(ownerId, item.coordinatorId);
    if (!effectiveCoord || effectiveCoord.coordinatorSessionId !== callerSessionId) {
      throw new PierError('auto_reply_forbidden', '调用者会话与消息所属总控不匹配。', 403);
    }
  } else {
    const bound = await deps.store.findCoordinatorsBySessionId(callerSessionId);
    effectiveCoord = bound.find((c) => c.ownerId === ownerId);
    if (!effectiveCoord) {
      throw new PierError('auto_reply_forbidden', '当前会话未绑定为该收件箱总控。', 403);
    }
  }

  if (!effectiveCoord?.allowAutoReply) {
    throw new PierError(
      'auto_reply_disabled',
      '当前总控未开启自动代回（allowAutoReply=false），禁止通过 Agent 工具代回原会话。',
      403,
    );
  }

  if (item.matchedRuleId) {
    const rule = await deps.store.getInboxRule(ownerId, item.matchedRuleId);
    if (rule && (!rule.enabled || rule.corrupted)) {
      throw new PierError(
        'auto_reply_forbidden',
        '该消息命中的过滤规则已停用或损坏，拒绝自动代回。',
        403,
      );
    }
  }

  return true;
}

export async function listScopedBriefingItems(
  deps: ItemServiceDeps,
  request: unknown,
  ownerId: string,
  query: Omit<ListBriefingItemsQuery, 'ownerId' | 'coordinatorIds' | 'visibleSessionIds'>,
): Promise<BriefingItem[]> {
  await deps.store.wakeSnoozedItems(ownerId, new Date().toISOString());

  const visible = await deps.host.listSessionsForRequest(request);
  const principal = deps.host.getRequestPrincipal(request);
  const visibleSessionIds =
    principal?.role === 'user' ? visible.sessions.map((s) => s.id) : undefined;

  let coordinatorIds: string[] | undefined;
  if (query.coordinatorId) {
    if (parseDirectTargetSessionId(query.coordinatorId)) {
      coordinatorIds = [query.coordinatorId];
    } else {
      const scopedCoord = await deps.store.getCoordinator(ownerId, query.coordinatorId);
      if (!scopedCoord) {
        throw new PierError('not_found', `总控实例不存在（${query.coordinatorId}）。`, 404);
      }
      coordinatorIds = [GLOBAL_COORDINATOR_ID, scopedCoord.id];
    }
  } else if (!query.source) {
    const { callerSessionId } = resolveTrustedAgentCallerSessionId(deps.host, request);
    if (callerSessionId) {
      const bound = await deps.store.findCoordinatorsBySessionId(callerSessionId);
      const owned = bound.find((c) => c.ownerId === ownerId);
      if (owned) coordinatorIds = [GLOBAL_COORDINATOR_ID, owned.id];
    }
  }

  return deps.store.listItems({
    ownerId,
    ...(coordinatorIds && { coordinatorIds }),
    ...(visibleSessionIds && { visibleSessionIds }),
    statuses: query.statuses,
    ...(query.activeOnly && { activeOnly: true }),
    bucket: query.bucket,
    buckets: query.buckets,
    priority: query.priority,
    source: query.source,
    groupId: query.groupId,
    sessionId: query.sessionId,
    limit: query.limit,
    offset: query.offset,
  });
}

export async function replyToBriefingItem(
  deps: ItemServiceDeps,
  request: unknown,
  ownerId: string,
  id: string,
  text: string,
  requestId?: string,
  options?: { forceAgentAuth?: boolean },
): Promise<{ item: BriefingItem; receipt: Receipt; requestId: string }> {
  const item = await deps.store.getItem(ownerId, id);
  if (!item) throw new PierError('not_found', '收件箱消息不存在。', 404);

  const isAgentAutoReply = await assertAgentAutoReplyAuthorized(
    deps,
    request,
    ownerId,
    item,
    Boolean(options?.forceAgentAuth),
  );
  await deps.assertSessionAccess(request, 'reply', item.sessionId);

  const stableRequestId = normalizeUuidRequestId(requestId);
  const subject = deps.host.captureSubject(request);
  const receipt = subject
    ? await deps.host.requestAs<Receipt>(subject, {
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(item.sessionId)}/messages`,
        origin: isAgentAutoReply ? 'automation' : 'human',
        payload: { text, requestId: stableRequestId },
      })
    : await deps.host.sendSystemMessage(item.sessionId, text, stableRequestId);

  const nowIso = new Date().toISOString();
  let updated: BriefingItem | undefined;
  if (isAgentAutoReply) {
    updated = await deps.store.updateItemTriage(ownerId, item.id, {
      bucket: 'auto_handled',
      priority: bucketToPriority('auto_handled', false),
      triageStatus: 'triaged',
      status: 'resolved',
      resolvedAt: nowIso,
      resolvedBy: 'coordinator_auto_reply',
    });
    await deps.store.recordAudit({
      ownerId,
      coordinatorId: item.coordinatorId || GLOBAL_COORDINATOR_ID,
      sessionId: item.sessionId,
      sessionTitle: item.sessionTitle,
      action: 'auto_reply_dispatched',
      summary: text.slice(0, 240),
      requestId: stableRequestId,
    });
  } else {
    updated = await deps.store.updateItemStatus(ownerId, item.id, {
      status: 'resolved',
      snoozedUntil: null,
      resolvedAt: nowIso,
      resolvedBy: 'inline_reply',
      lastRequestId: stableRequestId,
    });
  }
  await deps.store.skipQueuedTriageByItem(ownerId, item.id, nowIso);
  if (!isAgentAutoReply) {
    await markSessionsReadIfNoPendingItems(deps.host, deps.store, ownerId, [item.sessionId]);
  }

  deps.host.notifyWorkspaceChange();
  return { item: updated ?? item, receipt, requestId: stableRequestId };
}

export async function updateScopedItemBucket(
  deps: ItemServiceDeps,
  ownerId: string,
  id: string,
  bucket: BriefingBucket,
  reason?: string,
): Promise<BriefingItem> {
  const existing = await deps.store.getItem(ownerId, id);
  if (!existing) throw new PierError('not_found', '收件箱消息不存在。', 404);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const isReopening = bucket === 'action_needed' && existing.status !== 'open';
  const activeSinceIso = isReopening
    ? await resolveReopenActiveSinceIso(deps.host, ownerId, existing.sessionId, nowMs)
    : undefined;
  const updated = await deps.store.updateItemTriage(ownerId, id, {
    bucket,
    priority: bucketToPriority(bucket, existing.reason === 'turn.failed'),
    triageStatus: 'triaged',
    ...(reason !== undefined && { triageReason: reason || null }),
    triageError: null,
    ...(isReopening
      ? { status: 'open', resolvedAt: null, resolvedBy: null, activeSince: activeSinceIso }
      : {}),
  });
  await deps.store.skipQueuedTriageByItem(ownerId, id, nowIso);
  deps.host.notifyWorkspaceChange();
  return updated ?? existing;
}

export async function markScopedReviewDone(
  deps: ItemServiceDeps,
  ownerId: string,
  coordinatorId?: string,
): Promise<{ updated: number }> {
  const res = await deps.store.markReviewItemsDone(
    ownerId,
    coordinatorId ? [GLOBAL_COORDINATOR_ID, coordinatorId] : undefined,
  );
  if (res.sessionIds.length > 0) {
    await markSessionsReadIfNoPendingItems(deps.host, deps.store, ownerId, res.sessionIds);
  }
  if (res.updated > 0) deps.host.notifyWorkspaceChange();
  return { updated: res.updated };
}

export async function upsertScopedCoordinatorItem(
  deps: ItemServiceDeps,
  request: unknown,
  ownerId: string,
  input: {
    coordinatorId?: string;
    dedupeKey: string;
    sessionId: string;
    sessionTitle?: string;
    groupId?: string;
    groupTitle?: string;
    bucket?: BriefingBucket;
    priority: BriefingPriority;
    reason: string;
    title: string;
    summary: string;
    suggestedOptions?: string[];
    recommendedAction?: string;
  },
): Promise<BriefingItem> {
  await deps.assertSessionAccess(request, 'read', input.sessionId);
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: input.coordinatorId,
  });
  const visible = await deps.host.listSessionsForRequest(request);
  const session = visible.sessions.find((s) => s.id === input.sessionId);
  const topo = (await deps.readTopologySafe()).get(input.sessionId);
  const bucket = input.bucket ?? priorityToBucket(input.priority);
  const item = await deps.store.upsertItem({
    ownerId,
    coordinatorId: coord?.id ?? GLOBAL_COORDINATOR_ID,
    dedupeKey: input.dedupeKey,
    sessionId: input.sessionId,
    sessionTitle: input.sessionTitle || session?.title || input.sessionId,
    groupId: input.groupId ?? topo?.groupId,
    groupTitle: input.groupTitle ?? topo?.groupTitle,
    source: 'coordinator',
    bucket,
    priority: input.priority,
    reason: input.reason,
    title: input.title.slice(0, briefingLimits.titleMaxChars),
    summary: input.summary.slice(0, briefingLimits.summaryMaxChars),
    triageStatus: 'triaged',
    suggestedOptions: input.suggestedOptions ?? [],
    ...(input.recommendedAction && { recommendedAction: input.recommendedAction }),
    ...(topo?.ancestorGroupIds?.length && {
      metadata: { ancestorGroupIds: [...topo.ancestorGroupIds] },
    }),
    reopenIfClosed: true,
  });
  deps.host.notifyWorkspaceChange();
  return item;
}

export async function listScopedMemories(
  deps: ItemServiceDeps,
  request: unknown,
  ownerId: string,
  coordinatorId?: string,
): Promise<BriefingMemoryEntry[]> {
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: coordinatorId,
  });
  return deps.store.listMemories(ownerId, coord?.id ?? GLOBAL_COORDINATOR_ID);
}

export async function upsertScopedMemory(
  deps: ItemServiceDeps,
  request: unknown,
  ownerId: string,
  key: string,
  input: {
    coordinatorId?: string;
    title: string;
    content: string;
    updatedBy?: string;
    createOnly?: boolean;
  },
): Promise<BriefingMemoryEntry> {
  if (!briefingMemoryKeyPattern.test(key)) {
    throw new PierError(
      'invalid_request',
      '策略记忆 key 仅允许小写字母、数字及 ._-，长度 1-64。',
      400,
    );
  }
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: input.coordinatorId,
  });
  return deps.store.upsertMemory({
    ownerId,
    coordinatorId: coord?.id ?? GLOBAL_COORDINATOR_ID,
    key,
    title: input.title,
    content: input.content,
    updatedBy: input.updatedBy || ownerId,
    ...(input.createOnly && { createOnly: true }),
  });
}

export async function deleteScopedMemory(
  deps: ItemServiceDeps,
  request: unknown,
  ownerId: string,
  key: string,
  coordinatorId?: string,
): Promise<{ deleted: boolean }> {
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: coordinatorId,
  });
  return {
    deleted: await deps.store.deleteMemory(ownerId, coord?.id ?? GLOBAL_COORDINATOR_ID, key),
  };
}

export async function listScopedAudits(
  deps: ItemServiceDeps,
  request: unknown,
  ownerId: string,
  limit = 50,
  coordinatorId?: string,
): Promise<BriefingAuditRecord[]> {
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: coordinatorId,
  });
  return deps.store.listAudits(ownerId, coord?.id ?? GLOBAL_COORDINATOR_ID, limit);
}

export async function recordScopedAudit(
  deps: ItemServiceDeps,
  request: unknown,
  ownerId: string,
  input: {
    coordinatorId?: string;
    sessionId?: string;
    sessionTitle?: string;
    action: string;
    summary: string;
    requestId?: string;
  },
  options?: { forceAgentAuth?: boolean },
): Promise<BriefingAuditRecord> {
  if (input.sessionId) await deps.assertSessionAccess(request, 'read', input.sessionId);
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: input.coordinatorId,
  });
  const { isAgentRequest, callerSessionId } = resolveTrustedAgentCallerSessionId(
    deps.host,
    request,
  );
  if (options?.forceAgentAuth || isAgentRequest) {
    if (!callerSessionId) {
      throw new PierError(
        'auto_reply_forbidden',
        '缺少可信调用者会话身份，拒绝写入代办审计。',
        403,
      );
    }
    if (!coord?.allowAutoReply) {
      throw new PierError(
        'auto_reply_disabled',
        '当前总控未开启自动代回（allowAutoReply=false），禁止写入自动代办审计。',
        403,
      );
    }
    if (coord.coordinatorSessionId && coord.coordinatorSessionId !== callerSessionId) {
      throw new PierError('auto_reply_forbidden', '调用者会话与目标总控不匹配。', 403);
    }
  }
  return deps.store.recordAudit({
    ownerId,
    coordinatorId: coord?.id ?? GLOBAL_COORDINATOR_ID,
    sessionId: input.sessionId,
    sessionTitle: input.sessionTitle,
    action: input.action,
    summary: input.summary,
    requestId: input.requestId,
  });
}

export async function buildActionNeededAttentionItems(
  store: BriefingStoreLike,
  ownerId: string,
  nowIso: string,
  sessionIds?: readonly string[],
): Promise<AttentionItem[]> {
  await store.wakeSnoozedItems(ownerId, nowIso);
  const items = await store.listItems({
    ownerId,
    statuses: ['open'],
    bucket: 'action_needed',
    limit: 100,
  });
  const filterSet = sessionIds ? new Set(sessionIds) : undefined;
  const out: AttentionItem[] = [];
  for (const item of items) {
    if (filterSet && !filterSet.has(item.sessionId)) continue;
    out.push({
      id: `plugin:briefing:${item.id}`,
      source: 'briefing',
      sessionId: item.sessionId,
      reason: item.priority === 'failed' ? 'failed' : 'waiting-input',
      severity: item.priority === 'failed' ? 'warning' : 'urgent',
      title: item.title,
      summary: item.summary,
      at: item.updatedAt,
      resourceId: item.id,
    });
  }
  return out;
}

export async function updateScopedItemStatus(
  deps: ItemServiceDeps,
  ownerId: string,
  id: string,
  nowIso: string,
  patch: Parameters<BriefingStoreLike['updateItemStatus']>[2],
): Promise<BriefingItem> {
  const updated = await deps.store.updateItemStatus(ownerId, id, patch);
  if (!updated) throw new PierError('not_found', '收件箱消息不存在。', 404);
  if (patch.status === 'resolved' || patch.status === 'dismissed') {
    await deps.store.skipQueuedTriageByItem(ownerId, id, nowIso);
    await markSessionsReadIfNoPendingItems(deps.host, deps.store, ownerId, [updated.sessionId]);
  }
  deps.host.notifyWorkspaceChange();
  return updated;
}

export function resolveScopedItem(
  deps: ItemServiceDeps,
  ownerId: string,
  id: string,
  nowIso: string,
  note?: string,
): Promise<BriefingItem> {
  return updateScopedItemStatus(deps, ownerId, id, nowIso, {
    status: 'resolved',
    snoozedUntil: null,
    resolvedAt: nowIso,
    resolvedBy: note?.trim() ? `manual:${note.trim().slice(0, 80)}` : 'manual',
  });
}

export function snoozeScopedItem(
  deps: ItemServiceDeps,
  ownerId: string,
  id: string,
  nowMs: number,
  input: { minutes?: number; until?: string },
): Promise<BriefingItem> {
  const untilIso = input.until
    ? new Date(input.until).toISOString()
    : new Date(nowMs + (input.minutes ?? 30) * 60_000).toISOString();
  return updateScopedItemStatus(deps, ownerId, id, new Date(nowMs).toISOString(), {
    status: 'snoozed',
    snoozedUntil: untilIso,
    resolvedAt: null,
    resolvedBy: null,
  });
}

export function dismissScopedItem(
  deps: ItemServiceDeps,
  ownerId: string,
  id: string,
  nowIso: string,
): Promise<BriefingItem> {
  return updateScopedItemStatus(deps, ownerId, id, nowIso, {
    status: 'dismissed',
    snoozedUntil: null,
    resolvedAt: nowIso,
    resolvedBy: 'dismissed',
  });
}
