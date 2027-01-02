import type { Activity } from '@ai-pier/core';
import type { PierPluginServerHost, SessionAutomationProtection } from '@ai-pier/core/plugin';
import {
  filterAuthorizedInboxItems,
  filterAuthorizedRoutes,
  loadRequestAclContext,
} from './acl-filter.ts';
import { CaptainCaptureExclusions } from './capture-exclusions.ts';
import { CaptainUpstreamCollector } from './collector.ts';
import { CaptainEventPublisher } from './events.ts';
import { captureRecoverableSubject, resolveOwnerId } from './identity.ts';
import { CaptainInboxReconciler } from './inbox-reconciliation.ts';
import { CaptainMattersClient } from './matters-client.ts';
import type { CaptainInstance, CaptainProjectionResponse, CaptainStatusResponse } from './model.ts';
import { buildCaptainProjection } from './redaction.ts';
import { CaptainInstanceService } from './service-captains.ts';
import { CaptainInboxService } from './service-inbox.ts';
import { CaptainRoutingService } from './service-routing.ts';
import { CaptainSelfHandoverService } from './service-self-handover.ts';
import type { CaptainStore } from './store/contract.ts';
import { isActionableOpenDecision } from './triage-pipeline.ts';
import {
  CaptainWatchCallbackCoordinator,
  type CaptainWatchCallbackOptions,
} from './watch-callback-coordinator.ts';

export interface CaptainServiceOptions {
  watchCallbacks?: CaptainWatchCallbackOptions;
}

export class CaptainService {
  readonly host: PierPluginServerHost;
  readonly store: CaptainStore;
  readonly events: CaptainEventPublisher;
  readonly matters: CaptainMattersClient;
  readonly exclusions: CaptainCaptureExclusions;
  readonly reconciler: CaptainInboxReconciler;
  readonly watchCoordinator: CaptainWatchCallbackCoordinator;
  readonly collector: CaptainUpstreamCollector;
  readonly captains: CaptainInstanceService;
  readonly routing: CaptainRoutingService;
  readonly inbox: CaptainInboxService;
  readonly selfHandover: CaptainSelfHandoverService;
  private startupReconcileTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(host: PierPluginServerHost, store: CaptainStore, options?: CaptainServiceOptions) {
    this.host = host;
    this.store = store;
    this.events = new CaptainEventPublisher(host, store);
    this.matters = new CaptainMattersClient(host);
    this.exclusions = new CaptainCaptureExclusions(host, store);
    this.reconciler = new CaptainInboxReconciler({
      host,
      store,
      events: this.events,
    });
    this.watchCoordinator = new CaptainWatchCallbackCoordinator({
      host,
      store,
      exclusions: this.exclusions,
      options: options?.watchCallbacks,
    });
    this.collector = new CaptainUpstreamCollector({
      host,
      store,
      exclusions: this.exclusions,
      events: this.events,
      reconciler: this.reconciler,
      watchCoordinator: this.watchCoordinator,
    });
    this.captains = new CaptainInstanceService(host, store);
    this.routing = new CaptainRoutingService({
      host,
      store,
      matters: this.matters,
      events: this.events,
      watchCoordinator: this.watchCoordinator,
    });
    this.inbox = new CaptainInboxService({
      host,
      store,
      events: this.events,
    });
    this.selfHandover = new CaptainSelfHandoverService({
      host,
      store,
      events: this.events,
    });
  }

  async start(): Promise<void> {
    this.closed = false;
    await this.store.backfillLegacyUntriagedInbox();
    await this.routing.reconcileInflightRoutes();
    await this.collector.start();
    // Defer origin-session & /api/attention HTTP reconciliation past Fastify plugin
    // registration so `host.requestAs` (`app.inject`) never races route registration.
    this.startupReconcileTimer = setTimeout(() => {
      this.startupReconcileTimer = undefined;
      void this.runStartupReconciliation();
    }, 50);
    this.startupReconcileTimer.unref?.();
  }

  private async runStartupReconciliation(): Promise<void> {
    if (this.closed) return;
    await this.reconciler.ensureRecentlyReconciled(0).catch((error) => {
      console.warn(
        '[pier.captain] Startup open-inbox reconciliation degraded:',
        error instanceof Error ? error.message : String(error),
      );
    });
    if (this.closed) return;
    await this.collector.reconcilePendingEscalationsFromAttention().catch((error) => {
      console.warn(
        '[pier.captain] Startup /api/attention escalation catch-up degraded:',
        error instanceof Error ? error.message : String(error),
      );
    });
    if (this.closed) return;
    await this.watchCoordinator.reconcileOnStartup().catch((error) => {
      console.warn(
        '[pier.captain] Startup watch callback reconciliation degraded:',
        error instanceof Error ? error.message : String(error),
      );
    });
  }

  close(): void {
    this.closed = true;
    if (this.startupReconcileTimer !== undefined) {
      clearTimeout(this.startupReconcileTimer);
      this.startupReconcileTimer = undefined;
    }
    this.watchCoordinator.close();
    this.reconciler.close();
    this.collector.close();
  }

