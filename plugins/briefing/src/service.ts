import { PierError, type AttentionItem, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  coordinatorToBriefingConfig,
  createDefaultBriefingConfig,
  DEFAULT_BRIEFING_PROMPT,
  type BriefingAuditRecord,
  type BriefingConfig,
  type BriefingConfigPatch,
  type BriefingCoordinator,
  type BriefingCoordinatorCreateInput,
  type BriefingCoordinatorPatch,
  type BriefingItem,
  type BriefingItemStatus,
  type BriefingMemoryEntry,
  type BriefingOnboardingHint,
  type BriefingPriority,
  type BriefingSource,
  type BriefingStatusSnapshot,
} from './model.ts';
import { BriefingCollector, DEFAULT_OWNER_ID } from './collector.ts';
import { BriefingDigestRunner, type DigestRunResult } from './digest-runner.ts';
import { BriefingScheduler } from './scheduler.ts';
import {
  applyCoordinatorPatch,
  buildBriefingStatusSnapshot,
  createCoordinatorRecord,
  createCoordinatorSessionForInstance,
  resolveCoordinatorForRequest,
  sendCoordinatorChatMessage,
} from './service-coordinators.ts';
import {
  deleteScopedMemory,
  listScopedAudits,
  listScopedBriefingItems,
  listScopedMemories,
  recordScopedAudit,
  replyToBriefingItem,
  upsertScopedCoordinatorItem,
  upsertScopedMemory,
  type ItemServiceDeps,
} from './service-items.ts';
import type { BriefingStoreLike, ListBriefingItemsQuery } from './store-schema.ts';

export interface BriefingServiceOptions {
  digestTimeoutMs?: number;
  onboardingBacklogMs?: number;
  now?: () => number;
}

export class BriefingService {
  readonly host: PierPluginServerHost;
  readonly store: BriefingStoreLike;
  readonly collector: BriefingCollector;
  readonly digestRunner: BriefingDigestRunner;
  readonly scheduler: BriefingScheduler;
  private readonly onboardingBacklogMs?: number;
  private readonly now: () => number;

