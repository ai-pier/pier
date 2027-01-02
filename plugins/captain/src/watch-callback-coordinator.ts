import { randomUUID } from 'node:crypto';
import type { PierEvent } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import type { CaptainCaptureExclusions } from './capture-exclusions.ts';
import { delegationTerminalStatus } from './collector-host-reads.ts';
import { CAPTAIN_PLUGIN_ID, type CaptainInstance, type CaptainRouteRecord } from './model.ts';
import { selectCaptainForStandalone, selectCaptainForUpstream } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';
import { buildRouteWatchMergeKey } from './store/route-watch.ts';
import { formatCaptainWatchEventsEnvelope } from './watch-callback-format.ts';
import {
  captureTargetRouteBaseline,
  isBusySendError,
  readBatchWatchSnapshots,
  readTopologySafe,
  resolveCaptainSubject,
  type CapturedRouteBaseline,
} from './watch-callback-probe.ts';
import {
  collectStartupWatchCandidates,
  evaluateWatchCandidate,
  type PendingWatchCandidate,
  type PreparedWatchNotification,
} from './watch-callback-reconcile.ts';

export type { CapturedRouteBaseline } from './watch-callback-probe.ts';

const DEFAULT_DEBOUNCE_MS = 3_500;
const DEFAULT_BUSY_RETRY_INITIAL_MS = 1_500;
const DEFAULT_BUSY_RETRY_MAX_MS = 15_000;
const DEFAULT_BUSY_RETRY_MAX_ATTEMPTS = 6;

export interface CaptainWatchCallbackOptions {
  debounceMs?: number;
  busyRetryInitialMs?: number;
  busyRetryMaxMs?: number;
  busyRetryMaxAttempts?: number;
}

export interface WatchReconcileSummary {
  checkedCaptains: number;
  wokenCaptains: number;
  settledAlreadyCompleted: number;
  suppressed: number;
}

export class CaptainWatchCallbackCoordinator {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly exclusions: CaptainCaptureExclusions;
  private readonly debounceMs: number;
  private readonly busyRetryInitialMs: number;
  private readonly busyRetryMaxMs: number;
  private readonly busyRetryMaxAttempts: number;
  private readonly pendingByCaptain = new Map<string, Map<string, PendingWatchCandidate>>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly busyRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlightCaptains = new Map<string, Promise<void>>();
  private closed = false;