  async readSessionProtection(sessionId: string): Promise<SessionAutomationProtection | undefined> {
    const gen = await this.store.getGenerationBySessionId(sessionId);
    if (gen) {
      return { preventGrouping: true, preventAutomaticCapture: true };
    }
    const captain = await this.store.getCaptainBySessionId(sessionId);
    if (captain) {
      return { preventGrouping: true, preventAutomaticCapture: true };
    }
    return undefined;
  }

  async getStatus(req: unknown): Promise<CaptainStatusResponse> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const subject = captureRecoverableSubject(this.host, req);
    await this.reconciler.ensureRecentlyReconciled().catch((error) => {
      console.warn(
        '[pier.captain] Status open-inbox reconciliation degraded:',
        error instanceof Error ? error.message : String(error),
      );
    });
    const [dep, captains, pref, openItems, revision] = await Promise.all([
      this.matters.checkDependency(subject),
      this.store.listCaptains({ workspaceId, ownerId }),
      this.store.getPreference(workspaceId, ownerId),
      this.store.listInboxItems({ ownerId, state: 'open', verdict: 'decision', limit: 200 }),
      this.store.getRevision(),
    ]);
    const captainById = new Map(captains.map((c) => [c.id, c]));
    const acl = await loadRequestAclContext(this.host, req);
    const authorizedOpenItems = (
      await filterAuthorizedInboxItems({
        acl,
        captainById,
        items: openItems,
        checkMutedForOpen: true,
      })
    ).filter(isActionableOpenDecision);
    return {
      enabled: true,
      mattersDependency: dep.status,
      ...(dep.message && { mattersMessage: dep.message }),
      captainsCount: captains.length,
      ...(pref?.defaultCaptainId && { defaultCaptainId: pref.defaultCaptainId }),
      pendingCount: authorizedOpenItems.length,
      revision,
    };
  }

  async listCaptains(req: unknown): Promise<{
    captains: CaptainInstance[];
    defaultCaptainId?: string;
  }> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const [captains, pref] = await Promise.all([
      this.store.listCaptains({ workspaceId, ownerId }),
      this.store.getPreference(workspaceId, ownerId),
    ]);
    return {
      captains,
      ...(pref?.defaultCaptainId && { defaultCaptainId: pref.defaultCaptainId }),
    };
  }

  async getProjection(
    req: unknown,
    options?: { captainId?: string; limit?: number },
  ): Promise<CaptainProjectionResponse> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    await this.reconciler.ensureRecentlyReconciled().catch((error) => {
      console.warn(
        '[pier.captain] Projection open-inbox reconciliation degraded:',
        error instanceof Error ? error.message : String(error),
      );
    });
    const limit = Math.max(1, Math.min(50, options?.limit ?? 20));
    const allCaptains = await this.store.listCaptains({ workspaceId, ownerId });
    const filteredCaptains = options?.captainId
      ? allCaptains.filter((c) => c.id === options.captainId)
      : allCaptains;
    const captainIds = new Set(filteredCaptains.map((c) => c.id));

    const filteredCaptainIds = filteredCaptains.map((c) => c.id);
    const [revision, pendingAll, routesAll, liveSessionsList] = await Promise.all([
      this.store.getRevision(),
      this.store.listInboxItems({
        ownerId,
        ...(options?.captainId && { captainId: options.captainId }),
        state: 'open',
        verdict: 'decision',
        limit: 200,
      }),
      filteredCaptainIds.length
        ? this.store.listRoutes({
            ...(options?.captainId
              ? { captainId: options.captainId }
              : { captainIds: filteredCaptainIds }),
            limit: 100,
          })
        : Promise.resolve([]),
      filteredCaptains.some((c) => Boolean(c.sessionId))
        ? this.host.listSessionsForRequest(req).catch((error) => {
            console.warn(
              '[pier.captain] Projection live session activity lookup degraded:',
              error instanceof Error ? error.message : String(error),
            );
            return { sessions: [] };
          })
        : Promise.resolve({ sessions: [] }),
    ]);

    const captainSessionIds = new Set(
      filteredCaptains.map((c) => c.sessionId).filter((id): id is string => Boolean(id)),
    );
    const captainActivityBySessionId = new Map<string, Activity>();
    for (const s of liveSessionsList.sessions) {
      if (!captainSessionIds.has(s.id) || s.device?.online === false) continue;
      captainActivityBySessionId.set(s.id, s.activity);
    }

    const captainById = new Map(filteredCaptains.map((c) => [c.id, c]));
    const acl = await loadRequestAclContext(this.host, req);
    const pendingItems = (
      await filterAuthorizedInboxItems({
        acl,
        captainById,
        items: pendingAll.filter((item) => captainIds.has(item.captainId)),
        checkMutedForOpen: true,
      })
    ).filter(isActionableOpenDecision);
    const recentRoutes = await filterAuthorizedRoutes({
      acl,
      captainById,
      routes: routesAll.filter((route) => captainIds.has(route.captainId)),
    });
    const activeRoutingCaptainIds = new Set(
      recentRoutes
        .filter((r) => r.state === 'claimed' || r.state === 'dispatching')
        .map((r) => r.captainId),
    );

    return buildCaptainProjection({
      revision,
      captains: filteredCaptains,
      pendingItems,
      recentRoutes,
      activeRoutingCaptainIds,
      captainActivityBySessionId,
      ancestorIdsByMatter: acl.ancestorIdsByMatter,
      limit,
    });
  }
}
