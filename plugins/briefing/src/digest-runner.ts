import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  bucketToPriority,
  createDefaultBriefingCoordinator,
  parseDirectTargetSessionId,
  type BriefingBucket,
  type BriefingCoordinator,
  type BriefingDigestState,
  type BriefingDigestTrigger,
  type BriefingItem,
  type TriageBatchPayload,
} from './model.ts';
import { extractLastAssistantConclusion } from './collector.ts';
import { buildTriageBatchPrompt, parseTriageBatchPayload } from './digest-prompt.ts';
import type { BriefingStoreLike } from './store-schema.ts';

export { buildTriageBatchPrompt, parseTriageBatchPayload };

export interface DigestRunResult {
  ok: boolean;
  skipped?: boolean;
  coordinatorId?: string;
  trigger: BriefingDigestTrigger;
  deterministicOnly: boolean;
  consumedBufferCount: number;
  persistedItemsCount: number;
  autoHandledCount: number;
  state: BriefingDigestState;
  error?: string;
  errorCode?: string;
}

export interface DigestRunnerOptions {
  digestTimeoutMs?: number;
}

interface PendingCoordinatorTurn {
  resolve(text: string): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class BriefingDigestRunner {
  private readonly host: PierPluginServerHost;
  private readonly store: BriefingStoreLike;
  private readonly digestTimeoutMs: number;
  private readonly pendingTurns = new Map<string, PendingCoordinatorTurn>();
  private readonly appliedByBatch = new Map<string, Set<string>>();
  private closed = false;

  constructor(
    host: PierPluginServerHost,
    store: BriefingStoreLike,
    options: DigestRunnerOptions = {},
  ) {
    this.host = host;
    this.store = store;
    this.digestTimeoutMs = Math.max(200, options.digestTimeoutMs ?? 60_000);
  }

  close(): void {
    this.closed = true;
    for (const [, pending] of this.pendingTurns.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new PierError('briefing_closed', 'Briefing plugin is shutting down.', 503));
    }
    this.pendingTurns.clear();
    this.appliedByBatch.clear();
  }

