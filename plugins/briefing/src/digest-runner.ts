import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  createDefaultDigestState,
  GLOBAL_COORDINATOR_ID,
  matchesCoordinatorScope,
  type BriefingCoordinator,
  type BriefingDigestState,
  type BriefingDigestTrigger,
  type CoordinatorDigestPayload,
} from './model.ts';
import { extractLastAssistantConclusion, type BriefingCollector } from './collector.ts';
import {
  buildDigestPrompt,
  parseCoordinatorDigestPayload,
  readStoredAncestors,
} from './digest-prompt.ts';
import type { BriefingStoreLike } from './store-schema.ts';

export { buildDigestPrompt, parseCoordinatorDigestPayload };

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
  /** Max time to wait for the coordinator session to complete its reply turn (default 60s). */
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
  private readonly collector: BriefingCollector;
  private readonly digestTimeoutMs: number;
  private readonly inFlightByCoordinator = new Map<string, Promise<DigestRunResult>>();
  private readonly pendingTurns = new Map<string, PendingCoordinatorTurn>();
  private closed = false;

  constructor(
    host: PierPluginServerHost,
    store: BriefingStoreLike,
    collector: BriefingCollector,
    options: DigestRunnerOptions = {},
  ) {
    this.host = host;
    this.store = store;
    this.collector = collector;
    this.digestTimeoutMs = Math.max(200, options.digestTimeoutMs ?? 60_000);
  }

  close(): void {
    this.closed = true;
    for (const [, pending] of this.pendingTurns.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new PierError('briefing_closed', 'Briefing plugin is shutting down.', 503));
    }
    this.pendingTurns.clear();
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
    } catch {
      replyText = '';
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
      const payload = parseCoordinatorDigestPayload(replyText);
      if (payload) {
        await this.persistCoordinatorPayload(ownerId, coordinatorId, payload);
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

  async runDeterministicRefresh(ownerId: string, request?: unknown): Promise<DigestRunResult> {
    const nowIso = new Date().toISOString();
    await this.store.wakeSnoozedItems(ownerId, nowIso);
    await this.collector.reconcileAttention(ownerId, request);
    return {
      ok: true,
      trigger: 'manual',
      deterministicOnly: true,
      consumedBufferCount: 0,
      persistedItemsCount: 0,
      autoHandledCount: 0,
      state: {
        ...createDefaultDigestState(ownerId, nowIso),
        status: 'ok',
        lastRunAt: nowIso,
        lastSuccessAt: nowIso,
        lastTrigger: 'manual',
      },
    };
  }

  async runDigest(
    ownerId: string,
    coordinatorId: string,
    trigger: BriefingDigestTrigger,
    options?: { force?: boolean; request?: unknown },
  ): Promise<DigestRunResult> {
    const active = this.inFlightByCoordinator.get(coordinatorId);
    if (active) return active;
    const task = this.executeDigest(ownerId, coordinatorId, trigger, options).finally(() => {
      this.inFlightByCoordinator.delete(coordinatorId);
    });
    this.inFlightByCoordinator.set(coordinatorId, task);
    return task;
  }

  private async readTopologySafe(): Promise<ReadonlyMap<string, SessionTopologyInfo>> {
    if (!this.host.readSessionTopology) return new Map();
    try {
      return await this.host.readSessionTopology();
    } catch {
      return new Map();
    }
  }

  private async executeDigest(
    ownerId: string,
    coordinatorId: string,
    trigger: BriefingDigestTrigger,
    options?: { force?: boolean; request?: unknown },
  ): Promise<DigestRunResult> {
    const nowIso = new Date().toISOString();
    await this.store.wakeSnoozedItems(ownerId, nowIso);
    await this.collector.reconcileAttention(ownerId, options?.request);

    const coord = await this.store.getCoordinator(ownerId, coordinatorId);
    if (!coord) {
      throw new PierError('not_found', `总控实例不存在（${coordinatorId}）。`, 404);
    }

    const prevState = await this.store.getDigestState(ownerId, coordinatorId);
    const bufferEntries = await this.store.listUnconsumedBuffer(ownerId, coordinatorId, 50);
    const topology = await this.readTopologySafe();
    const allOpenDet = await this.store.listItems({
      ownerId,
      coordinatorId: GLOBAL_COORDINATOR_ID,
      statuses: ['open'],
      source: 'deterministic',
      limit: 100,
    });
    const openDeterministicItems = allOpenDet
      .filter((item) => {
        const topo = topology.get(item.sessionId);
        return matchesCoordinatorScope(coord.scope, {
          groupId: topo?.groupId ?? item.groupId,
          ancestorGroupIds: topo?.ancestorGroupIds ?? readStoredAncestors(item),
        });
      })
      .slice(0, 50);

    if (coord.deterministicOnly) {
      const saved = await this.store.saveDigestState(coordinatorId, {
        ...prevState,
        coordinatorId,
        status: 'ok',
        lastRunAt: nowIso,
        lastSuccessAt: nowIso,
        lastTrigger: trigger,
        lastError: undefined,
        lastErrorCode: undefined,
        consecutiveFailures: 0,
        pendingBufferCount: bufferEntries.length,
        updatedAt: nowIso,
      });
      await this.maybeEmitDigestReadyNotification(ownerId, coord, trigger, topology);
      return {
        ok: true,
        coordinatorId,
        trigger,
        deterministicOnly: true,
        consumedBufferCount: 0,
        persistedItemsCount: 0,
        autoHandledCount: 0,
        state: saved,
      };
    }

    if (
      !options?.force &&
      trigger === 'debounce' &&
      bufferEntries.length === 0 &&
      openDeterministicItems.length === 0
    ) {
      return {
        ok: true,
        skipped: true,
        coordinatorId,
        trigger,
        deterministicOnly: false,
        consumedBufferCount: 0,
        persistedItemsCount: 0,
        autoHandledCount: 0,
        state: prevState,
      };
    }

    if (!coord.coordinatorSessionId) {
      return this.recordDigestFailure(
        ownerId,
        coordinatorId,
        prevState,
        trigger,
        bufferEntries.length,
        'coordinator_not_configured',
        `总控「${coord.name}」尚未绑定会话：请先绑定已有会话或一键创建总控会话，或切换为「仅确定性队列（0 模型）」模式。`,
      );
    }

    const coordinatorSessionId = coord.coordinatorSessionId;
    await this.store.saveDigestState(coordinatorId, {
      ...prevState,
      coordinatorId,
      status: 'running',
      lastRunAt: nowIso,
      lastTrigger: trigger,
      pendingBufferCount: bufferEntries.length,
      updatedAt: nowIso,
    });

    let baselineMessageId: string | undefined;
    try {
      const detail = await this.host.readSession(coordinatorSessionId, 1);
      baselineMessageId = detail.messages.at(-1)?.id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.recordDigestFailure(
        ownerId,
        coordinatorId,
        prevState,
        trigger,
        bufferEntries.length,
        'coordinator_unavailable',
        `总控会话不可用（${coordinatorSessionId}）：${msg}`,
      );
    }

    const memories = await this.store.listMemories(ownerId, coordinatorId);
    const prompt = buildDigestPrompt({
      coordinator: coord,
      trigger,
      memories,
      openDeterministicItems,
      bufferEntries,
    });

    const requestId = `briefing-digest-${randomUUID()}`;
    const key = `${coordinatorId}:${coordinatorSessionId}`;
    let replyText = '';

    try {
      const waitReply = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingTurns.delete(key);
          reject(
            new PierError(
              'digest_timeout',
              `总控「${coord.name}」整理超时（超过 ${Math.round(this.digestTimeoutMs / 1000)} 秒未返回结果），请检查模型通道状态或重试。`,
              504,
            ),
          );
        }, this.digestTimeoutMs);
        timer.unref?.();
        this.pendingTurns.set(key, { resolve, reject, timer });
      });

      await this.host.sendSystemMessage(coordinatorSessionId, prompt, requestId);

      try {
        const afterDetail = await this.host.readSession(coordinatorSessionId, 1);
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
      } catch {
        /* continue waiting for turn.completed event */
      }

      replyText = await waitReply;
    } catch (err) {
      const existing = this.pendingTurns.get(key);
      if (existing) {
        this.pendingTurns.delete(key);
        clearTimeout(existing.timer);
      }
      const code = err instanceof PierError ? err.code : 'coordinator_digest_failed';
      const message =
        err instanceof Error ? err.message : '总控整理失败，请检查模型通道或稍后重试。';
      return this.recordDigestFailure(
        ownerId,
        coordinatorId,
        prevState,
        trigger,
        bufferEntries.length,
        code,
        message,
      );
    }

    const finishedIso = new Date().toISOString();
    const payload = parseCoordinatorDigestPayload(replyText);
    let persistedItemsCount = 0;
    let autoHandledCount = 0;

    if (payload) {
      const persisted = await this.persistCoordinatorPayload(ownerId, coordinatorId, payload);
      persistedItemsCount = persisted.itemsCount;
      autoHandledCount = persisted.auditsCount;
    }

    let consumedBufferCount = 0;
    if (bufferEntries.length > 0) {
      consumedBufferCount = await this.store.markBufferConsumed(
        ownerId,
        coordinatorId,
        bufferEntries.map((b) => b.id),
        finishedIso,
      );
    }

    const remainingBuffer = await this.store.countUnconsumedBuffer(ownerId, coordinatorId);
    const saved = await this.store.saveDigestState(coordinatorId, {
      ...prevState,
      coordinatorId,
      status: 'ok',
      lastRunAt: nowIso,
      lastSuccessAt: finishedIso,
      lastTrigger: trigger,
      lastError: undefined,
      lastErrorCode: undefined,
      consecutiveFailures: 0,
      pendingBufferCount: remainingBuffer,
      updatedAt: finishedIso,
    });

    await this.maybeEmitDigestReadyNotification(ownerId, coord, trigger, topology);

    return {
      ok: true,
      coordinatorId,
      trigger,
      deterministicOnly: false,
      consumedBufferCount,
      persistedItemsCount,
      autoHandledCount,
      state: saved,
    };
  }

  private async persistCoordinatorPayload(
    ownerId: string,
    coordinatorId: string,
    payload: CoordinatorDigestPayload,
  ): Promise<{ itemsCount: number; auditsCount: number }> {
    const topology = await this.readTopologySafe();
    let sessionTitles = new Map<string, string>();
    try {
      const list = await this.host.listSessions();
      sessionTitles = new Map(list.sessions.map((s) => [s.id, s.title || s.id]));
    } catch {
      sessionTitles = new Map();
    }

    let itemsCount = 0;
    for (const item of payload.items ?? []) {
      const topo = topology.get(item.sessionId);
      const dedupeKey =
        item.dedupeKey || `coord:${item.sessionId}:${item.priority}:${item.title.slice(0, 48)}`;
      await this.store.upsertItem({
        ownerId,
        coordinatorId,
        dedupeKey,
        sessionId: item.sessionId,
        sessionTitle: sessionTitles.get(item.sessionId) || item.sessionId,
        ...(topo?.groupId && { groupId: topo.groupId }),
        ...(topo?.groupTitle && { groupTitle: topo.groupTitle }),
        source: 'coordinator',
        priority: item.priority,
        reason: item.reason || 'coordinator_digest',
        title: item.title.slice(0, briefingLimits.titleMaxChars),
        summary: item.summary.slice(0, briefingLimits.summaryMaxChars),
        suggestedOptions: item.suggestedOptions ?? [],
        ...(item.recommendedAction && { recommendedAction: item.recommendedAction }),
        ...(topo?.ancestorGroupIds?.length && {
          metadata: { ancestorGroupIds: [...topo.ancestorGroupIds] },
        }),
        reopenIfClosed: true,
      });
      itemsCount += 1;
    }

    let auditsCount = 0;
    for (const audit of payload.autoHandled ?? []) {
      await this.store.recordAudit({
        ownerId,
        coordinatorId,
        ...(audit.sessionId && {
          sessionId: audit.sessionId,
          sessionTitle: sessionTitles.get(audit.sessionId) || audit.sessionId,
        }),
        action: audit.action,
        summary: audit.summary,
        ...(audit.requestId && { requestId: audit.requestId }),
      });
      auditsCount += 1;
    }

    return { itemsCount, auditsCount };
  }

  private async recordDigestFailure(
    ownerId: string,
    coordinatorId: string,
    prevState: BriefingDigestState,
    trigger: BriefingDigestTrigger,
    pendingBufferCount: number,
    errorCode: string,
    errorMessage: string,
  ): Promise<DigestRunResult> {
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
      pendingBufferCount,
      updatedAt: nowIso,
    });
    this.host.log('warn', 'pier.briefing.digest_failed', {
      ownerId,
      coordinatorId,
      trigger,
      errorCode,
      consecutiveFailures: saved.consecutiveFailures,
    });
    return {
      ok: false,
      coordinatorId,
      trigger,
      deterministicOnly: false,
      consumedBufferCount: 0,
      persistedItemsCount: 0,
      autoHandledCount: 0,
      state: saved,
      error: errorMessage,
      errorCode,
    };
  }

  private async maybeEmitDigestReadyNotification(
    ownerId: string,
    coord: BriefingCoordinator,
    trigger: BriefingDigestTrigger,
    topology: ReadonlyMap<string, SessionTopologyInfo>,
  ): Promise<void> {
    if (!coord.notifyDigestEnabled) return;
    if (trigger !== 'morning' && trigger !== 'evening' && trigger !== 'custom_cron') return;
    const rawItems = await this.store.listItems({
      ownerId,
      coordinatorIds: [GLOBAL_COORDINATOR_ID, coord.id],
      statuses: ['open'],
      limit: 150,
    });
    const scoped = rawItems.filter((item) => {
      if (item.source === 'coordinator') return item.coordinatorId === coord.id;
      const topo = topology.get(item.sessionId);
      return matchesCoordinatorScope(coord.scope, {
        groupId: topo?.groupId ?? item.groupId,
        ancestorGroupIds: topo?.ancestorGroupIds ?? readStoredAncestors(item),
      });
    });
    const urgentItems = scoped.filter((i) => i.priority === 'urgent');
    if (urgentItems.length <= 0) return;
    const reviewCount = scoped.filter((i) => i.priority === 'review').length;
    const failedCount = scoped.filter((i) => i.priority === 'failed').length;
    this.host.emitPluginEvent({
      type: 'briefing.digest_ready',
      ownerId,
      payload: {
        coordinatorId: coord.id,
        coordinatorName: coord.name,
        trigger,
        urgentCount: urgentItems.length,
        reviewCount,
        failedCount,
        actionableCount: urgentItems.length + reviewCount + failedCount,
        titles: urgentItems.slice(0, 5).map((item) => item.title.slice(0, 80)),
        generatedAt: new Date().toISOString(),
      },
    });
  }
}
