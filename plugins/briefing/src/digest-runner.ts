import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  coordinatorDigestPayloadSchema,
  type BriefingBufferEntry,
  type BriefingConfig,
  type BriefingDigestState,
  type BriefingDigestTrigger,
  type BriefingItem,
  type BriefingMemoryEntry,
  type CoordinatorDigestPayload,
} from './model.ts';
import { extractLastAssistantConclusion, type BriefingCollector } from './collector.ts';
import type { BriefingStoreLike } from './store-schema.ts';

export interface DigestRunResult {
  ok: boolean;
  skipped?: boolean;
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

/**
 * Extracts and validates the last ```json ... ``` fenced block (or raw JSON object)
 * matching CoordinatorDigestPayload from a coordinator reply.
 */
export function parseCoordinatorDigestPayload(
  rawText: string,
): CoordinatorDigestPayload | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  const candidates: string[] = [];
  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fencePattern)) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  candidates.reverse();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const validated = coordinatorDigestPayloadSchema.safeParse(parsed);
      if (validated.success) return validated.data;
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}

export function buildDigestPrompt(input: {
  config: BriefingConfig;
  trigger: BriefingDigestTrigger;
  memories: readonly BriefingMemoryEntry[];
  openDeterministicItems: readonly BriefingItem[];
  bufferEntries: readonly BriefingBufferEntry[];
}): string {
  const sections: string[] = [
    input.config.defaultPrompt.trim(),
    '',
    `## 本次整理触发来源：${input.trigger}`,
  ];

  if (input.memories.length > 0) {
    sections.push('', '## 总控策略记忆（请严格遵守）');
    for (const mem of input.memories) {
      sections.push(`- [${mem.key}] ${mem.title}: ${mem.content}`);
    }
  } else {
    sections.push('', '## 总控策略记忆', '（暂无自定义策略，请严格按默认保守策略执行）');
  }

  if (input.openDeterministicItems.length > 0) {
    sections.push('', '## 当前确定性事件队列（实时捕获）');
    for (const item of input.openDeterministicItems) {
      const groupTag = item.groupTitle ? ` [${item.groupTitle}]` : '';
      const opts =
        item.suggestedOptions.length > 0 ? ` | 候选: ${item.suggestedOptions.join(' / ')}` : '';
      sections.push(
        `- (${item.priority}/${item.reason})${groupTag} session=${item.sessionId} (${item.sessionTitle}): ${item.title} — ${item.summary}${opts}`,
      );
    }
  }

  if (input.bufferEntries.length > 0) {
    sections.push('', '## 新增会话回合结论增量（每条已截断至 ≤2KB）');
    for (const entry of input.bufferEntries) {
      const groupTag = entry.groupTitle ? ` [${entry.groupTitle}]` : '';
      sections.push(
        `- session=${entry.sessionId}${groupTag} (${entry.sessionTitle}, turn=${entry.turnId}, at=${entry.eventAt}):\n  ${entry.excerpt.replace(/\n/g, '\n  ')}`,
      );
    }
  } else {
    sections.push('', '## 新增会话回合结论增量', '（本次无新增软事件结论，仅需复核确定性队列）');
  }

  sections.push(
    '',
    '## 输出契约',
    '请提炼精简结论，并在回复末尾输出一个 ```json 代码块（或直接调用 briefing_* MCP 工具）：',
    '```json',
    '{"items":[{"dedupeKey":"coord:<sessionId>:<topic>","sessionId":"<id>","priority":"urgent|review|failed|digest","reason":"coordinator_digest","title":"一句话标题","summary":"背景与建议","suggestedOptions":["方案 A","方案 B"],"recommendedAction":"推荐动作"}],"autoHandled":[{"sessionId":"<id>","action":"动作名","summary":"按哪条策略记忆自动推进的说明"}]}',
    '```',
  );

  return sections.join('\n');
}