  constructor(
    host: PierPluginServerHost,
    store: BriefingStoreLike,
    options: BriefingServiceOptions = {},
  ) {
    this.host = host;
    this.store = store;
    this.onboardingBacklogMs = options.onboardingBacklogMs;
    this.now = options.now ?? (() => Date.now());
    this.collector = new BriefingCollector(host, store, {
      onBufferAppended: (ownerId, coordinatorId) => {
        void this.scheduler.notifyBufferAppended(ownerId, coordinatorId);
        this.host.notifyWorkspaceChange();
      },
      onCoordinatorTurnCompleted: (ownerId, coordinatorId, sessionId, turnId) => {
        void this.digestRunner.notifyCoordinatorTurnCompleted(
          ownerId,
          coordinatorId,
          sessionId,
          turnId,
        );
      },
      onCoordinatorTurnFailed: (ownerId, coordinatorId, sessionId, errorMessage) => {
        this.digestRunner.notifyCoordinatorTurnFailed(
          ownerId,
          coordinatorId,
          sessionId,
          errorMessage,
        );
      },
      onQueueChanged: () => {
        this.host.notifyWorkspaceChange();
      },
    });
    this.digestRunner = new BriefingDigestRunner(host, store, this.collector, {
      digestTimeoutMs: options.digestTimeoutMs,
    });
    this.scheduler = new BriefingScheduler(store, {
      onTriggerDigest: async (ownerId, coordinatorId, trigger) => {
        await this.digestRunner.runDigest(ownerId, coordinatorId, trigger);
        this.host.notifyWorkspaceChange();
      },
      onError: (ownerId, coordinatorId, error) => {
        this.host.log('warn', 'pier.briefing.scheduler_error', {
          ownerId,
          coordinatorId,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
  }

  private itemDeps(): ItemServiceDeps {
    return {
      host: this.host,
      store: this.store,
      readTopologySafe: () => this.readTopologySafe(),
      assertSessionAccess: (req, action, sessionId) =>
        this.assertSessionAccess(req, action, sessionId),
    };
  }

  async start(): Promise<void> {
    this.collector.start();
    await this.scheduler.start();
    this.host.registerAttentionProvider(async (ctx) => {
      const ownerId = ctx.principal?.role === 'user' ? ctx.principal.id : DEFAULT_OWNER_ID;
      await this.store.wakeSnoozedItems(ownerId, new Date().toISOString());
      const items = await this.store.listItems({ ownerId, statuses: ['open'], limit: 100 });
      const filterSet = ctx.sessionIds ? new Set(ctx.sessionIds) : undefined;
      const result: AttentionItem[] = [];
      for (const item of items) {
        if (item.priority === 'digest' || item.source === 'deterministic') continue;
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
            coordinatorId: item.coordinatorId,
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

  private async readTopologySafe(): Promise<ReadonlyMap<string, SessionTopologyInfo>> {
    if (!this.host.readSessionTopology) return new Map();
    try {
      return await this.host.readSessionTopology();
    } catch {
      return new Map();
    }
  }

  async getStatus(request: unknown, coordinatorId?: string): Promise<BriefingStatusSnapshot> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    return buildBriefingStatusSnapshot({
      host: this.host,
      store: this.store,
      request,
      ownerId,
      coordinatorId,
      topology: await this.readTopologySafe(),
      nowMs: this.now(),
      onboardingBacklogMs: this.onboardingBacklogMs,
    });
  }

  async listCoordinators(request: unknown): Promise<{ coordinators: BriefingCoordinator[] }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    return { coordinators: await this.store.listCoordinators(ownerId) };
  }

  async getCoordinator(
    request: unknown,
    id: string,
  ): Promise<{ coordinator: BriefingCoordinator }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    const coordinator = await this.store.getCoordinator(ownerId, id);
    if (!coordinator) throw new PierError('not_found', `总控实例不存在（${id}）。`, 404);
    return { coordinator };
  }

  async createCoordinator(
    request: unknown,
    input: BriefingCoordinatorCreateInput,
  ): Promise<{ coordinator: BriefingCoordinator }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const coordinator = await createCoordinatorRecord({
      store: this.store,
      scheduler: this.scheduler,
      host: this.host,
      ownerId,
      data: input,
      assertSessionAccess: (sessionId) => this.assertSessionAccess(request, 'reply', sessionId),
    });
    return { coordinator };
  }

  async updateCoordinator(
    request: unknown,
    id: string,
    patch: BriefingCoordinatorPatch,
  ): Promise<{ coordinator: BriefingCoordinator }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const prev = await this.store.getCoordinator(ownerId, id);
    if (!prev) throw new PierError('not_found', `总控实例不存在（${id}）。`, 404);

    const next = await applyCoordinatorPatch({
      base: prev,
      patch,
      assertSessionAccess: (sessionId) => this.assertSessionAccess(request, 'reply', sessionId),
    });
    const saved = await this.store.saveCoordinator(next);

    const prefs = await this.store.getOwnerPrefs(ownerId);
    if (patch.setAsDefault || (saved.enabled && !prefs.overviewEnabled)) {
      await this.store.saveOwnerPrefs({
        ...prefs,
        ...(saved.enabled && { overviewEnabled: true }),
        ...(patch.setAsDefault && { defaultCoordinatorId: saved.id }),
        updatedAt: new Date().toISOString(),
      });
    }
    if (!saved.enabled || saved.deterministicOnly) this.scheduler.cancelDebounce(saved.id);
    await this.scheduler.rescheduleCoordinator(ownerId, saved.id);
    this.host.notifyWorkspaceChange();
    return { coordinator: saved };
  }

  async deleteCoordinator(request: unknown, id: string): Promise<{ deleted: boolean }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const deleted = await this.store.deleteCoordinator(ownerId, id);
    if (!deleted) throw new PierError('not_found', `总控实例不存在（${id}）。`, 404);
    this.scheduler.removeCoordinator(id);
    const remaining = await this.store.listCoordinators(ownerId);
    const prefs = await this.store.getOwnerPrefs(ownerId);
    if (!prefs.defaultCoordinatorId && remaining[0]) {
      await this.store.saveOwnerPrefs({
        ...prefs,
        defaultCoordinatorId: remaining[0].id,
        updatedAt: new Date().toISOString(),
      });
    }
    this.host.notifyWorkspaceChange();
    return { deleted: true };
  }

  private async updateOwnerPrefs(
    request: unknown,
    mutate: (
      prefs: Awaited<ReturnType<BriefingStoreLike['getOwnerPrefs']>>,
      nowIso: string,
    ) => {
      overviewEnabled?: boolean;
      hintDismissedAt?: string | undefined;
    },
  ): Promise<void> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const nowIso = new Date(this.now()).toISOString();
    const prefs = await this.store.getOwnerPrefs(ownerId);
    await this.store.saveOwnerPrefs({ ...prefs, ...mutate(prefs, nowIso), updatedAt: nowIso });
    this.host.notifyWorkspaceChange();
  }

  async dismissOnboardingHint(
    request: unknown,
  ): Promise<{ onboardingHint: BriefingOnboardingHint }> {
    await this.updateOwnerPrefs(request, (prefs, nowIso) => ({
      hintDismissedAt: prefs.hintDismissedAt ?? nowIso,
    }));
    return { onboardingHint: (await this.getStatus(request)).onboardingHint };
  }

  async activateOverview(request: unknown): Promise<BriefingStatusSnapshot> {
    return this.setOverviewVisibility(request, true);
  }

  async setOverviewVisibility(request: unknown, enabled: boolean): Promise<BriefingStatusSnapshot> {
    await this.updateOwnerPrefs(request, () => ({ overviewEnabled: enabled }));
    return this.getStatus(request);
  }

  async resetOnboardingHint(request: unknown): Promise<{ onboardingHint: BriefingOnboardingHint }> {
    await this.updateOwnerPrefs(request, () => ({ hintDismissedAt: undefined }));
    return { onboardingHint: (await this.getStatus(request)).onboardingHint };
  }

  async listItems(
    request: unknown,
    query: Omit<ListBriefingItemsQuery, 'ownerId' | 'coordinatorIds'>,
  ): Promise<BriefingItem[]> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    return listScopedBriefingItems(this.itemDeps(), request, ownerId, query);
  }

  async replyToItem(
    request: unknown,
    id: string,
    text: string,
    requestId?: string,
  ): Promise<{ item: BriefingItem; receipt: Receipt; requestId: string }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    return replyToBriefingItem(this.itemDeps(), request, ownerId, id, text, requestId);
  }