  async notifyCoordinatorTurnCompleted(
    ownerId: string,
    coordinatorId: string,
    sessionId: string,
    turnId: string,
  ): Promise<void> {
    if (this.closed) return;
    let replyText = '';
    try {
      const detail = await this.host.readSession(sessionId, 1);
      replyText = extractLastAssistantConclusion(detail.messages, turnId);
    } catch (err) {
      this.host.log('warn', 'pier.briefing.coordinator_reply_read_failed', {
        coordinatorId,
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const key = `${coordinatorId}:${sessionId}`;
    const pending = this.pendingTurns.get(key);
    if (pending) {
      this.pendingTurns.delete(key);
      clearTimeout(pending.timer);
      pending.resolve(replyText);
      return;
    }
    if (replyText) {
      const payload = parseTriageBatchPayload(replyText);
      if (payload) {
        let coord = await this.store.getCoordinator(ownerId, coordinatorId);
        if (!coord && parseDirectTargetSessionId(coordinatorId)) {
          const prefs = await this.store.getOwnerPrefs(ownerId);
          const fallback = prefs.defaultCoordinatorId
            ? await this.store.getCoordinator(ownerId, prefs.defaultCoordinatorId)
            : (await this.store.listCoordinators(ownerId))[0];
          coord = {
            ...(fallback ??
              createDefaultBriefingCoordinator({
                id: coordinatorId,
                ownerId,
                name: '定向处理会话',
                nowIso: new Date().toISOString(),
              })),
            id: coordinatorId,
            coordinatorSessionId: sessionId,
          };
        }
        if (coord) {
          await this.applyTriagePayload(ownerId, coord, payload);
        }
      }
    }
  }

  notifyCoordinatorTurnFailed(
    _ownerId: string,
    coordinatorId: string,
    sessionId: string,
    errorMessage?: string,
  ): void {
    const key = `${coordinatorId}:${sessionId}`;
    const pending = this.pendingTurns.get(key);
    if (!pending) return;
    this.pendingTurns.delete(key);
    clearTimeout(pending.timer);
    pending.reject(
      new PierError(
        'coordinator_turn_failed',
        errorMessage || '总控会话执行失败，请检查模型通道或重试。',
        502,
      ),
    );
  }

  async runTriageBatch(input: {
    ownerId: string;
    coordinator: BriefingCoordinator;
    batchId: string;
    items: readonly BriefingItem[];
    trigger?: BriefingDigestTrigger;
  }): Promise<{
    ok: boolean;
    appliedCount: number;
    missedCount: number;
    autoHandledCount: number;
    error?: string;
    errorCode?: string;
  }> {
    const { ownerId, coordinator, batchId, items } = input;
    const trigger = input.trigger ?? 'debounce';
    const nowIso = new Date().toISOString();
    const prevState = await this.store.getDigestState(ownerId, coordinator.id);

    if (!coordinator.coordinatorSessionId) {
      const msg = `总控「${coordinator.name}」尚未绑定会话：请先绑定已有会话或一键创建总控会话。`;
      await this.recordFailureState(
        ownerId,
        coordinator.id,
        prevState,
        trigger,
        items.length,
        'coordinator_not_configured',
        msg,
      );
      return {
        ok: false,
        appliedCount: 0,
        missedCount: 0,
        autoHandledCount: 0,
        error: msg,
        errorCode: 'coordinator_not_configured',
      };
    }

    const sessionId = coordinator.coordinatorSessionId;
    await this.store.saveDigestState(coordinator.id, {
      ...prevState,
      coordinatorId: coordinator.id,
      status: 'running',
      lastRunAt: nowIso,
      lastTrigger: trigger,
      pendingBufferCount: items.length,
      updatedAt: nowIso,
    });

    let baselineMessageId: string | undefined;
    try {
      const detail = await this.host.readSession(sessionId, 1);
      baselineMessageId = detail.messages.at(-1)?.id;
    } catch (err) {
      const msg = `总控会话不可用（${sessionId}）：${err instanceof Error ? err.message : String(err)}`;
      await this.recordFailureState(
        ownerId,
        coordinator.id,
        prevState,
        trigger,
        items.length,
        'coordinator_unavailable',
        msg,
      );
      return {
        ok: false,
        appliedCount: 0,
        missedCount: 0,
        autoHandledCount: 0,
        error: msg,
        errorCode: 'coordinator_unavailable',
      };
    }

    const isDirectTarget = Boolean(parseDirectTargetSessionId(coordinator.id));
    let memoryCoordId = coordinator.id;
    if (isDirectTarget) {
      const prefs = await this.store.getOwnerPrefs(ownerId);
      memoryCoordId =
        prefs.defaultCoordinatorId ?? (await this.store.listCoordinators(ownerId))[0]?.id ?? '';
    }
    const memories = await this.store.listMemories(ownerId, memoryCoordId);
    const prompt = buildTriageBatchPrompt({ coordinator, batchId, memories, items });
    const requestId = `briefing-triage-${randomUUID()}`;
    const key = `${coordinator.id}:${sessionId}`;
    this.appliedByBatch.set(batchId, new Set());
    let replyText = '';

    try {
      const waitReply = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingTurns.delete(key);
          reject(
            new PierError(
              'digest_timeout',
              `总控「${coordinator.name}」分拣超时（超过 ${Math.round(this.digestTimeoutMs / 1000)} 秒未返回结果），请检查模型通道或重试。`,
              504,
            ),
          );
        }, this.digestTimeoutMs);
        timer.unref?.();
        this.pendingTurns.set(key, { resolve, reject, timer });
      });

      await this.host.sendSystemMessage(sessionId, prompt, requestId);

      try {
        const afterDetail = await this.host.readSession(sessionId, 1);
        const latestMsg = afterDetail.messages.at(-1);
        if (
          latestMsg &&
          latestMsg.id !== baselineMessageId &&
          latestMsg.role === 'assistant' &&
          afterDetail.session.activity.state === 'idle'
        ) {
          const pending = this.pendingTurns.get(key);
          if (pending) {
            this.pendingTurns.delete(key);
            clearTimeout(pending.timer);
            pending.resolve(extractLastAssistantConclusion(afterDetail.messages));
          }
        }
      } catch (err) {
        this.host.log('warn', 'pier.briefing.triage_poll_failed', {
          coordinatorId: coordinator.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      replyText = await waitReply;
    } catch (err) {
      const existing = this.pendingTurns.get(key);
      if (existing) {
        this.pendingTurns.delete(key);
        clearTimeout(existing.timer);
      }
      this.appliedByBatch.delete(batchId);
      const code = err instanceof PierError ? err.code : 'coordinator_triage_failed';
      const msg = err instanceof Error ? err.message : '总控分拣失败，请检查模型通道或重试。';
      await this.recordFailureState(
        ownerId,
        coordinator.id,
        prevState,
        trigger,
        items.length,
        code,
        msg,
      );
      return {
        ok: false,
        appliedCount: 0,
        missedCount: 0,
        autoHandledCount: 0,
        error: msg,
        errorCode: code,
      };
    }

    let appliedCount = 0;
    let autoHandledCount = 0;
    const payload = parseTriageBatchPayload(replyText);
    if (payload) {
      const res = await this.applyTriagePayload(ownerId, coordinator, {
        ...payload,
        batchId: payload.batchId ?? batchId,
      });
      appliedCount += res.appliedCount;
      autoHandledCount += res.autoHandledCount;
    }

    const covered = this.appliedByBatch.get(batchId) ?? new Set<string>();
    this.appliedByBatch.delete(batchId);

    // Zero-drop safety net: any messageId omitted by the coordinator stays in action_needed with fail-visible marker.
    let missedCount = 0;
    for (const item of items) {
      if (covered.has(item.id)) continue;
      missedCount += 1;
      await this.store.updateItemTriage(ownerId, item.id, {
        bucket: 'action_needed',
        priority: bucketToPriority('action_needed', item.reason === 'turn.failed'),
        triageStatus: 'failed',
        triageError: '总控未覆盖该条消息的分拣结果，已保底留在待处理区。',
      });
    }

    const finishedIso = new Date().toISOString();
    const queueCounts = await this.store.getTriageQueueCounts(ownerId, coordinator.id);
    await this.store.saveDigestState(coordinator.id, {
      ...prevState,
      coordinatorId: coordinator.id,
      status: 'ok',
      lastRunAt: nowIso,
      lastSuccessAt: finishedIso,
      lastTrigger: trigger,
      lastError: undefined,
      lastErrorCode: undefined,
      consecutiveFailures: 0,
      pendingBufferCount: queueCounts.queued,
      updatedAt: finishedIso,
    });

    return { ok: true, appliedCount: covered.size, missedCount, autoHandledCount };
  }

  async applyTriagePayload(
    ownerId: string,
    coordinator: BriefingCoordinator,
    payload: TriageBatchPayload,
  ): Promise<{ appliedCount: number; autoHandledCount: number; skippedIds: string[] }> {
    const batchTracker = payload.batchId ? this.appliedByBatch.get(payload.batchId) : undefined;
    let appliedCount = 0;
    let autoHandledCount = 0;
    const skippedIds: string[] = [];
    const nowIso = new Date().toISOString();

    for (const decision of payload.decisions) {
      const item = await this.store.getItem(ownerId, decision.messageId);
      if (!item) {
        skippedIds.push(decision.messageId);
        continue;
      }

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
      await this.store.updateItemTriage(ownerId, item.id, {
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
      });
      await this.store.skipQueuedTriageByItem(ownerId, item.id, nowIso);
      batchTracker?.add(item.id);
      appliedCount += 1;

      if (isAutoHandled) {
        autoHandledCount += 1;
        await this.store.recordAudit({
          ownerId,
          coordinatorId: coordinator.id,
          sessionId: item.sessionId,
          sessionTitle: item.sessionTitle,
          action: 'auto_handled',
          summary: triageReason || decision.summary || item.summary,
        });
      }
    }

    for (const audit of payload.autoHandled ?? []) {
      await this.store.recordAudit({
        ownerId,
        coordinatorId: coordinator.id,
        ...(audit.sessionId && { sessionId: audit.sessionId }),
        action: audit.action,
        summary: audit.summary,
        ...(audit.requestId && { requestId: audit.requestId }),
      });
      autoHandledCount += 1;
    }

    this.host.notifyWorkspaceChange();
    return { appliedCount, autoHandledCount, skippedIds };
  }

  private async recordFailureState(
    ownerId: string,
    coordinatorId: string,
    prevState: BriefingDigestState,
    trigger: BriefingDigestTrigger,
    pendingCount: number,
    errorCode: string,
    errorMessage: string,
  ): Promise<BriefingDigestState> {
    const nowIso = new Date().toISOString();
    const saved = await this.store.saveDigestState(coordinatorId, {
      ...prevState,
      coordinatorId,
      status: 'error',
      lastRunAt: nowIso,
      lastTrigger: trigger,
      lastError: errorMessage,
      lastErrorCode: errorCode,
      consecutiveFailures: prevState.consecutiveFailures + 1,
      pendingBufferCount: pendingCount,
      updatedAt: nowIso,
    });
    this.host.log('warn', 'pier.briefing.triage_failed', {
      ownerId,
      coordinatorId,
      trigger,
      errorCode,
      consecutiveFailures: saved.consecutiveFailures,
    });
    return saved;
  }
}