export class BriefingDigestRunner {
  private readonly host: PierPluginServerHost;
  private readonly store: BriefingStoreLike;
  private readonly collector: BriefingCollector;
  private readonly digestTimeoutMs: number;
  private readonly inFlightByOwner = new Map<string, Promise<DigestRunResult>>();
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
    const key = `${ownerId}:${sessionId}`;
    const pending = this.pendingTurns.get(key);
    if (pending) {
      this.pendingTurns.delete(key);
      clearTimeout(pending.timer);
      pending.resolve(replyText);
      return;
    }
    // Even outside an explicit digest run (e.g. user chatted with coordinator),
    // persist any structured JSON digest block emitted by the coordinator.
    if (replyText) {
      const payload = parseCoordinatorDigestPayload(replyText);
      if (payload) {
        await this.persistCoordinatorPayload(ownerId, payload);
      }
    }
  }

  notifyCoordinatorTurnFailed(ownerId: string, sessionId: string, errorMessage?: string): void {
    const key = `${ownerId}:${sessionId}`;
    const pending = this.pendingTurns.get(key);
    if (!pending) return;
    this.pendingTurns.delete(key);
    clearTimeout(pending.timer);
    pending.reject(
      new PierError(
        'coordinator_turn_failed',
        errorMessage || '全局总控会话执行失败，请检查模型通道或重试。',
        502,
      ),
    );
  }

  async runDigest(
    ownerId: string,
    trigger: BriefingDigestTrigger,
    options?: { force?: boolean; request?: unknown },
  ): Promise<DigestRunResult> {
    const active = this.inFlightByOwner.get(ownerId);
    if (active) return active;
    const task = this.executeDigest(ownerId, trigger, options).finally(() => {
      this.inFlightByOwner.delete(ownerId);
    });
    this.inFlightByOwner.set(ownerId, task);
    return task;
  }

  private async executeDigest(
    ownerId: string,
    trigger: BriefingDigestTrigger,
    options?: { force?: boolean; request?: unknown },
  ): Promise<DigestRunResult> {
    const nowIso = new Date().toISOString();
    await this.store.wakeSnoozedItems(ownerId, nowIso);
    await this.collector.reconcileAttention(ownerId, options?.request);

    const config = await this.store.getConfig(ownerId);
    const prevState = await this.store.getDigestState(ownerId);
    const bufferEntries = await this.store.listUnconsumedBuffer(ownerId, 50);
    const openDeterministicItems = await this.store.listItems({
      ownerId,
      statuses: ['open'],
      source: 'deterministic',
      limit: 50,
    });

    if (config.deterministicOnly) {
      const saved = await this.store.saveDigestState({
        ...prevState,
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
      await this.maybeEmitDigestReadyNotification(ownerId, config, trigger);
      return {
        ok: true,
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
        trigger,
        deterministicOnly: false,
        consumedBufferCount: 0,
        persistedItemsCount: 0,
        autoHandledCount: 0,
        state: prevState,
      };
    }

    if (!config.coordinatorSessionId) {
      return this.recordDigestFailure(
        ownerId,
        prevState,
        trigger,
        bufferEntries.length,
        'coordinator_not_configured',
        '尚未绑定全局总控会话：请先绑定已有会话或一键创建总控会话，或切换为「仅确定性队列（0 模型）」模式。',
      );
    }

    const coordinatorSessionId = config.coordinatorSessionId;
    await this.store.saveDigestState({
      ...prevState,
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
        prevState,
        trigger,
        bufferEntries.length,
        'coordinator_unavailable',
        `全局总控会话不可用（${coordinatorSessionId}）：${msg}`,
      );
    }

    const memories = await this.store.listMemories(ownerId);
    const prompt = buildDigestPrompt({
      config,
      trigger,
      memories,
      openDeterministicItems,
      bufferEntries,
    });

    const requestId = `briefing-digest-${randomUUID()}`;
    const key = `${ownerId}:${coordinatorSessionId}`;
    let replyText = '';

    try {
      const waitReply = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingTurns.delete(key);
          reject(
            new PierError(
              'digest_timeout',
              `全局总控整理超时（超过 ${Math.round(this.digestTimeoutMs / 1000)} 秒未返回结果），请检查模型通道状态或重试。`,
              504,
            ),
          );
        }, this.digestTimeoutMs);
        timer.unref?.();
        this.pendingTurns.set(key, { resolve, reject, timer });
      });

      await this.host.sendSystemMessage(coordinatorSessionId, prompt, requestId);

      // Some synchronous / mock adapters complete immediately before returning from sendSystemMessage.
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
        err instanceof Error ? err.message : '全局总控整理失败，请检查模型通道或稍后重试。';
      return this.recordDigestFailure(
        ownerId,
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
      const persisted = await this.persistCoordinatorPayload(ownerId, payload);
      persistedItemsCount = persisted.itemsCount;
      autoHandledCount = persisted.auditsCount;
    }

    let consumedBufferCount = 0;
    if (bufferEntries.length > 0) {
      consumedBufferCount = await this.store.markBufferConsumed(
        ownerId,
        bufferEntries.map((b) => b.id),
        finishedIso,
      );
    }

    const remainingBuffer = await this.store.countUnconsumedBuffer(ownerId);
    const saved = await this.store.saveDigestState({
      ...prevState,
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

    await this.maybeEmitDigestReadyNotification(ownerId, config, trigger);

    return {
      ok: true,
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
    payload: CoordinatorDigestPayload,
  ): Promise<{ itemsCount: number; auditsCount: number }> {
    let topology: ReadonlyMap<string, SessionTopologyInfo> = new Map();
    if (this.host.readSessionTopology) {
      try {
        topology = await this.host.readSessionTopology();
      } catch {
        topology = new Map();
      }
    }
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
        reopenIfClosed: true,
      });
      itemsCount += 1;
    }

    let auditsCount = 0;
    for (const audit of payload.autoHandled ?? []) {
      await this.store.recordAudit({
        ownerId,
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
    prevState: BriefingDigestState,
    trigger: BriefingDigestTrigger,
    pendingBufferCount: number,
    errorCode: string,
    errorMessage: string,
  ): Promise<DigestRunResult> {
    const nowIso = new Date().toISOString();
    const saved = await this.store.saveDigestState({
      ...prevState,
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
      trigger,
      errorCode,
      consecutiveFailures: saved.consecutiveFailures,
    });
    return {
      ok: false,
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
    config: BriefingConfig,
    trigger: BriefingDigestTrigger,
  ): Promise<void> {
    if (!config.notifyDigestEnabled) return;
    if (trigger !== 'morning' && trigger !== 'evening' && trigger !== 'custom_cron') return;
    const counts = await this.store.countItems(ownerId);
    if (counts.urgent <= 0) return;

    const urgentItems = await this.store.listItems({
      ownerId,
      statuses: ['open'],
      priority: 'urgent',
      limit: 5,
    });
    // Emit metadata only (counts + short titles + trigger) — zero sensitive bodies.
    this.host.emitPluginEvent({
      type: 'briefing.digest_ready',
      ownerId,
      payload: {
        trigger,
        urgentCount: counts.urgent,
        reviewCount: counts.review,
        failedCount: counts.failed,
        actionableCount: counts.actionable,
        titles: urgentItems.map((item) => item.title.slice(0, 80)),
        generatedAt: new Date().toISOString(),
      },
    });
  }
}
