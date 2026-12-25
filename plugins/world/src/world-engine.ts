import type { AttentionItem, PierEvent } from '@ai-pier/core';
import type {
  HumanSendLifecycleEvent,
  PierPluginServerHost,
  PluginPrincipal,
  SessionCreatedInfo,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import { resolveWorldCapabilities } from './capabilities.ts';
import { markSessionsReadBatched, readSessionReadCursorsBatched } from './read-cursors.ts';
import {
  WORLD_ACHIEVEMENTS,
  WORLD_MAX_TRACKED_QUEUES,
  computeLevelInfo,
  type WorldAttentionPin,
  type WorldDeviceBeacon,
  type WorldLayoutPut,
  type WorldPluginOptions,
  type WorldPreferencesPatch,
  type WorldSnapshot,
} from './model.ts';
import type { WorldStore } from './store-sqlite.ts';
import { buildWorldBuildings } from './world-builder.ts';

interface CachedSnapshot {
  revision: number;
  expiresAt: number;
  snapshot: WorldSnapshot;
}

const DEFAULT_CACHE_MS = 1200;

function ownerFromPrincipal(principal?: PluginPrincipal): string {
  if (!principal || principal.role === 'admin') return 'default';
  return principal.id;
}

function readCursorPrincipal(principal?: PluginPrincipal): string | undefined {
  if (!principal || principal.role === 'admin') return undefined;
  return principal.id;
}

function ownerFromEvent(event: PierEvent): string {
  const clean = event.ownerId?.trim();
  return clean && clean.length > 0 ? clean : 'default';
}

export class WorldEngine {
  private readonly store: WorldStore;
  private readonly host: PierPluginServerHost;
  private readonly cacheTtlMs: number;
  private readonly queueCounts = new Map<string, number>();
  private readonly runningSessions = new Set<string>();
  private readonly activeTools = new Map<string, string>();
  private readonly sessionMeta = new Map<
    string,
    { groupKey: string; buildingTitle: string; workerTitle: string; focusText?: string }
  >();
  private readonly sessionOwners = new Map<string, string>();
  private readonly snapshotCache = new Map<string, CachedSnapshot>();
  private revision = 1;

  constructor(store: WorldStore, host: PierPluginServerHost, options: WorldPluginOptions = {}) {
    this.store = store;
    this.host = host;
    this.cacheTtlMs = Math.max(200, Math.min(10_000, options.snapshotCacheMs ?? DEFAULT_CACHE_MS));
  }

  private rememberSessionOwner(sessionId: string, ownerId: string): void {
    if (!sessionId || !ownerId || ownerId === 'default') return;
    if (!this.sessionOwners.has(sessionId) && this.sessionOwners.size >= 4000) {
      const oldest = this.sessionOwners.keys().next().value;
      if (oldest) this.sessionOwners.delete(oldest);
    }
    this.sessionOwners.set(sessionId, ownerId);
  }

  /**
   * Resolves the real principal owner for lifecycle hooks (`HumanSendLifecycleEvent` /
   * `SessionCreatedInfo`) which do not carry `principalId` directly: checks observed
   * session ownership (and fork lineage) first so non-admin user activity never leaks
   * into the admin `'default'` bucket, falling back to `'default'` only for admin or
   * unattributed single-user sessions.
   */
  private resolveLifecycleOwner(
    sessionId: string,
    sourceSessionId?: string,
  ): { ownerId: string; principalId: string | undefined } {
    const known =
      this.sessionOwners.get(sessionId) ??
      (sourceSessionId ? this.sessionOwners.get(sourceSessionId) : undefined);
    if (known && known !== 'default') {
      return { ownerId: known, principalId: known };
    }
    return { ownerId: 'default', principalId: undefined };
  }

  private bumpRevision(ownerId?: string): void {
    this.revision += 1;
    if (ownerId) this.snapshotCache.delete(ownerId);
    else this.snapshotCache.clear();
  }

  private setQueuedCount(sessionId: string, nextCount: number): void {
    if (nextCount <= 0) {
      this.queueCounts.delete(sessionId);
      return;
    }
    if (!this.queueCounts.has(sessionId) && this.queueCounts.size >= WORLD_MAX_TRACKED_QUEUES) {
      const oldestKey = this.queueCounts.keys().next().value;
      if (oldestKey) this.queueCounts.delete(oldestKey);
    }
    this.queueCounts.set(sessionId, Math.min(20, nextCount));
  }

  private maybeUnlockAchievement(ownerId: string, achievementId: string): void {
    const unlocked = this.store.unlockAchievement(ownerId, achievementId);
    if (!unlocked) return;
    const def = WORLD_ACHIEVEMENTS.find((a) => a.id === achievementId);
    if (!def) return;
    this.store.recordProgress({
      ownerId,
      xpDelta: def.xpReward,
      creditsDelta: Math.round(def.xpReward / 2),
    });
    this.store.appendFeed({
      ownerId,
      kind: 'achievement_unlocked',
      xpDelta: def.xpReward,
      creditsDelta: Math.round(def.xpReward / 2),
      labelCyberZh: `解锁成就 · ${def.cyberTitleZh}`,
      labelCyberEn: `Achievement · ${def.cyberTitleEn}`,
      labelFarmZh: `解锁徽章 · ${def.farmTitleZh}`,
      labelFarmEn: `Badge · ${def.farmTitleEn}`,
    });
  }

  private evaluateMilestoneAchievements(ownerId: string, activeWorkers = 0): void {
    const profile = this.store.getProfile(ownerId);
    if (profile.completedTurns >= 1) this.maybeUnlockAchievement(ownerId, 'first-spark');
    if (profile.completedTurns >= 10) this.maybeUnlockAchievement(ownerId, 'ten-deliveries');
    if (profile.resolvedApprovals >= 3) this.maybeUnlockAchievement(ownerId, 'approval-hero');
    if (profile.sessionsCreated >= 5) this.maybeUnlockAchievement(ownerId, 'builder-5');
    if (activeWorkers >= 3) this.maybeUnlockAchievement(ownerId, 'multi-crew');
    const level = computeLevelInfo(this.store.getProfile(ownerId).xp);
    if (level.level >= 5) this.maybeUnlockAchievement(ownerId, 'level-5');
  }

  handleEvent(event: PierEvent): void {
    const ownerId = ownerFromEvent(event);
    if (ownerId !== 'default' && event.sessionId) {
      this.rememberSessionOwner(event.sessionId, ownerId);
    }
    const beforeLevel = computeLevelInfo(this.store.getProfile(ownerId).xp).level;

    if (event.type === 'tool.started' || event.type === 'tool.updated') {
      const toolName = event.tool?.name?.trim();
      if (toolName) {
        if (!this.activeTools.has(event.sessionId) && this.activeTools.size >= 500) {
          const oldest = this.activeTools.keys().next().value;
          if (oldest) this.activeTools.delete(oldest);
        }
        this.activeTools.set(event.sessionId, toolName);
        this.bumpRevision();
      }
      return;
    }

    if (event.type === 'session.read_cursors.updated') {
      this.bumpRevision();
      return;
    }

    if (event.type === 'turn.completed') {
      this.runningSessions.delete(event.sessionId);
      const lastTool = this.activeTools.get(event.sessionId);
      this.activeTools.delete(event.sessionId);
      this.store.markSessionCompleted(ownerId, event.sessionId, event.observedAt);
      const currentQ = this.queueCounts.get(event.sessionId) ?? 0;
      if (currentQ > 0) this.setQueuedCount(event.sessionId, currentQ - 1);
      const meta = this.sessionMeta.get(event.sessionId);
      if (meta) {
        this.store.recordBuildingGrowth({
          ownerId,
          groupKey: meta.groupKey,
          xpDelta: 25,
          completedTurnsDelta: 1,
        });
        this.store.appendDelivery({
          ownerId,
          buildingKey: meta.groupKey,
          buildingTitle: meta.buildingTitle,
          sessionId: event.sessionId,
          workerTitle: meta.workerTitle,
          kind: 'turn_completed',
          summary: meta.focusText || (lastTool ? `Completed via ${lastTool}` : 'Turn delivered'),
          at: event.observedAt,
        });
      }
      this.store.recordProgress({
        ownerId,
        xpDelta: 25,
        creditsDelta: 15,
        completedTurnsDelta: 1,
      });
      this.store.appendFeed({
        ownerId,
        kind: 'turn_completed',
        sessionId: event.sessionId,
        xpDelta: 25,
        creditsDelta: 15,
        labelCyberZh: '+25 XP · 模块交付',
        labelCyberEn: '+25 XP · Build Shipped',
        labelFarmZh: '+15 金币 · 精品出杯',
        labelFarmEn: '+15 Coins · Fresh Brew',
      });
      this.evaluateMilestoneAchievements(ownerId);
    } else if (event.type === 'approval.resolved') {
      const meta = this.sessionMeta.get(event.sessionId);
      if (meta) {
        this.store.recordBuildingGrowth({
          ownerId,
          groupKey: meta.groupKey,
          xpDelta: 40,
          resolvedApprovalsDelta: 1,
        });
        this.store.appendDelivery({
          ownerId,
          buildingKey: meta.groupKey,
          buildingTitle: meta.buildingTitle,
          sessionId: event.sessionId,
          workerTitle: meta.workerTitle,
          kind: 'approval_resolved',
          summary: meta.focusText || 'Approval cleared',
          at: event.observedAt,
        });
      }
      this.store.recordProgress({
        ownerId,
        xpDelta: 40,
        creditsDelta: 30,
        resolvedApprovalsDelta: 1,
      });
      this.store.appendFeed({
        ownerId,
        kind: 'approval_resolved',
        sessionId: event.sessionId,
        xpDelta: 40,
        creditsDelta: 30,
        labelCyberZh: '+40 XP · 指挥放行',
        labelCyberEn: '+40 XP · Approval Cleared',
        labelFarmZh: '+30 金币 · VIP 菜单完成',
        labelFarmEn: '+30 Coins · VIP Order Served',
      });
      this.evaluateMilestoneAchievements(ownerId);
    } else if (
      (event.type === 'session.failed' || event.type === 'turn.failed') &&
      (event.lastFailure?.kind === 'quota_exhausted' || event.lastFailure?.kind === 'rate_limited')
    ) {
      this.maybeUnlockAchievement(ownerId, 'reactor-calm');
      this.store.appendFeed({
        ownerId,
        kind: 'quota_cooldown',
        sessionId: event.sessionId,
        xpDelta: 0,
        creditsDelta: 0,
        labelCyberZh: '反应堆进入 CD 冷却',
        labelCyberEn: 'Reactor Entering Cooldown',
        labelFarmZh: '咖啡机预热冷却中',
        labelFarmEn: 'Espresso Machine Cooling',
      });
    } else if (event.type === 'session.activity') {
      if (event.activity?.state === 'running') {
        this.runningSessions.add(event.sessionId);
        if (this.runningSessions.size > 1000) {
          const oldest = this.runningSessions.values().next().value;
          if (oldest) this.runningSessions.delete(oldest);
        }
      } else if (event.activity?.state === 'idle') {
        this.setQueuedCount(event.sessionId, 0);
        this.activeTools.delete(event.sessionId);
        if (this.runningSessions.delete(event.sessionId)) {
          this.store.markSessionCompleted(ownerId, event.sessionId, event.observedAt);
        }
      }
    } else if (
      event.type !== 'session.updated' &&
      event.type !== 'approval.requested' &&
      event.type !== 'session.discovered' &&
      event.type !== 'session.removed'
    ) {
      return;
    }

    const afterLevel = computeLevelInfo(this.store.getProfile(ownerId).xp).level;
    if (afterLevel > beforeLevel) {
      this.store.appendFeed({
        ownerId,
        kind: 'level_up',
        xpDelta: 0,
        creditsDelta: 50,
        labelCyberZh: `基地晋升 Lv.${afterLevel}!`,
        labelCyberEn: `Base Upgraded Lv.${afterLevel}!`,
        labelFarmZh: `庄园升级 Lv.${afterLevel}!`,
        labelFarmEn: `Estate Upgraded Lv.${afterLevel}!`,
      });
      this.store.recordProgress({ ownerId, creditsDelta: 50 });
      this.evaluateMilestoneAchievements(ownerId);
    }

    this.bumpRevision();
  }

  handleHumanSendLifecycle(event: HumanSendLifecycleEvent): void {
    const { ownerId, principalId } = this.resolveLifecycleOwner(event.sessionId);
    if (event.phase === 'delivered') {
      if (this.host.markSessionsRead) {
        void this.host.markSessionsRead([event.sessionId], { principalId }).catch((err) => {
          console.debug('[pier-world] host.markSessionsRead failed on human send', err);
        });
      } else {
        this.store.markSessionsRead(ownerId, [event.sessionId]);
      }
    }
    if (event.phase === 'delivered' && event.delivery === 'queue') {
      const next = (this.queueCounts.get(event.sessionId) ?? 0) + 1;
      this.setQueuedCount(event.sessionId, next);
      this.store.appendFeed({
        ownerId,
        kind: 'message_queued',
        sessionId: event.sessionId,
        xpDelta: 5,
        creditsDelta: 5,
        labelCyberZh: '传令兵入队待命',
        labelCyberEn: 'Courier Queued at Gate',
        labelFarmZh: '新顾客门口排号',
        labelFarmEn: 'Guest Waiting in Line',
      });
      this.bumpRevision(ownerId);
    } else if (event.phase === 'delivered' && event.delivery === 'start') {
      this.setQueuedCount(event.sessionId, 0);
      this.bumpRevision(ownerId);
    }
  }

  handleSessionCreated(info: SessionCreatedInfo): void {
    const { ownerId } = this.resolveLifecycleOwner(info.sessionId, info.sourceSessionId);
    if (ownerId !== 'default') {
      this.rememberSessionOwner(info.sessionId, ownerId);
    }
    this.store.recordProgress({
      ownerId,
      xpDelta: 35,
      creditsDelta: 20,
      sessionsCreatedDelta: 1,
    });
    this.store.appendFeed({
      ownerId,
      kind: 'session_created',
      sessionId: info.sessionId,
      xpDelta: 35,
      creditsDelta: 20,
      labelCyberZh: '+35 XP · 新工位上线',
      labelCyberEn: '+35 XP · New Unit Online',
      labelFarmZh: '+20 金币 · 新伙伴报到',
      labelFarmEn: '+20 Coins · New Helper Joined',
    });
    this.evaluateMilestoneAchievements(ownerId);
    this.bumpRevision(ownerId);
  }

  updatePreferences(principal: PluginPrincipal | undefined, patch: WorldPreferencesPatch) {
    const ownerId = ownerFromPrincipal(principal);
    const before = this.store.getProfile(ownerId);
    this.store.updatePreferences(ownerId, patch);
    if (patch.skin && patch.skin !== before.skin) {
      this.maybeUnlockAchievement(ownerId, 'dual-theme');
    }
    this.bumpRevision(ownerId);
    return this.store.getProfile(ownerId);
  }

  saveBuildingLayout(principal: PluginPrincipal | undefined, input: WorldLayoutPut) {
    const ownerId = ownerFromPrincipal(principal);
    const saved = this.store.setLayout(ownerId, input.groupKey, input.gridX, input.gridY);
    this.maybeUnlockAchievement(ownerId, 'builder-5');
    this.bumpRevision(ownerId);
    return saved;
  }

  resetBuildingLayouts(principal: PluginPrincipal | undefined): void {
    const ownerId = ownerFromPrincipal(principal);
    this.store.resetLayouts(ownerId);
    this.bumpRevision(ownerId);
  }

  async markSessionsRead(
    principal: PluginPrincipal | undefined,
    sessionIds: readonly string[],
  ): Promise<void> {
    const ownerId = ownerFromPrincipal(principal);
    const principalId = readCursorPrincipal(principal);
    if (this.host.markSessionsRead) {
      await markSessionsReadBatched(
        (ids, opts) => this.host.markSessionsRead!(ids, opts),
        sessionIds,
        { principalId },
      );
    } else {
      this.store.markSessionsRead(ownerId, sessionIds);
    }
    this.bumpRevision(ownerId);
  }

  async buildSnapshot(request?: unknown): Promise<WorldSnapshot> {
    const principal = request ? this.host.getRequestPrincipal(request) : undefined;
    const ownerId = ownerFromPrincipal(principal);
    const nowMs = Date.now();
    const cached = this.snapshotCache.get(ownerId);
    if (cached && cached.revision === this.revision && cached.expiresAt > nowMs) {
      return cached.snapshot;
    }

    const sessionList = request
      ? await this.host.listSessionsForRequest(request)
      : await this.host.listSessions();
    const visibleSessions = sessionList.sessions.filter((s) => !s.archived);
    const sessionIds = visibleSessions.map((s) => s.id);
    if (ownerId !== 'default') {
      for (const sid of sessionIds) this.rememberSessionOwner(sid, ownerId);
    }

    const [topology, attentionItems, rawDevices, readCursors, quotaItems] = await Promise.all([
      this.host.readSessionTopology
        ? this.host.readSessionTopology()
        : Promise.resolve(new Map<string, SessionTopologyInfo>()),
      this.host.listAttention
        ? this.host.listAttention({ principal, request, sessionIds })
        : Promise.resolve([] as readonly AttentionItem[]),
      this.host.listDevices({ request }).catch((err) => {
        console.debug('[pier-world] host.listDevices degraded', err);
        return [];
      }),
      this.host.readSessionReadCursors
        ? readSessionReadCursorsBatched((opts) => this.host.readSessionReadCursors!(opts), {
            principalId: readCursorPrincipal(principal),
            sessionIds,
          }).catch((err) => {
            console.debug('[pier-world] host.readSessionReadCursors degraded', err);
            return {} as Record<string, string>;
          })
        : Promise.resolve({} as Record<string, string>),
      this.host.readQuotaOverview
        ? this.host.readQuotaOverview({ request }).catch((err) => {
            console.debug('[pier-world] host.readQuotaOverview degraded', err);
            return null;
          })
        : Promise.resolve(null),
    ]);

    const savedLayouts = this.store.listLayouts(ownerId);
    const savedGrowth = this.store.listBuildingGrowth(ownerId);
    const sessionReads = this.host.readSessionReadCursors
      ? []
      : this.store.listSessionReads(ownerId);
    const built = buildWorldBuildings({
      sessions: visibleSessions,
      topology,
      attentionItems,
      savedLayouts,
      savedGrowth,
      sessionReads,
      readCursors,
      queueCounts: this.queueCounts,
      activeTools: this.activeTools,
      nowMs,
    });

    const buildingBySession = new Map<string, string>();
    for (const building of built.buildings) {
      if (building.kind !== 'overflow') {
        this.store.recordBuildingGrowth({
          ownerId,
          groupKey: building.groupKey,
          observedLevel: building.level,
        });
      }
      for (const worker of building.workers) {
        buildingBySession.set(worker.sessionId, building.id);
        this.sessionMeta.set(worker.sessionId, {
          groupKey: building.groupKey,
          buildingTitle: building.title,
          workerTitle: worker.title,
          ...(worker.focusText && { focusText: worker.focusText }),
        });
      }
    }
    if (this.sessionMeta.size > 4000) {
      this.sessionMeta.clear();
      for (const building of built.buildings) {
        for (const worker of building.workers) {
          this.sessionMeta.set(worker.sessionId, {
            groupKey: building.groupKey,
            buildingTitle: building.title,
            workerTitle: worker.title,
            ...(worker.focusText && { focusText: worker.focusText }),
          });
        }
      }
    }

    const attentionPins: WorldAttentionPin[] = attentionItems.slice(0, 24).map((item) => ({
      id: item.id,
      ...(item.sessionId && { sessionId: item.sessionId }),
      ...(item.sessionId && buildingBySession.has(item.sessionId)
        ? { buildingId: buildingBySession.get(item.sessionId) }
        : {}),
      title: item.title,
      summary: item.summary ?? '',
      severity: item.severity,
      ...(item.at && { at: item.at }),
    }));

    const devices: WorldDeviceBeacon[] = rawDevices.slice(0, 12).map((device) => ({
      id: device.id,
      name: device.name,
      online: device.online,
    }));

    if (built.activeWorkersTotal > 0) {
      this.store.recordProgress({ ownerId, peakWorkers: built.activeWorkersTotal });
      if (built.activeWorkersTotal >= 3) this.maybeUnlockAchievement(ownerId, 'multi-crew');
    }

    const profile = this.store.getProfile(ownerId);
    const level = computeLevelInfo(profile.xp);
    const today = this.store.getDailyStats(ownerId);
    const achievements = this.store.listAchievements(ownerId);
    const recentEvents = this.store.listFeed(ownerId, 16);
    const recentDeliveries = this.store.listDeliveries(ownerId, 16);

    const capabilities = resolveWorldCapabilities({
      hasTopologyHook: Boolean(this.host.readSessionTopology),
      topology,
      visibleSessionCount: visibleSessions.length,
      hasTopologyGroups: built.buildings.some((b) => b.kind === 'matter'),
      hasLeadRoles: built.leadCount > 0,
      hasQuotaHook: Boolean(this.host.readQuotaOverview),
      quotaItems,
      hasUnifiedReadCursors: Boolean(
        this.host.readSessionReadCursors && this.host.markSessionsRead,
      ),
    });

    const snapshot: WorldSnapshot = {
      generatedAt: new Date(nowMs).toISOString(),
      revision: this.revision,
      profile,
      level,
      today,
      buildings: built.buildings,
      attentionPins,
      devices,
      achievements,
      recentEvents,
      recentDeliveries,
      capabilities,
      totals: {
        totalSessions: visibleSessions.length,
        renderedWorkers: built.buildings.reduce((sum, b) => sum + b.workers.length, 0),
        totalBuildings: built.totalBuildings,
        renderedBuildings: built.buildings.length,
        activeWorkers: built.activeWorkersTotal,
        attentionCount: built.attentionTotal,
        queuedMessages: built.queuedTotal,
        cooldownReactors: built.cooldownTotal,
        onlineDevices: devices.filter((d) => d.online).length,
        leadCount: built.leadCount,
        workingLeads: built.workingLeads,
        unreadLeads: built.unreadLeads,
      },
    };

    this.snapshotCache.set(ownerId, {
      revision: this.revision,
      expiresAt: nowMs + this.cacheTtlMs,
      snapshot,
    });

    return snapshot;
  }
}
