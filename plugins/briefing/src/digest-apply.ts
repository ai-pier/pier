import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  bucketToPriority,
  type BriefingBucket,
  type BriefingCoordinator,
  type BriefingItem,
  type TriageBatchPayload,
} from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';

export interface ActiveBatchRecord {
  ownerId: string;
  routeId: string;
  targetSessionId: string;
  itemIds: Set<string>;
}

export interface ApplyTriagePayloadOptions {
  strictBatchCheck?: boolean;
  rejectNotFound?: boolean;
  isAgentCaller?: boolean;
  callerSessionId?: string;
}

export async function applyTriagePayloadRecord(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  activeBatches: ReadonlyMap<string, ActiveBatchRecord>;
  appliedByBatch: ReadonlyMap<string, Set<string>>;
  ownerId: string;
  coordinator: BriefingCoordinator;
  payload: TriageBatchPayload;
  options?: ApplyTriagePayloadOptions;
}): Promise<{ appliedCount: number; autoHandledCount: number; skippedIds: string[] }> {
  const { host, store, activeBatches, appliedByBatch, ownerId, coordinator, payload } = input;
  const options = input.options ?? {};
  const strict = Boolean(options.strictBatchCheck);
  const isAgent = Boolean(options.isAgentCaller);

  if (isAgent) {
    if (
      !options.callerSessionId ||
      !coordinator.coordinatorSessionId ||
      coordinator.coordinatorSessionId !== options.callerSessionId
    ) {
      throw new PierError('forbidden', '调用者会话与目标分拣路由不匹配，拒绝提交分拣结果。', 403);
    }
    if (!coordinator.allowAutoReply) {
      const requestsAuto =
        payload.decisions.some((d) => d.bucket === 'auto_handled') ||
        Boolean(payload.autoHandled?.length);
      if (requestsAuto) {
        throw new PierError(
          'auto_reply_disabled',
          '当前总控未开启自动代回（allowAutoReply=false），禁止提交 auto_handled 或代办审计记录。',
          403,
        );
      }
    }
  }

  let allowedBatchItemIds: Set<string> | undefined;
  let processingBatchItemIds: Set<string> | undefined;
  if (payload.batchId) {
    const dbEntries = await store.listTriageBatchByBatchId(ownerId, payload.batchId);
    const active = activeBatches.get(payload.batchId);
    if (active) {
      if (active.ownerId !== ownerId || active.routeId !== coordinator.id) {
        throw new PierError('forbidden', '分拣批次不属于当前路由目标。', 403);
      }
      allowedBatchItemIds = active.itemIds;
      if (dbEntries.length > 0) {
        processingBatchItemIds = new Set(
          dbEntries.filter((e) => e.status === 'processing').map((e) => e.itemId),
        );
      }
    } else if (strict) {
      if (dbEntries.length === 0) {
        throw new PierError('not_found', `未找到分拣批次（${payload.batchId}）。`, 404);
      }
      if (dbEntries.some((entry) => entry.coordinatorId !== coordinator.id)) {
        throw new PierError('forbidden', '分拣批次不属于当前路由目标。', 403);
      }
      if (!dbEntries.some((entry) => entry.status === 'processing')) {
        if (dbEntries.every((entry) => entry.status === 'skipped')) {
          return {
            appliedCount: 0,
            autoHandledCount: 0,
            skippedIds: payload.decisions.map((d) => d.messageId),
          };
        }
        throw new PierError('invalid_request', '该分拣批次已结束，不再接受回调写入。', 409);
      }
      allowedBatchItemIds = new Set(dbEntries.map((entry) => entry.itemId));
      processingBatchItemIds = new Set(
        dbEntries.filter((e) => e.status === 'processing').map((e) => e.itemId),
      );
    } else if (dbEntries.length > 0) {
      processingBatchItemIds = new Set(
        dbEntries.filter((e) => e.status === 'processing').map((e) => e.itemId),
      );
    }
  }

  const resolvedDecisions: Array<{
    decision: TriageBatchPayload['decisions'][number];
    item: BriefingItem;
  }> = [];
  const skippedIds: string[] = [];

  for (const decision of payload.decisions) {
    if (allowedBatchItemIds && !allowedBatchItemIds.has(decision.messageId)) {
      if (strict || isAgent) {
        throw new PierError(
          'forbidden',
          `消息（${decision.messageId}）不属于当前活跃分拣批次。`,
          403,
        );
      }
      skippedIds.push(decision.messageId);
      continue;
    }
    const item = await store.getItem(ownerId, decision.messageId);
    if (!item) {
      if (options.rejectNotFound) {
        throw new PierError('not_found', `收件箱消息不存在（${decision.messageId}）。`, 404);
      }
      skippedIds.push(decision.messageId);
      continue;
    }
    if (item.coordinatorId && item.coordinatorId !== coordinator.id) {
      if (strict || isAgent) {
        throw new PierError(
          'forbidden',
          `无权修改归属其他路由的消息（${decision.messageId}）。`,
          403,
        );
      }
      skippedIds.push(decision.messageId);
      continue;
    }
    if (item.status !== 'open' && item.status !== 'snoozed') {
      skippedIds.push(decision.messageId);
      continue;
    }
    if (processingBatchItemIds && !processingBatchItemIds.has(item.id)) {
      skippedIds.push(decision.messageId);
      continue;
    }
    resolvedDecisions.push({ decision, item });
  }

  const batchTracker = payload.batchId ? appliedByBatch.get(payload.batchId) : undefined;
  const actuallyAppliedIds = new Set<string>();
  const actuallyAppliedAutoIds = new Set<string>();
  const actuallyAppliedAutoSessionIds = new Set<string>();
  let appliedCount = 0;
  let autoHandledCount = 0;
  const nowIso = new Date().toISOString();

  for (const { decision, item } of resolvedDecisions) {
    let bucket: BriefingBucket = decision.bucket;
    let triageReason = decision.reason?.trim() || undefined;
    if (bucket === 'auto_handled' && !coordinator.allowAutoReply) {
      bucket = 'action_needed';
      triageReason = triageReason
        ? `${triageReason}（未开启自动代回，已降级为待你处理）`
        : '未开启自动代回，已降级为待你处理';
    }

    const isFailed = item.reason === 'turn.failed';
    const isAutoHandled = bucket === 'auto_handled';
    const updatedItem = await store.updateItemTriage(ownerId, item.id, {
      bucket,
      priority: bucketToPriority(bucket, isFailed),
      ...(decision.title && { title: decision.title.slice(0, briefingLimits.titleMaxChars) }),
      ...(decision.summary && {
        summary: decision.summary.slice(0, briefingLimits.summaryMaxChars),
      }),
      triageStatus: 'triaged',
      triageReason: triageReason ?? null,
      triageError: null,
      ...(decision.suggestedOptions !== undefined && {
        suggestedOptions: decision.suggestedOptions,
      }),
      ...(isAutoHandled && {
        status: 'resolved',
        resolvedAt: nowIso,
        resolvedBy: 'coordinator_auto_reply',
      }),
      onlyIfActive: true,
    });
    if (!updatedItem) {
      skippedIds.push(item.id);
      continue;
    }
    actuallyAppliedIds.add(item.id);
    await store.skipQueuedTriageByItem(ownerId, item.id, nowIso, { onlyQueued: true });
    batchTracker?.add(item.id);
    appliedCount += 1;

    if (isAutoHandled) {
      actuallyAppliedAutoIds.add(item.id);
      actuallyAppliedAutoSessionIds.add(item.sessionId);
      autoHandledCount += 1;
      await store.recordAudit({
        ownerId,
        coordinatorId: coordinator.id,
        sessionId: item.sessionId,
        sessionTitle: item.sessionTitle,
        action: 'auto_handled',
        summary: triageReason || decision.summary || item.summary,
      });
    }
  }

  if (coordinator.allowAutoReply) {
    for (const audit of payload.autoHandled ?? []) {
      const linked = audit.messageId
        ? actuallyAppliedIds.has(audit.messageId)
        : audit.sessionId
          ? actuallyAppliedAutoSessionIds.has(audit.sessionId)
          : actuallyAppliedAutoIds.size > 0;
      if (!linked) continue;
      await store.recordAudit({
        ownerId,
        coordinatorId: coordinator.id,
        ...(audit.sessionId && { sessionId: audit.sessionId }),
        action: audit.action,
        summary: audit.summary,
        ...(audit.requestId && { requestId: audit.requestId }),
      });
      autoHandledCount += 1;
    }
  }

  if (appliedCount > 0 || autoHandledCount > 0) host.notifyWorkspaceChange();
  return { appliedCount, autoHandledCount, skippedIds };
}
