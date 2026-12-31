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
import { CaptainMattersClient } from './matters-client.ts';
import type { CaptainInstance, CaptainProjectionResponse, CaptainStatusResponse } from './model.ts';
import { buildCaptainProjection } from './redaction.ts';
import { CaptainInstanceService } from './service-captains.ts';
import { CaptainInboxService } from './service-inbox.ts';
import { CaptainRoutingService } from './service-routing.ts';
import type { CaptainStore } from './store/contract.ts';

export class CaptainService {
  readonly host: PierPluginServerHost;
  readonly store: CaptainStore;
  readonly events: CaptainEventPublisher;
  readonly matters: CaptainMattersClient;
  readonly exclusions: CaptainCaptureExclusions;
  readonly collector: CaptainUpstreamCollector;
  readonly captains: CaptainInstanceService;
  readonly routing: CaptainRoutingService;
  readonly inbox: CaptainInboxService;

  constructor(host: PierPluginServerHost, store: CaptainStore) {
    this.host = host;
    this.store = store;
    this.events = new CaptainEventPublisher(host, store);
    this.matters = new CaptainMattersClient(host);
    this.exclusions = new CaptainCaptureExclusions(host, store);
    this.collector = new CaptainUpstreamCollector({
      host,
      store,
      exclusions: this.exclusions,
      events: this.events,
    });
    this.captains = new CaptainInstanceService(host, store);
    this.routing = new CaptainRoutingService({
      host,
      store,
      matters: this.matters,
      events: this.events,
    });
    this.inbox = new CaptainInboxService({
      host,
      store,
      events: this.events,
    });
  }

  async start(): Promise<void> {
    await this.routing.reconcileInflightRoutes();
    await this.collector.start();
  }

  close(): void {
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
    const [dep, captains, pref, openItems, revision] = await Promise.all([
      this.matters.checkDependency(subject),
      this.store.listCaptains({ workspaceId, ownerId }),
      this.store.getPreference(workspaceId, ownerId),
      this.store.listInboxItems({ ownerId, state: 'open', limit: 200 }),
      this.store.getRevision(),
    ]);
    const captainById = new Map(captains.map((c) => [c.id, c]));
    const acl = await loadRequestAclContext(this.host, req);
    const authorizedOpenItems = await filterAuthorizedInboxItems({
      acl,
      captainById,
      items: openItems,
    });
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
    const limit = Math.max(1, Math.min(50, options?.limit ?? 20));
    const allCaptains = await this.store.listCaptains({ workspaceId, ownerId });
    const filteredCaptains = options?.captainId
      ? allCaptains.filter((c) => c.id === options.captainId)
      : allCaptains;
    const captainIds = new Set(filteredCaptains.map((c) => c.id));

    const filteredCaptainIds = filteredCaptains.map((c) => c.id);
    const [revision, pendingAll, routesAll] = await Promise.all([
      this.store.getRevision(),
      this.store.listInboxItems({
        ownerId,
        ...(options?.captainId && { captainId: options.captainId }),
        state: 'open',
        limit: 100,
      }),
      filteredCaptainIds.length
        ? this.store.listRoutes({
            ...(options?.captainId
              ? { captainId: options.captainId }
              : { captainIds: filteredCaptainIds }),
            limit: 100,
          })
        : Promise.resolve([]),
    ]);

    const captainById = new Map(filteredCaptains.map((c) => [c.id, c]));
    const acl = await loadRequestAclContext(this.host, req);
    const pendingItems = await filterAuthorizedInboxItems({
      acl,
      captainById,
      items: pendingAll.filter((item) => captainIds.has(item.captainId)),
    });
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
      ancestorIdsByMatter: acl.ancestorIdsByMatter,
      limit,
    });
  }
}
