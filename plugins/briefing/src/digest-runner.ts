import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  bucketToPriority,
  createDefaultBriefingCoordinator,
  parseDirectTargetSessionId,
  type BriefingCoordinator,
  type BriefingDigestState,
  type BriefingDigestTrigger,
  type BriefingItem,
  type TriageBatchPayload,
} from './model.ts';
import { extractLastAssistantConclusion } from './collector.ts';
import { CoordinatorMutex, verifyLiveCoordinatorForSend } from './coordinator-mutex.ts';
import {
  applyTriagePayloadRecord,
  type ActiveBatchRecord,
  type ApplyTriagePayloadOptions,
} from './digest-apply.ts';
import { buildTriageBatchPrompt, parseTriageBatchPayload } from './digest-prompt.ts';
import type { BriefingStoreLike } from './store-schema.ts';

export { buildTriageBatchPrompt, parseTriageBatchPayload, type ApplyTriagePayloadOptions };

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
  coordinatorMutex?: CoordinatorMutex;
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
  private readonly coordinatorMutex: CoordinatorMutex;
  private readonly pendingTurns = new Map<string, PendingCoordinatorTurn>();
  private readonly appliedByBatch = new Map<string, Set<string>>();
  private readonly activeBatches = new Map<string, ActiveBatchRecord>();
  private closed = false;

  constructor(
    host: PierPluginServerHost,
    store: BriefingStoreLike,
    options: DigestRunnerOptions = {},
  ) {
    this.host = host;
    this.store = store;
    this.digestTimeoutMs = Math.max(200, options.digestTimeoutMs ?? 60_000);
    this.coordinatorMutex = options.coordinatorMutex ?? new CoordinatorMutex();
  }

  close(): void {
    this.closed = true;
    for (const [, pending] of this.pendingTurns.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new PierError('briefing_closed', 'Briefing plugin is shutting down.', 503));
    }
    this.pendingTurns.clear();
    this.appliedByBatch.clear();
    this.activeBatches.clear();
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
          await this.applyTriagePayload(ownerId, coord, payload, {
            strictBatchCheck: Boolean(payload.batchId),
            isAgentCaller: false,
            callerSessionId: sessionId,
          }).catch((err) => {
            this.host.log('warn', 'pier.briefing.passive_triage_apply_rejected', {
              ownerId,
              coordinatorId,
              sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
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
    dispatchRequestId?: string;
    items: readonly BriefingItem[];
    trigger?: BriefingDigestTrigger;
    onBlockedItems?(itemIds: readonly string[], reason: string): Promise<void>;
  }): Promise<{
    ok: boolean;
    appliedCount: number;
    missedCount: number;
    autoHandledCount: number;
    terminalBlocked?: boolean;
    blockedItemIds?: string[];
    blockedError?: string;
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
    const requestId = input.dispatchRequestId || `briefing-triage-${randomUUID()}`;

    type BoundaryOutcome =
      | { kind: 'aborted'; code: string; blockedItemIds: string[] }
      | { kind: 'send_failed'; sendError: unknown; blockedItemIds: string[] }
      | {
          kind: 'sent';
          liveCoord: BriefingCoordinator;
          liveSessionId: string;
          key: string;
          allowedItems: BriefingItem[];
          blockedItemIds: string[];
          replyOutcome: Promise<{ ok: true; text: string } | { ok: false; error: unknown }>;
        };

    const runSendBoundary = async (): Promise<BoundaryOutcome> => {
      const check = await verifyLiveCoordinatorForSend({
        store: this.store,
        ownerId,
        coordinator,
        items,
        isDirectTarget,
      });
      if (!check.allowed) {
        return { kind: 'aborted', code: check.code, blockedItemIds: check.blockedItemIds };
      }
      const { liveCoord, allowedItems, blockedItemIds } = check;

      const liveSessionId = liveCoord.coordinatorSessionId!;
      const prompt = buildTriageBatchPrompt({
        coordinator: liveCoord,
        batchId,
        memories,
        items: allowedItems,
      });
      const key = `${liveCoord.id}:${liveSessionId}`;
      this.appliedByBatch.set(batchId, new Set());
      this.activeBatches.set(batchId, {
        ownerId,
        routeId: liveCoord.id,
        targetSessionId: liveSessionId,
        itemIds: new Set(allowedItems.map((item) => item.id)),
      });

      const waitReply = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingTurns.delete(key);
          reject(
            new PierError(
              'digest_timeout',
              `总控「${liveCoord.name}」分拣超时（超过 ${Math.round(this.digestTimeoutMs / 1000)} 秒未返回结果），请检查模型通道或重试。`,
              504,
            ),
          );
        }, this.digestTimeoutMs);
        timer.unref?.();
        this.pendingTurns.set(key, { resolve, reject, timer });
      });
      // Synchronously observe waitReply BEFORE awaiting sendSystemMessage so an early
      // timeout or turn_failed rejection can never escape as an unhandledRejection.
      const replyOutcome = waitReply.then(
        (text) => ({ ok: true as const, text }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      try {
        await this.host.sendSystemMessage(liveSessionId, prompt, requestId);
      } catch (err) {
        const existing = this.pendingTurns.get(key);
        if (existing) {
          this.pendingTurns.delete(key);
          clearTimeout(existing.timer);
          existing.resolve('');
        }
        this.appliedByBatch.delete(batchId);
        this.activeBatches.delete(batchId);
        return { kind: 'send_failed', sendError: err, blockedItemIds };
      }

      return {
        kind: 'sent',
        liveCoord,
        liveSessionId,
        key,
        allowedItems,
        blockedItemIds,
        replyOutcome,
      };
    };

    let boundary: BoundaryOutcome;
    try {
      boundary = isDirectTarget
        ? await runSendBoundary()
        : await this.coordinatorMutex.runExclusive(
            `${ownerId}::${coordinator.id}`,
            runSendBoundary,
          );
    } catch (err) {
      boundary = { kind: 'send_failed', sendError: err, blockedItemIds: [] };
    }

    if (boundary.kind !== 'sent') {
      const isAborted = boundary.kind === 'aborted';
      const err = boundary.kind === 'send_failed' ? boundary.sendError : undefined;
      const code =
        boundary.kind === 'aborted'
          ? boundary.code
          : err instanceof PierError
            ? err.code
            : 'coordinator_triage_failed';
      const msg =
        boundary.kind === 'aborted'
          ? boundary.code
          : err instanceof Error
            ? err.message
            : '总控分拣失败，请检查模型通道或重试。';
      const blockReason =
        boundary.kind === 'aborted' ? boundary.code : 'coordinator_scope_mismatch';
      for (const itemId of boundary.blockedItemIds) {
        await this.store.updateItemTriage(ownerId, itemId, {
          triageStatus: 'failed',
          triageError: blockReason,
          onlyIfActive: true,
        });
      }
      if (boundary.kind !== 'aborted' || boundary.code !== 'coordinator_not_found') {
        await this.recordFailureState(
          ownerId,
          coordinator.id,
          prevState,
          trigger,
          items.length - (isAborted ? 0 : boundary.blockedItemIds.length),
          code,
          msg,
        );
      }
      return {
        ok: false,
        ...(isAborted && { terminalBlocked: true }),
        ...(boundary.blockedItemIds.length > 0 && {
          blockedItemIds: boundary.blockedItemIds,
          blockedError: blockReason,
        }),
        appliedCount: 0,
        missedCount: 0,
        autoHandledCount: 0,
        error: msg,
        errorCode: code,
      };
    }

    if (boundary.blockedItemIds.length > 0) {
      if (input.onBlockedItems) {
        await input.onBlockedItems(boundary.blockedItemIds, 'coordinator_scope_mismatch');
      } else {
        for (const itemId of boundary.blockedItemIds) {
          await this.store.updateItemTriage(ownerId, itemId, {
            triageStatus: 'failed',
            triageError: 'coordinator_scope_mismatch',
            onlyIfActive: true,
          });
        }
      }
    }

    const { liveCoord, liveSessionId, key, allowedItems, blockedItemIds, replyOutcome } = boundary;
    let replyText = '';

    try {
      try {
        const afterDetail = await this.host.readSession(liveSessionId, 1);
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
          coordinatorId: liveCoord.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      const settled = await replyOutcome;
      if (!settled.ok) throw settled.error;
      replyText = settled.text;
    } catch (err) {
      const existing = this.pendingTurns.get(key);
      if (existing) {
        this.pendingTurns.delete(key);
        clearTimeout(existing.timer);
        existing.resolve('');
      }
      this.appliedByBatch.delete(batchId);
      this.activeBatches.delete(batchId);
      const code = err instanceof PierError ? err.code : 'coordinator_triage_failed';
      const msg = err instanceof Error ? err.message : '总控分拣失败，请检查模型通道或重试。';
      await this.recordFailureState(
        ownerId,
        liveCoord.id,
        prevState,
        trigger,
        allowedItems.length,
        code,
        msg,
      );
      return {
        ok: false,
        ...(blockedItemIds.length > 0 && {
          blockedItemIds,
          blockedError: 'coordinator_scope_mismatch',
        }),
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
      const res = await this.applyTriagePayload(
        ownerId,
        liveCoord,
        {
          ...payload,
          batchId: payload.batchId ?? batchId,
        },
        { strictBatchCheck: false, isAgentCaller: false, callerSessionId: liveSessionId },
      );
      appliedCount += res.appliedCount;
      autoHandledCount += res.autoHandledCount;
    }

    const covered = this.appliedByBatch.get(batchId) ?? new Set<string>();
    this.appliedByBatch.delete(batchId);
    this.activeBatches.delete(batchId);

    // Zero-drop safety net: any allowed messageId omitted by the coordinator stays in action_needed with fail-visible marker.
    let missedCount = 0;
    for (const item of allowedItems) {
      if (covered.has(item.id)) continue;
      const marked = await this.store.updateItemTriage(ownerId, item.id, {
        bucket: 'action_needed',
        priority: bucketToPriority('action_needed', item.reason === 'turn.failed'),
        triageStatus: 'failed',
        triageError: '总控未覆盖该条消息的分拣结果，已保底留在待处理区。',
        onlyIfActive: true,
      });
      if (marked) missedCount += 1;
    }

    const finishedIso = new Date().toISOString();
    const queueCounts = await this.store.getTriageQueueCounts(ownerId, liveCoord.id);
    await this.store.saveDigestState(liveCoord.id, {
      ...prevState,
      coordinatorId: liveCoord.id,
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

    return {
      ok: true,
      appliedCount: covered.size,
      missedCount,
      autoHandledCount,
      ...(blockedItemIds.length > 0 && {
        blockedItemIds,
        blockedError: 'coordinator_scope_mismatch',
      }),
    };
  }

  applyTriagePayload(
    ownerId: string,
    coordinator: BriefingCoordinator,
    payload: TriageBatchPayload,
    options: ApplyTriagePayloadOptions = {},
  ): Promise<{ appliedCount: number; autoHandledCount: number; skippedIds: string[] }> {
    return applyTriagePayloadRecord({
      host: this.host,
      store: this.store,
      activeBatches: this.activeBatches,
      appliedByBatch: this.appliedByBatch,
      ownerId,
      coordinator,
      payload,
      options,
    });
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
