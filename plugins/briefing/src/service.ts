import { createHash, randomUUID } from 'node:crypto';
import { PierError, type AttentionItem, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { BriefingScheduleError, parseCronExpression, validateTimezone } from './cron-schedule.ts';
import {
  briefingLimits,
  briefingMemoryKeyPattern,
  DEFAULT_BRIEFING_PROMPT,
  type BriefingAuditRecord,
  type BriefingConfig,
  type BriefingConfigPatch,
  type BriefingItem,
  type BriefingItemStatus,
  type BriefingMemoryEntry,
  type BriefingPriority,
  type BriefingSource,
  type BriefingStatusSnapshot,
} from './model.ts';
import { BriefingCollector, DEFAULT_OWNER_ID } from './collector.ts';
import { BriefingDigestRunner, type DigestRunResult } from './digest-runner.ts';
import { BriefingScheduler } from './scheduler.ts';
import type { BriefingStoreLike, ListBriefingItemsQuery } from './store-schema.ts';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Guarantees a valid RFC 4122 UUID for Pier's `/api/sessions/:id/messages` endpoint
 * while remaining deterministic when callers supply a custom idempotency key.
 */
function normalizeUuidRequestId(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return randomUUID();
  if (UUID_PATTERN.test(trimmed)) return trimmed.toLowerCase();
  const hash = createHash('sha256').update(`pier:briefing:req:${trimmed}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface BriefingServiceOptions {
  digestTimeoutMs?: number;
}

export class BriefingService {
  readonly host: PierPluginServerHost;
  readonly store: BriefingStoreLike;
  readonly collector: BriefingCollector;
  readonly digestRunner: BriefingDigestRunner;
  readonly scheduler: BriefingScheduler;

  constructor(
    host: PierPluginServerHost,
    store: BriefingStoreLike,
    options: BriefingServiceOptions = {},
  ) {
    this.host = host;
    this.store = store;
    this.collector = new BriefingCollector(host, store, {
      onBufferAppended: (ownerId) => {
        void this.scheduler.notifyBufferAppended(ownerId);
        this.host.notifyWorkspaceChange();
      },
      onCoordinatorTurnCompleted: (ownerId, sessionId, turnId) => {
        void this.digestRunner.notifyCoordinatorTurnCompleted(ownerId, sessionId, turnId);
      },
      onCoordinatorTurnFailed: (ownerId, sessionId, errorMessage) => {
        this.digestRunner.notifyCoordinatorTurnFailed(ownerId, sessionId, errorMessage);
      },
      onQueueChanged: () => {
        this.host.notifyWorkspaceChange();
      },
    });
    this.digestRunner = new BriefingDigestRunner(host, store, this.collector, {
      digestTimeoutMs: options.digestTimeoutMs,
    });
    this.scheduler = new BriefingScheduler(store, {
      onTriggerDigest: async (ownerId, trigger) => {
        await this.digestRunner.runDigest(ownerId, trigger);
        this.host.notifyWorkspaceChange();
      },
      onError: (ownerId, error) => {
        this.host.log('warn', 'pier.briefing.scheduler_error', {
          ownerId,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
  }

  async start(): Promise<void> {
    this.collector.start();
    await this.scheduler.start();
    // Register read-only attention provider so host attention feed reflects open urgent/review/failed items
    // (explicitly excluding `digest` items so progress summaries never inflate red dots).
    this.host.registerAttentionProvider(async (ctx) => {
      const ownerId = ctx.principal?.role === 'user' ? ctx.principal.id : DEFAULT_OWNER_ID;
      await this.store.wakeSnoozedItems(ownerId, new Date().toISOString());
      const items = await this.store.listItems({
        ownerId,
        statuses: ['open'],
        limit: 100,
      });
      const filterSet = ctx.sessionIds ? new Set(ctx.sessionIds) : undefined;
      const result: AttentionItem[] = [];
      for (const item of items) {
        if (item.priority === 'digest') continue;
        if (item.source === 'deterministic') continue;
        if (filterSet && !filterSet.has(item.sessionId)) continue;
        result.push({
          id: `plugin:briefing:item:${item.id}`,
          source: 'briefing',
          reason: item.reason,
          severity: item.priority === 'urgent' || item.priority === 'failed' ? 'urgent' : 'info',
          title: item.title,
          summary: item.summary,
          sessionId: item.sessionId,
          resourceId: item.id,
          ...(item.groupId && { parentResourceId: item.groupId }),
          at: item.updatedAt,
          dismissible: true,
          metadata: {
            priority: item.priority,
            source: item.source,
            suggestedOptions: item.suggestedOptions,
          },
        });
      }
      return result;
    });
  }

  async close(): Promise<void> {
    this.scheduler.stop();
    this.collector.stop();
    this.digestRunner.close();
    await this.store.close();
  }

  resolveOwner(request: unknown): string {
    const principal = this.host.getRequestPrincipal(request);
    if (!principal) {
      throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
    }
    return principal.role === 'user' ? principal.id : DEFAULT_OWNER_ID;
  }

  async assertOwnerAccess(
    request: unknown,
    ownerId: string,
    action: 'read' | 'write',
  ): Promise<void> {
    const allowed = await this.host.authorizeResource(request, action, {
      type: 'briefing',
      id: ownerId,
      ...(ownerId !== DEFAULT_OWNER_ID && { ownerId }),
    });
    if (!allowed) {
      throw new PierError('forbidden', '无权访问该待办队列资源。', 403);
    }
  }

  async assertSessionAccess(
    request: unknown,
    action: 'read' | 'reply',
    sessionId: string,
  ): Promise<void> {
    const allowed = await this.host.authorizeSession(request, action, sessionId);
    if (!allowed) {
      throw new PierError('forbidden', `无权访问目标会话（${sessionId}）。`, 403);
    }
  }

  async getStatus(request: unknown): Promise<BriefingStatusSnapshot> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    await this.store.wakeSnoozedItems(ownerId, new Date().toISOString());
    const [config, digest, counts, pendingBufferCount] = await Promise.all([
      this.store.getConfig(ownerId),
      this.store.getDigestState(ownerId),
      this.store.countItems(ownerId),
      this.store.countUnconsumedBuffer(ownerId),
    ]);
    let coordinatorSession: BriefingStatusSnapshot['coordinatorSession'];
    if (config.coordinatorSessionId) {
      const visible = await this.host.listSessionsForRequest(request);
      const found = visible.sessions.find((s) => s.id === config.coordinatorSessionId);
      if (found) {
        coordinatorSession = {
          id: found.id,
          title: found.title || found.id,
          agent: found.agent,
          activityState: found.activity.state,
          available: !found.archived,
        };
      } else {
        coordinatorSession = {
          id: config.coordinatorSessionId,
          title: config.coordinatorSessionId,
          agent: 'unknown',
          activityState: 'unknown',
          available: false,
        };
      }
    }
    return {
      ownerId,
      counts,
      config,
      digest: { ...digest, pendingBufferCount },
      ...(coordinatorSession && { coordinatorSession }),
      defaultPromptTemplate: DEFAULT_BRIEFING_PROMPT,
    };
  }

  async listItems(
    request: unknown,
    query: Omit<ListBriefingItemsQuery, 'ownerId'>,
  ): Promise<BriefingItem[]> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    await this.store.wakeSnoozedItems(ownerId, new Date().toISOString());
    const visible = await this.host.listSessionsForRequest(request);
    const visibleMap = new Map(visible.sessions.map((s) => [s.id, s]));
    const principal = this.host.getRequestPrincipal(request);
    const items = await this.store.listItems({ ...query, ownerId });
    if (principal?.role === 'user') {
      return items.filter((item) => visibleMap.has(item.sessionId));
    }
    return items;
  }

  async replyToItem(
    request: unknown,
    id: string,
    text: string,
    requestId?: string,
  ): Promise<{ item: BriefingItem; receipt: Receipt; requestId: string }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const item = await this.store.getItem(ownerId, id);
    if (!item) {
      throw new PierError('not_found', '待办条目不存在。', 404);
    }
    await this.assertSessionAccess(request, 'reply', item.sessionId);

    const stableRequestId = normalizeUuidRequestId(requestId);
    const subject = this.host.captureSubject(request);
    let receipt: Receipt;
    if (subject) {
      receipt = await this.host.requestAs<Receipt>(subject, {
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(item.sessionId)}/messages`,
        origin: 'human',
        payload: { text, requestId: stableRequestId },
      });
    } else {
      receipt = await this.host.sendSystemMessage(item.sessionId, text, stableRequestId);
    }

    const nowIso = new Date().toISOString();
    const updated =
      (await this.store.updateItemStatus(ownerId, item.id, {
        status: 'resolved',
        snoozedUntil: null,
        resolvedAt: nowIso,
        resolvedBy: 'inline_reply',
        lastRequestId: stableRequestId,
      })) ?? item;

    this.host.notifyWorkspaceChange();
    return { item: updated, receipt, requestId: stableRequestId };
  }

  async resolveItem(request: unknown, id: string, note?: string): Promise<BriefingItem> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const existing = await this.store.getItem(ownerId, id);
    if (!existing) throw new PierError('not_found', '待办条目不存在。', 404);
    const updated = await this.store.updateItemStatus(ownerId, id, {
      status: 'resolved',
      snoozedUntil: null,
      resolvedAt: new Date().toISOString(),
      resolvedBy: note?.trim() ? `manual:${note.trim().slice(0, 80)}` : 'manual',
    });
    if (!updated) throw new PierError('not_found', '待办条目不存在。', 404);
    this.host.notifyWorkspaceChange();
    return updated;
  }

  async snoozeItem(
    request: unknown,
    id: string,
    input: { minutes?: number; until?: string },
  ): Promise<BriefingItem> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const existing = await this.store.getItem(ownerId, id);
    if (!existing) throw new PierError('not_found', '待办条目不存在。', 404);
    const untilIso = input.until
      ? new Date(input.until).toISOString()
      : new Date(Date.now() + (input.minutes ?? 30) * 60_000).toISOString();
    const updated = await this.store.updateItemStatus(ownerId, id, {
      status: 'snoozed',
      snoozedUntil: untilIso,
      resolvedAt: null,
      resolvedBy: null,
    });
    if (!updated) throw new PierError('not_found', '待办条目不存在。', 404);
    this.host.notifyWorkspaceChange();
    return updated;
  }

  async dismissItem(request: unknown, id: string): Promise<BriefingItem> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const existing = await this.store.getItem(ownerId, id);
    if (!existing) throw new PierError('not_found', '待办条目不存在。', 404);
    const updated = await this.store.updateItemStatus(ownerId, id, {
      status: 'dismissed',
      snoozedUntil: null,
      resolvedAt: new Date().toISOString(),
      resolvedBy: 'dismissed',
    });
    if (!updated) throw new PierError('not_found', '待办条目不存在。', 404);
    this.host.notifyWorkspaceChange();
    return updated;
  }

  async upsertCoordinatorItem(
    request: unknown,
    input: {
      dedupeKey: string;
      sessionId: string;
      sessionTitle?: string;
      groupId?: string;
      groupTitle?: string;
      priority: BriefingPriority;
      reason: string;
      title: string;
      summary: string;
      suggestedOptions?: string[];
      recommendedAction?: string;
    },
  ): Promise<BriefingItem> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    await this.assertSessionAccess(request, 'read', input.sessionId);
    const visible = await this.host.listSessionsForRequest(request);
    const session = visible.sessions.find((s) => s.id === input.sessionId);
    const topo = this.host.readSessionTopology
      ? (await this.host.readSessionTopology()).get(input.sessionId)
      : undefined;
    const item = await this.store.upsertItem({
      ownerId,
      dedupeKey: input.dedupeKey,
      sessionId: input.sessionId,
      sessionTitle: input.sessionTitle || session?.title || input.sessionId,
      groupId: input.groupId ?? topo?.groupId,
      groupTitle: input.groupTitle ?? topo?.groupTitle,
      source: 'coordinator',
      priority: input.priority,
      reason: input.reason,
      title: input.title.slice(0, briefingLimits.titleMaxChars),
      summary: input.summary.slice(0, briefingLimits.summaryMaxChars),
      suggestedOptions: input.suggestedOptions ?? [],
      ...(input.recommendedAction && { recommendedAction: input.recommendedAction }),
      reopenIfClosed: true,
    });
    this.host.notifyWorkspaceChange();
    return item;
  }

  async triggerDigest(request: unknown, force = true): Promise<DigestRunResult> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    this.scheduler.cancelDebounce(ownerId);
    const result = await this.digestRunner.runDigest(ownerId, 'manual', { force, request });
    this.host.notifyWorkspaceChange();
    return result;
  }

  async sendCoordinatorChat(
    request: unknown,
    text: string,
    requestId?: string,
  ): Promise<{ sessionId: string; receipt: Receipt; requestId: string }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const config = await this.store.getConfig(ownerId);
    if (!config.coordinatorSessionId) {
      throw new PierError(
        'coordinator_not_configured',
        '尚未绑定全局总控会话，请先绑定或新建全局总控会话。',
        409,
      );
    }
    await this.assertSessionAccess(request, 'reply', config.coordinatorSessionId);
    const stableRequestId = normalizeUuidRequestId(requestId);
    const subject = this.host.captureSubject(request);
    const receipt = subject
      ? await this.host.requestAs<Receipt>(subject, {
          method: 'POST',
          url: `/api/sessions/${encodeURIComponent(config.coordinatorSessionId)}/messages`,
          origin: 'human',
          payload: { text, requestId: stableRequestId },
        })
      : await this.host.sendSystemMessage(config.coordinatorSessionId, text, stableRequestId);
    return { sessionId: config.coordinatorSessionId, receipt, requestId: stableRequestId };
  }

  async createCoordinatorSession(
    request: unknown,
    input: { agent: string; cwd: string; deviceId?: string; initialText?: string },
  ): Promise<{ config: BriefingConfig; receipt: Receipt; sessionId: string }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const currentConfig = await this.store.getConfig(ownerId);
    const requestId = randomUUID();
    const introText =
      input.initialText?.trim() ||
      `${currentConfig.defaultPrompt}\n\n你已被绑定为当前工作区的「全局总控会话」。请先简短确认就绪，后续我会通过增量整理或快捷批示向你下发任务。`;
    const receipt = await this.host.createSession({
      agent: input.agent,
      cwd: input.cwd,
      ...(input.deviceId && { deviceId: input.deviceId }),
      text: introText,
      requestId,
      pierMcp: 'read-write',
      request,
    });
    const sessionId = receipt.sessionId;
    if (!sessionId) {
      throw new PierError('coordinator_create_failed', '创建全局总控会话未返回会话 ID。', 502);
    }
    const updatedConfig = await this.store.saveConfig({
      ...currentConfig,
      coordinatorSessionId: sessionId,
      updatedAt: new Date().toISOString(),
    });
    await this.scheduler.rescheduleOwner(ownerId);
    this.host.notifyWorkspaceChange();
    return { config: updatedConfig, receipt, sessionId };
  }

  async getConfig(
    request: unknown,
  ): Promise<{ config: BriefingConfig; defaultPromptTemplate: string }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    const config = await this.store.getConfig(ownerId);
    return { config, defaultPromptTemplate: DEFAULT_BRIEFING_PROMPT };
  }

  async updateConfig(request: unknown, patch: BriefingConfigPatch): Promise<BriefingConfig> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const prev = await this.store.getConfig(ownerId);

    if (patch.coordinatorSessionId && patch.coordinatorSessionId.trim()) {
      await this.assertSessionAccess(request, 'reply', patch.coordinatorSessionId.trim());
    }

    let timezone = prev.timezone;
    if (patch.timezone !== undefined) {
      try {
        timezone = validateTimezone(patch.timezone);
      } catch (err) {
        throw new PierError(
          'invalid_timezone',
          err instanceof BriefingScheduleError ? err.message : '无效时区。',
          400,
        );
      }
    }

    let customCron = prev.customCron;
    if (patch.customCron !== undefined) {
      const cleaned = patch.customCron?.trim() || undefined;
      if (cleaned) {
        try {
          customCron = parseCronExpression(cleaned).normalized;
        } catch (err) {
          throw new PierError(
            'invalid_cron_expression',
            err instanceof BriefingScheduleError ? err.message : '无效的 5 段 Cron 表达式。',
            400,
          );
        }
      } else {
        customCron = undefined;
      }
    }

    const next: BriefingConfig = {
      ...prev,
      ...(patch.coordinatorSessionId !== undefined && {
        coordinatorSessionId: patch.coordinatorSessionId?.trim() || undefined,
      }),
      ...(patch.deterministicOnly !== undefined && {
        deterministicOnly: patch.deterministicOnly,
      }),
      ...(patch.debounceSeconds !== undefined && { debounceSeconds: patch.debounceSeconds }),
      ...(patch.morningEnabled !== undefined && { morningEnabled: patch.morningEnabled }),
      ...(patch.morningTime !== undefined && { morningTime: patch.morningTime }),
      ...(patch.eveningEnabled !== undefined && { eveningEnabled: patch.eveningEnabled }),
      ...(patch.eveningTime !== undefined && { eveningTime: patch.eveningTime }),
      customCron,
      timezone,
      ...(patch.notifyDigestEnabled !== undefined && {
        notifyDigestEnabled: patch.notifyDigestEnabled,
      }),
      defaultPrompt: patch.resetPrompt
        ? DEFAULT_BRIEFING_PROMPT
        : (patch.defaultPrompt ?? prev.defaultPrompt),
      updatedAt: new Date().toISOString(),
    };

    const saved = await this.store.saveConfig(next);
    if (saved.deterministicOnly) {
      this.scheduler.cancelDebounce(ownerId);
    }
    await this.scheduler.rescheduleOwner(ownerId);
    this.host.notifyWorkspaceChange();
    return saved;
  }

  async listMemories(request: unknown): Promise<BriefingMemoryEntry[]> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    return this.store.listMemories(ownerId);
  }

  async upsertMemory(
    request: unknown,
    key: string,
    input: { title: string; content: string; updatedBy?: string },
  ): Promise<BriefingMemoryEntry> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    if (!briefingMemoryKeyPattern.test(key)) {
      throw new PierError(
        'invalid_request',
        '策略记忆 key 仅允许小写字母、数字及 ._-，长度 1-64。',
        400,
      );
    }
    return this.store.upsertMemory({
      ownerId,
      key,
      title: input.title,
      content: input.content,
      updatedBy: input.updatedBy || ownerId,
    });
  }

  async deleteMemory(request: unknown, key: string): Promise<{ deleted: boolean }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    return { deleted: await this.store.deleteMemory(ownerId, key) };
  }

  async listAudits(request: unknown, limit = 50): Promise<BriefingAuditRecord[]> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    return this.store.listAudits(ownerId, limit);
  }

  async recordAudit(
    request: unknown,
    input: {
      sessionId?: string;
      sessionTitle?: string;
      action: string;
      summary: string;
      requestId?: string;
    },
  ): Promise<BriefingAuditRecord> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    if (input.sessionId) {
      await this.assertSessionAccess(request, 'read', input.sessionId);
    }
    return this.store.recordAudit({
      ownerId,
      ...input,
    });
  }
}

export type { BriefingItemStatus, BriefingPriority, BriefingSource };