  constructor(deps: {
    host: PierPluginServerHost;
    store: CaptainStore;
    exclusions: CaptainCaptureExclusions;
    options?: CaptainWatchCallbackOptions;
  }) {
    this.host = deps.host;
    this.store = deps.store;
    this.exclusions = deps.exclusions;
    this.debounceMs = Math.max(0, deps.options?.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.busyRetryInitialMs = Math.max(
      10,
      deps.options?.busyRetryInitialMs ?? DEFAULT_BUSY_RETRY_INITIAL_MS,
    );
    this.busyRetryMaxMs = Math.max(
      this.busyRetryInitialMs,
      deps.options?.busyRetryMaxMs ?? DEFAULT_BUSY_RETRY_MAX_MS,
    );
    this.busyRetryMaxAttempts = Math.max(
      0,
      deps.options?.busyRetryMaxAttempts ?? DEFAULT_BUSY_RETRY_MAX_ATTEMPTS,
    );
  }

  close(): void {
    this.closed = true;
    for (const t of this.debounceTimers.values()) clearTimeout(t);
    this.debounceTimers.clear();
    for (const t of this.busyRetryTimers.values()) clearTimeout(t);
    this.busyRetryTimers.clear();
    this.pendingByCaptain.clear();
  }

  captureTargetBaseline(
    subject: PluginSubject,
    targetSessionId: string,
  ): Promise<CapturedRouteBaseline> {
    return captureTargetRouteBaseline(this.host, subject, targetSessionId);
  }

  async armDeliveredRoute(
    route: CaptainRouteRecord,
    baseline?: CapturedRouteBaseline,
  ): Promise<CaptainRouteRecord | undefined> {
    if (
      route.state !== 'delivered' ||
      (route.action !== 'dispatch_existing' && route.action !== 'create_matter') ||
      !route.targetMatterId
    ) {
      return undefined;
    }
    const watchMergeKey = buildRouteWatchMergeKey(route.captainId, route.targetMatterId);
    const watchBaselineAt =
      baseline?.at ?? route.receipt?.ts ?? route.updatedAt ?? new Date().toISOString();
    const armed = await this.store.armRouteWatch({
      routeId: route.id,
      watchMergeKey,
      watchBaselineAt,
      ...(baseline?.turnId && { watchBaselineTurnId: baseline.turnId }),
    });
    if (armed?.watchState === 'watching') {
      const pending = this.pendingByCaptain.get(route.captainId);
      if (pending?.has(`matter:${route.targetMatterId}`)) {
        this.scheduleFlush(route.captainId, this.debounceMs);
      }
    }
    return armed;
  }

  async suppressForDecision(params: {
    captainId: string;
    sessionId: string;
    matterId?: string;
    sourceTurnId?: string;
    completedAt?: string;
  }): Promise<number> {
    const { captainId, sessionId, matterId, sourceTurnId } = params;
    if (!captainId) return 0;
    const pending = this.pendingByCaptain.get(captainId);
    if (pending) {
      if (matterId) pending.delete(`matter:${matterId}`);
      if (sessionId) pending.delete(`session:${sessionId}`);
    }
    const settledAt = params.completedAt ?? new Date().toISOString();
    if (sessionId) {
      await this.store.settleWatchCursor({
        captainId,
        sessionId,
        scopeKind: matterId ? 'matter_lead' : 'standalone',
        ...(matterId && { matterId }),
        ...(sourceTurnId && { lastNotifiedTurnId: sourceTurnId }),
        lastNotifiedAt: settledAt,
      });
    }
    if (!matterId) return 0;
    const settled = await this.store.settleWatchingRoutes({
      captainId,
      targetMatterId: matterId,
      callbackOutcome: 'suppressed_decision',
    });
    return settled.length;
  }

  async onCollectorEvent(event: PierEvent): Promise<void> {
    if (this.closed || event.type.startsWith('plugin.captain.')) return;

    const isFailure = event.type === 'turn.failed' || event.type === 'session.failed';
    const isTurnCompleted = event.type === 'turn.completed';
    const isIdleActivity = event.type === 'session.activity' && event.activity?.state === 'idle';
    const isDelegationTerminal = Boolean(delegationTerminalStatus(event.type));
    if (!isFailure && !isTurnCompleted && !isIdleActivity && !isDelegationTerminal) return;

    const workspaceId = this.host.workspace().id;
    const allCaptains = await this.store.listCaptains({ workspaceId });
    if (!allCaptains.length) return;

    const byOwner = new Map<string, CaptainInstance[]>();
    for (const c of allCaptains) {
      if (!c.enabled || c.scopeCorrupted || !c.sessionId) continue;
      const list = byOwner.get(c.ownerId) ?? [];
      list.push(c);
      byOwner.set(c.ownerId, list);
    }
    if (!byOwner.size) return;

    if (isDelegationTerminal) {
      const matterId =
        event.payload && typeof event.payload.matterId === 'string'
          ? event.payload.matterId.trim()
          : '';
      const supervisorId =
        event.payload && typeof event.payload.supervisorSessionId === 'string'
          ? event.payload.supervisorSessionId.trim()
          : '';
      if (!matterId) return;
      for (const [ownerId, ownerCaptains] of byOwner) {
        const pref = await this.store.getPreference(workspaceId, ownerId);
        const winner = selectCaptainForUpstream(ownerCaptains, pref?.defaultCaptainId, matterId);
        const candidates = winner ? [winner] : ownerCaptains;
        for (const cap of candidates) {
          const watching = await this.store.listWatchingRoutes({
            captainId: cap.id,
            targetMatterId: matterId,
            limit: 1,
          });
          if (winner?.id === cap.id || watching.length > 0) {
            this.enqueueCandidate(cap.id, {
              key: `matter:${matterId}`,
              scopeKind: 'matter_lead',
              sessionId: supervisorId || watching[0]?.targetSessionId || '',
              matterId,
            });
          }
        }
      }
      return;
    }

    const sessionId = event.sessionId?.trim();
    if (!sessionId) return;
    if ((await this.exclusions.isExcludedFromUpstreamCapture(sessionId)).excluded) return;

    for (const [ownerId, ownerCaptains] of byOwner) {
      const pref = await this.store.getPreference(workspaceId, ownerId);
      const defaultCaptain = pref?.defaultCaptainId
        ? ownerCaptains.find((c) => c.id === pref.defaultCaptainId)
        : undefined;
      const subject = await resolveCaptainSubject(this.store, defaultCaptain ?? ownerCaptains[0]!);
      const topoMap = await readTopologySafe(this.host, subject);
      const topo = topoMap?.get(sessionId);

      // Strictly skip Matter worker / child / member sessions (never escalate children to Captain).
      if (topo && (topo.isManagedChild || topo.role === 'member')) continue;

      if (topo?.role === 'lead' && topo.groupId) {
        const matterId = topo.groupId;
        const winner = selectCaptainForUpstream(
          ownerCaptains,
          pref?.defaultCaptainId,
          matterId,
          topo.ancestorGroupIds ?? [],
        );
        const targetIds = new Set<string>();
        if (winner) targetIds.add(winner.id);
        for (const cap of ownerCaptains) {
          if (targetIds.has(cap.id)) continue;
          const w = await this.store.listWatchingRoutes({
            captainId: cap.id,
            targetMatterId: matterId,
            limit: 1,
          });
          if (w.length > 0) targetIds.add(cap.id);
        }
        for (const capId of targetIds) {
          this.enqueueCandidate(capId, {
            key: `matter:${matterId}`,
            scopeKind: 'matter_lead',
            sessionId,
            matterId,
            matterTitle: topo.groupTitle,
            ...(isFailure && {
              failureHint: { detail: event.lastFailure?.detail, turnId: event.turnId },
            }),
          });
        }
        continue;
      }

      if (!topo || !topo.groupId) {
        const winner = selectCaptainForStandalone(ownerCaptains, pref?.defaultCaptainId, sessionId);
        if (!winner) continue;
        this.enqueueCandidate(winner.id, {
          key: `session:${sessionId}`,
          scopeKind: 'standalone',
          sessionId,
          ...(isFailure && {
            failureHint: { detail: event.lastFailure?.detail, turnId: event.turnId },
          }),
        });
      }
    }
  }

  async reconcileOnStartup(): Promise<WatchReconcileSummary> {
    const summary: WatchReconcileSummary = {
      checkedCaptains: 0,
      wokenCaptains: 0,
      settledAlreadyCompleted: 0,
      suppressed: 0,
    };
    if (this.closed) return summary;

    const workspaceId = this.host.workspace().id;
    const captains = (await this.store.listCaptains({ workspaceId })).filter(
      (c) => c.enabled && !c.scopeCorrupted && Boolean(c.sessionId),
    );
    for (const captain of captains) {
      if (this.closed) break;
      summary.checkedCaptains += 1;
      await this.runSerialized(captain.id, async () => {
        if (this.closed) return;
        const collected = await collectStartupWatchCandidates(
          {
            host: this.host,
            store: this.store,
            exclusions: this.exclusions,
            isClosed: () => this.closed,
          },
          captain,
        );
        summary.settledAlreadyCompleted += collected.settledAlreadyCompleted;
        if (this.closed || !collected.candidates.length) return;
        const delivered = await this.deliverCandidatesForCaptain(captain, collected.candidates, 0);
        if (delivered.woken) summary.wokenCaptains += 1;
        summary.suppressed += delivered.suppressed;
      });
    }
    return summary;
  }

  private enqueueCandidate(captainId: string, candidate: PendingWatchCandidate): void {
    if (this.closed) return;
    let map = this.pendingByCaptain.get(captainId);
    if (!map) {
      map = new Map();
      this.pendingByCaptain.set(captainId, map);
    }
    const existing = map.get(candidate.key);
    map.set(candidate.key, {
      ...existing,
      ...candidate,
      failureHint: candidate.failureHint ?? existing?.failureHint,
    });
    this.scheduleFlush(captainId, this.debounceMs);
  }

  private scheduleFlush(captainId: string, delayMs: number, busyAttempt = 0): void {
    if (this.closed) return;
    const timers = busyAttempt > 0 ? this.busyRetryTimers : this.debounceTimers;
    const prev = timers.get(captainId);
    if (prev !== undefined) clearTimeout(prev);
    const timer = setTimeout(() => {
      timers.delete(captainId);
      if (this.closed) return;
      void this.runSerialized(captainId, async () => {
        await this.flushCaptainBatch(captainId, busyAttempt);
      }).catch((error) => {
        console.warn(
          '[pier.captain] Watch callback flush failed:',
          error instanceof Error ? error.message : String(error),
        );
      });
    }, delayMs);
    timer.unref?.();
    timers.set(captainId, timer);
  }

  private async runSerialized(captainId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.inFlightCaptains.get(captainId);
    const next = prev ? prev.then(fn, fn) : fn();
    this.inFlightCaptains.set(captainId, next);
    try {
      await next;
    } finally {
      if (this.inFlightCaptains.get(captainId) === next) {
        this.inFlightCaptains.delete(captainId);
      }
    }
  }

  private async flushCaptainBatch(captainId: string, busyAttempt: number): Promise<void> {
    if (this.closed) return;
    const queued = this.pendingByCaptain.get(captainId);
    if (!queued?.size) return;
    const snapshot = [...queued.values()];
    queued.clear();

    const captain = await this.store.getCaptainById(captainId);
    if (!captain || !captain.enabled || captain.scopeCorrupted || !captain.sessionId) return;
    await this.deliverCandidatesForCaptain(captain, snapshot, busyAttempt);
  }

  private async deliverCandidatesForCaptain(
    captain: CaptainInstance,
    candidates: readonly PendingWatchCandidate[],
    busyAttempt: number,
  ): Promise<{ woken: boolean; suppressed: number }> {
    if (this.closed) return { woken: false, suppressed: 0 };
    const subject = await resolveCaptainSubject(this.store, captain);
    const hasMatterCandidates = candidates.some((c) => c.scopeKind === 'matter_lead' && c.matterId);
    const preloadedSnapshots = hasMatterCandidates
      ? await readBatchWatchSnapshots(this.host, subject, () => this.closed)
      : undefined;
    if (this.closed) return { woken: false, suppressed: 0 };
    const evalDeps = {
      host: this.host,
      store: this.store,
      exclusions: this.exclusions,
      isClosed: () => this.closed,
      ...(preloadedSnapshots && { preloadedSnapshots }),
      suppressForDecision: (
        p: Parameters<CaptainWatchCallbackCoordinator['suppressForDecision']>[0],
      ) => this.suppressForDecision(p),
    };
    const prepared: PreparedWatchNotification[] = [];
    let suppressed = 0;

    for (const cand of candidates) {
      if (this.closed) break;
      const res = await evaluateWatchCandidate(evalDeps, captain, subject, cand);
      if (res.kind === 'suppressed') suppressed += 1;
      else if (res.kind === 'ready') prepared.push(res.notification);
      // Yield between candidates so /readyz health probes and interactive HTTP traffic stay < 5ms.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (this.closed || !prepared.length) return { woken: false, suppressed };

    const latestCaptain = await this.store.getCaptainById(captain.id);
    const captainSessionId = latestCaptain?.sessionId;
    if (!latestCaptain?.enabled || !captainSessionId) return { woken: false, suppressed };

    const safePrepared = prepared.filter((p) => p.sessionId !== captainSessionId);
    if (!safePrepared.length) return { woken: false, suppressed };

    const reused = safePrepared.find((p) => !p.forceReplaceRequestId && p.existingRequestId);
    const forceReplace = safePrepared.some((p) => p.forceReplaceRequestId);
    const callbackRequestId = reused?.existingRequestId ?? randomUUID();

    for (const item of safePrepared) {
      await this.store.claimWatchCursorPending({
        captainId: captain.id,
        sessionId: item.sessionId,
        scopeKind: item.scopeKind,
        ...(item.matterId && { matterId: item.matterId }),
        callbackRequestId,
        outcome: item.eventItem.outcome,
        ...(forceReplace && { forceReplaceRequestId: true }),
      });
      if (item.watchingRouteIds.length > 0) {
        await this.store.claimWatchingRoutesCallback({
          routeIds: item.watchingRouteIds,
          callbackRequestId,
          ...(forceReplace && { forceReplaceRequestId: true }),
        });
      }
    }

    const envelope = formatCaptainWatchEventsEnvelope(safePrepared.map((p) => p.eventItem));
    try {
      await this.host.sendSystemMessage(captainSessionId, envelope, callbackRequestId, {
        sender: { kind: 'plugin', pluginId: CAPTAIN_PLUGIN_ID, label: 'captain-watch' },
      });
    } catch (error) {
      if (isBusySendError(error) && busyAttempt < this.busyRetryMaxAttempts) {
        for (const cand of candidates) {
          let map = this.pendingByCaptain.get(captain.id);
          if (!map) {
            map = new Map();
            this.pendingByCaptain.set(captain.id, map);
          }
          if (!map.has(cand.key)) map.set(cand.key, cand);
        }
        const delay = Math.min(this.busyRetryInitialMs * 2 ** busyAttempt, this.busyRetryMaxMs);
        this.scheduleFlush(captain.id, delay, busyAttempt + 1);
        return { woken: false, suppressed };
      }
      console.warn(
        '[pier.captain] Watch callback send failed:',
        error instanceof Error ? error.message : String(error),
      );
      return { woken: false, suppressed };
    }

    for (const item of safePrepared) {
      await this.store.settleWatchCursor({
        captainId: captain.id,
        sessionId: item.sessionId,
        scopeKind: item.scopeKind,
        ...(item.matterId && { matterId: item.matterId }),
        ...(item.turnId && { lastNotifiedTurnId: item.turnId }),
        lastNotifiedAt: item.completedAt,
      });
      if (item.watchingRouteIds.length > 0) {
        await this.store.settleWatchingRoutes({
          routeIds: item.watchingRouteIds,
          callbackOutcome: item.eventItem.outcome,
        });
      }
    }
    return { woken: true, suppressed };
  }
}