  async resolveItem(request: unknown, id: string, note?: string): Promise<BriefingItem> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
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
    input: Parameters<typeof upsertScopedCoordinatorItem>[3],
  ): Promise<BriefingItem> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    return upsertScopedCoordinatorItem(this.itemDeps(), request, ownerId, input);
  }

  async triggerDigest(
    request: unknown,
    options?: { force?: boolean; coordinatorId?: string },
  ): Promise<DigestRunResult> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const coord = await resolveCoordinatorForRequest({
      host: this.host,
      store: this.store,
      request,
      ownerId,
      explicitCoordinatorId: options?.coordinatorId,
    });
    if (!coord) {
      const result = await this.digestRunner.runDeterministicRefresh(ownerId, request);
      this.host.notifyWorkspaceChange();
      return result;
    }
    this.scheduler.cancelDebounce(coord.id);
    const result = await this.digestRunner.runDigest(ownerId, coord.id, 'manual', {
      force: options?.force ?? true,
      request,
    });
    this.host.notifyWorkspaceChange();
    return result;
  }

  async sendCoordinatorChat(
    request: unknown,
    text: string,
    options?: { requestId?: string; coordinatorId?: string },
  ): Promise<{ coordinatorId: string; sessionId: string; receipt: Receipt; requestId: string }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    return sendCoordinatorChatMessage({
      host: this.host,
      store: this.store,
      request,
      ownerId,
      text,
      requestId: options?.requestId,
      coordinatorId: options?.coordinatorId,
      assertSessionAccess: (sessionId) => this.assertSessionAccess(request, 'reply', sessionId),
    });
  }

  async createCoordinatorSession(
    request: unknown,
    input: {
      coordinatorId?: string;
      agent: string;
      cwd: string;
      deviceId?: string;
      initialText?: string;
    },
  ): Promise<{
    coordinator: BriefingCoordinator;
    config: BriefingConfig;
    receipt: Receipt;
    sessionId: string;
  }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    return createCoordinatorSessionForInstance({
      host: this.host,
      store: this.store,
      scheduler: this.scheduler,
      request,
      ownerId,
      ...input,
      assertSessionAccess: (sessionId) => this.assertSessionAccess(request, 'reply', sessionId),
    });
  }

  async getConfig(
    request: unknown,
    coordinatorId?: string,
  ): Promise<{ config: BriefingConfig; defaultPromptTemplate: string }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    const coord = await resolveCoordinatorForRequest({
      host: this.host,
      store: this.store,
      request,
      ownerId,
      explicitCoordinatorId: coordinatorId,
    });
    const config = coord
      ? coordinatorToBriefingConfig(coord)
      : createDefaultBriefingConfig(ownerId, new Date().toISOString(), { deterministicOnly: true });
    return { config, defaultPromptTemplate: DEFAULT_BRIEFING_PROMPT };
  }

  async updateConfig(request: unknown, patch: BriefingConfigPatch): Promise<BriefingConfig> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    const coord = await resolveCoordinatorForRequest({
      host: this.host,
      store: this.store,
      request,
      ownerId,
      explicitCoordinatorId: patch.coordinatorId,
    });
    const { coordinatorId: _ignored, ...rest } = patch;
    if (!coord) {
      const created = await createCoordinatorRecord({
        store: this.store,
        scheduler: this.scheduler,
        host: this.host,
        ownerId,
        data: { name: '全局总控', scope: { kind: 'all' }, enabled: true, ...rest },
        assertSessionAccess: (sessionId) => this.assertSessionAccess(request, 'reply', sessionId),
      });
      return coordinatorToBriefingConfig(created);
    }
    const { coordinator } = await this.updateCoordinator(request, coord.id, rest);
    return coordinatorToBriefingConfig(coordinator);
  }

  async listMemories(request: unknown, coordinatorId?: string): Promise<BriefingMemoryEntry[]> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    return listScopedMemories(this.itemDeps(), request, ownerId, coordinatorId);
  }

  async upsertMemory(
    request: unknown,
    key: string,
    input: { coordinatorId?: string; title: string; content: string; updatedBy?: string },
  ): Promise<BriefingMemoryEntry> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    return upsertScopedMemory(this.itemDeps(), request, ownerId, key, input);
  }

  async deleteMemory(
    request: unknown,
    key: string,
    coordinatorId?: string,
  ): Promise<{ deleted: boolean }> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    return deleteScopedMemory(this.itemDeps(), request, ownerId, key, coordinatorId);
  }

  async listAudits(
    request: unknown,
    limit = 50,
    coordinatorId?: string,
  ): Promise<BriefingAuditRecord[]> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'read');
    return listScopedAudits(this.itemDeps(), request, ownerId, limit, coordinatorId);
  }

  async recordAudit(
    request: unknown,
    input: {
      coordinatorId?: string;
      sessionId?: string;
      sessionTitle?: string;
      action: string;
      summary: string;
      requestId?: string;
    },
  ): Promise<BriefingAuditRecord> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, 'write');
    return recordScopedAudit(this.itemDeps(), request, ownerId, input);
  }
}

export type { BriefingItemStatus, BriefingPriority, BriefingSource };
