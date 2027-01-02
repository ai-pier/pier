import type { Detail, SessionList } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import type { CaptainCaptureExclusions } from './capture-exclusions.ts';
import type { CaptainInstance, CaptainRouteRecord, CaptainWatchScopeKind } from './model.ts';
import { evaluateCaptainScope, evaluateStandaloneSessionScope } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';
import type { CaptainWatchEventItem } from './watch-callback-format.ts';
import {
  evaluateSessionCompletion,
  findLatestCompletedAssistantTurn,
  hasOpenDecisionForTurnOrBaseline,
  isSessionFailedSinceWatermark,
  isSessionReadByOwner,
  isTargetSessionIdle,
  readMatterLiveWatchContext,
  readTopologySafe,
  resolveCaptainSubject,
  type BatchWatchSnapshots,
} from './watch-callback-probe.ts';

// Cap cold-start untracked session catch-up to recent activity so upgrading on a
// host with hundreds of historical sessions never saturates the event loop or
// floods the Captain with stale notifications. Explicit watching routes and
// pending watch cursors are always reconciled unconditionally in steps 1 & 2.
export const STARTUP_UNTRACKED_CATCHUP_WINDOW_MS = 15 * 60_000;
export const MAX_STARTUP_SCAN_CANDIDATES = 20;

export interface PendingWatchCandidate {
  key: string;
  scopeKind: CaptainWatchScopeKind;
  sessionId: string;
  matterId?: string;
  matterTitle?: string;
  failureHint?: { detail?: string; turnId?: string };
  startupReconcile?: boolean;
}

export interface PreparedWatchNotification {
  eventItem: CaptainWatchEventItem;
  scopeKind: CaptainWatchScopeKind;
  sessionId: string;
  matterId?: string;
  turnId?: string;
  completedAt: string;
  watchingRouteIds: string[];
  existingRequestId?: string;
  forceReplaceRequestId?: boolean;
}

export interface WatchEvaluatorDeps {
  host: PierPluginServerHost;
  store: CaptainStore;
  exclusions: CaptainCaptureExclusions;
  isClosed?: () => boolean;
  preloadedSnapshots?: BatchWatchSnapshots;
  suppressForDecision: (params: {
    captainId: string;
    sessionId: string;
    matterId?: string;
    sourceTurnId?: string;
    completedAt?: string;
  }) => Promise<number>;
}

async function readLatestTurnIdSafe(
  host: PierPluginServerHost,
  subject: PluginSubject,
  sessionId: string,
  fallbackTurnId?: string,
): Promise<string | undefined> {
  try {
    const detail = await host.requestAs<Detail>(subject, {
      origin: 'automation',
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}?turns=2`,
    });
    return (
      findLatestCompletedAssistantTurn(detail)?.turnId ?? detail.turns?.at(-1)?.id ?? fallbackTurnId
    );
  } catch (error) {
    console.warn(
      '[pier.captain] Startup settled turn read degraded:',
      error instanceof Error ? error.message : String(error),
    );
    return fallbackTurnId;
  }
}

export async function collectStartupWatchCandidates(
  deps: Pick<WatchEvaluatorDeps, 'host' | 'store' | 'exclusions' | 'isClosed'>,
  captain: CaptainInstance,
): Promise<{ candidates: PendingWatchCandidate[]; settledAlreadyCompleted: number }> {
  let settledAlreadyCompleted = 0;
  const candidates = new Map<string, PendingWatchCandidate>();
  const settledKeys = new Set<string>();
  if (deps.isClosed?.()) return { candidates: [], settledAlreadyCompleted: 0 };
  const subject = await resolveCaptainSubject(deps.store, captain);

  // 1. Reconcile persisted pending watch cursors
  const pendingCursors = await deps.store.listWatchCursors({
    captainId: captain.id,
    onlyPending: true,
    limit: 200,
  });
  for (const cur of pendingCursors) {
    if (deps.isClosed?.()) return { candidates: [], settledAlreadyCompleted };
    const reqId = cur.pendingCallbackRequestId;
    if (!reqId) continue;
    const op = await deps.host.readOperation(reqId);
    const key = cur.matterId ? `matter:${cur.matterId}` : `session:${cur.sessionId}`;
    if (op?.state === 'completed') {
      const settledTurnId = await readLatestTurnIdSafe(
        deps.host,
        subject,
        cur.sessionId,
        cur.lastNotifiedTurnId,
      );
      await deps.store.settleWatchCursor({
        captainId: captain.id,
        sessionId: cur.sessionId,
        scopeKind: cur.scopeKind,
        ...(cur.matterId && { matterId: cur.matterId }),
        ...(settledTurnId && { lastNotifiedTurnId: settledTurnId }),
        lastNotifiedAt: new Date().toISOString(),
      });
      if (cur.matterId) {
        await deps.store.settleWatchingRoutes({
          captainId: captain.id,
          targetMatterId: cur.matterId,
          callbackOutcome: cur.pendingOutcome === 'failed' ? 'failed' : 'completed',
        });
      }
      settledKeys.add(key);
      settledAlreadyCompleted += 1;
    } else if (op?.state === 'submitted' || op?.state === 'unknown') {
      settledKeys.add(key);
    } else {
      candidates.set(key, {
        key,
        scopeKind: cur.scopeKind,
        sessionId: cur.sessionId,
        ...(cur.matterId && { matterId: cur.matterId }),
        startupReconcile: true,
      });
    }
  }

  // 2. Reconcile persisted watching routes
  const watchingRoutes = await deps.store.listWatchingRoutes({
    captainId: captain.id,
    limit: 200,
  });
  const claimedDoneReqIds = new Set<string>();
  for (const r of watchingRoutes) {
    const routeKey = r.targetMatterId ? `matter:${r.targetMatterId}` : undefined;
    if (r.callbackRequestId) {
      if (claimedDoneReqIds.has(r.callbackRequestId)) continue;
      const op = await deps.host.readOperation(r.callbackRequestId);
      if (op?.state === 'completed') {
        claimedDoneReqIds.add(r.callbackRequestId);
        const matchIds = watchingRoutes
          .filter((x) => x.callbackRequestId === r.callbackRequestId)
          .map((x) => x.id);
        await deps.store.settleWatchingRoutes({
          routeIds: matchIds,
          callbackOutcome: 'completed',
        });
        if (r.targetSessionId) {
          const settledTurnId = await readLatestTurnIdSafe(deps.host, subject, r.targetSessionId);
          await deps.store.settleWatchCursor({
            captainId: captain.id,
            sessionId: r.targetSessionId,
            scopeKind: 'matter_lead',
            ...(r.targetMatterId && { matterId: r.targetMatterId }),
            ...(settledTurnId && { lastNotifiedTurnId: settledTurnId }),
            lastNotifiedAt: new Date().toISOString(),
          });
        }
        if (routeKey) settledKeys.add(routeKey);
        settledAlreadyCompleted += 1;
        continue;
      }
      if (op?.state === 'submitted' || op?.state === 'unknown') {
        if (routeKey) settledKeys.add(routeKey);
        continue;
      }
    }
    if (!r.targetMatterId || !routeKey || settledKeys.has(routeKey)) continue;
    if (!candidates.has(routeKey)) {
      candidates.set(routeKey, {
        key: routeKey,
        scopeKind: 'matter_lead',
        sessionId: r.targetSessionId ?? '',
        matterId: r.targetMatterId,
        matterTitle: r.receipt?.label,
        startupReconcile: true,
      });
    }
  }

  // 3. Scan recently active live sessions for downtime completions/failures on watched leads & standalone sessions
  if (deps.isClosed?.()) return { candidates: [], settledAlreadyCompleted };
  const [topoMap, allCursors] = await Promise.all([
    readTopologySafe(deps.host, subject),
    deps.store.listWatchCursors({ captainId: captain.id, limit: 1000 }),
  ]);
  if (deps.isClosed?.()) return { candidates: [], settledAlreadyCompleted };
  const cursorBySessionId = new Map(allCursors.map((c) => [c.sessionId, c]));
  const captainCreatedMs = Date.parse(captain.createdAt);
  const coldFloorMs = Math.max(
    Number.isFinite(captainCreatedMs) ? captainCreatedMs : 0,
    Date.now() - STARTUP_UNTRACKED_CATCHUP_WINDOW_MS,
  );

  let sessions: SessionList['sessions'] = [];
  try {
    const list = await deps.host.requestAs<SessionList>(subject, {
      origin: 'automation',
      method: 'GET',
      url: '/api/sessions',
    });
    sessions = Array.isArray(list?.sessions) ? list.sessions : [];
  } catch (error) {
    if (!deps.isClosed?.()) {
      console.warn(
        '[pier.captain] Startup watch session list degraded:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const orderedSessions = [...sessions].sort((a, b) =>
    (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
  );
  let scanAdded = 0;

  for (const s of orderedSessions) {
    if (deps.isClosed?.()) return { candidates: [], settledAlreadyCompleted };
    if (scanAdded >= MAX_STARTUP_SCAN_CANDIDATES) break;
    if (s.visibility === 'hidden' || s.archived) continue;

    // Fast watermark filter before touching exclusions or transcript detail.
    const updatedMs = Date.parse(s.updatedAt ?? '');
    const existingCursor = cursorBySessionId.get(s.id);
    if (existingCursor?.lastNotifiedAt) {
      const lastMs = Date.parse(existingCursor.lastNotifiedAt);
      if (Number.isFinite(updatedMs) && Number.isFinite(lastMs) && updatedMs <= lastMs) continue;
    } else if (!Number.isFinite(updatedMs) || updatedMs < coldFloorMs) {
      continue;
    }

    if ((await deps.exclusions.isExcludedFromUpstreamCapture(s.id)).excluded) continue;
    const topo = topoMap?.get(s.id);
    if (topo && (topo.isManagedChild || topo.role === 'member')) continue;
    if (topo?.role === 'lead' && topo.groupId) {
      const dec = evaluateCaptainScope(
        captain.scope,
        topo.groupId,
        topo.ancestorGroupIds ?? [],
        captain.scopeCorrupted,
      );
      if (!dec.visibleUpstream) continue;
      const key = `matter:${topo.groupId}`;
      if (!settledKeys.has(key) && !candidates.has(key)) {
        candidates.set(key, {
          key,
          scopeKind: 'matter_lead',
          sessionId: s.id,
          matterId: topo.groupId,
          matterTitle: topo.groupTitle,
          startupReconcile: true,
        });
        scanAdded += 1;
      }
    } else if (!topo || !topo.groupId) {
      if (!evaluateStandaloneSessionScope(captain.scope, s.id, captain.scopeCorrupted).allowed) {
        continue;
      }
      const key = `session:${s.id}`;
      if (!settledKeys.has(key) && !candidates.has(key)) {
        candidates.set(key, {
          key,
          scopeKind: 'standalone',
          sessionId: s.id,
          startupReconcile: true,
        });
        scanAdded += 1;
      }
    }
  }

  return { candidates: [...candidates.values()], settledAlreadyCompleted };
}

export async function evaluateWatchCandidate(
  deps: WatchEvaluatorDeps,
  captain: CaptainInstance,
  subject: PluginSubject,
  cand: PendingWatchCandidate,
): Promise<
  | { kind: 'noop' }
  | { kind: 'suppressed' }
  | { kind: 'ready'; notification: PreparedWatchNotification }
> {
  let targetSessionId = cand.sessionId;
  let title = cand.matterTitle;
  let activeDelegationCount = 0;
  let watchingRoutes: CaptainRouteRecord[] = [];

  if (cand.scopeKind === 'matter_lead' && cand.matterId) {
    watchingRoutes = await deps.store.listWatchingRoutes({
      captainId: captain.id,
      targetMatterId: cand.matterId,
      limit: 200,
    });
    const live = await readMatterLiveWatchContext(
      deps.host,
      subject,
      cand.matterId,
      watchingRoutes.at(-1)?.targetSessionId ?? cand.sessionId,
      watchingRoutes.at(-1)?.receipt?.label ?? cand.matterTitle,
      deps.preloadedSnapshots,
      deps.isClosed,
    );
    targetSessionId = live.targetSessionId ?? targetSessionId;
    title = live.matterTitle;
    activeDelegationCount = live.activeDelegationCount;
  } else if (cand.scopeKind === 'standalone') {
    if (
      !evaluateStandaloneSessionScope(captain.scope, targetSessionId, captain.scopeCorrupted)
        .allowed
    ) {
      return { kind: 'noop' };
    }
  }

  if (!targetSessionId || targetSessionId === captain.sessionId) return { kind: 'noop' };
  if ((await deps.exclusions.isExcludedFromUpstreamCapture(targetSessionId)).excluded) {
    return { kind: 'noop' };
  }

  const cursor = await deps.store.getWatchCursor(captain.id, targetSessionId);
  const existingRequestId =
    cursor?.pendingCallbackRequestId ??
    watchingRoutes.find((r) => r.callbackRequestId)?.callbackRequestId;
  let forceReplaceRequestId = false;
  if (existingRequestId) {
    const op = await deps.host.readOperation(existingRequestId);
    if (op?.state === 'completed') {
      await deps.store.settleWatchCursor({
        captainId: captain.id,
        sessionId: targetSessionId,
        scopeKind: cand.scopeKind,
        ...(cand.matterId && { matterId: cand.matterId }),
        ...(cursor?.lastNotifiedTurnId && { lastNotifiedTurnId: cursor.lastNotifiedTurnId }),
        lastNotifiedAt: new Date().toISOString(),
      });
      if (watchingRoutes.length > 0) {
        await deps.store.settleWatchingRoutes({
          routeIds: watchingRoutes.map((r) => r.id),
          callbackOutcome: 'completed',
        });
      }
      return { kind: 'noop' };
    }
    if (op?.state === 'submitted' || op?.state === 'unknown') return { kind: 'noop' };
    if (op?.state === 'failed') {
      const code = op.error?.code;
      if (code !== 'send_in_progress' && code !== 'session_in_use') {
        forceReplaceRequestId = true;
      }
    }
  }

  if (deps.isClosed?.()) return { kind: 'noop' };
  let detail: Detail;
  try {
    detail = await deps.host.requestAs<Detail>(subject, {
      origin: 'automation',
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(targetSessionId)}?turns=6`,
    });
  } catch (error) {
    if (!deps.isClosed?.()) {
      console.warn(
        '[pier.captain] Watch target session read failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return { kind: 'noop' };
  }

  title = title || detail.session?.customTitle || detail.session?.title || targetSessionId;
  const minBaselineAt = watchingRoutes.length
    ? watchingRoutes.map((r) => r.watchBaselineAt ?? r.createdAt).sort()[0]
    : (cursor?.lastNotifiedAt ?? captain.createdAt);
  const baselineTurnIds = new Set(
    watchingRoutes.map((r) => r.watchBaselineTurnId).filter((id): id is string => Boolean(id)),
  );

  const failureCheck = isSessionFailedSinceWatermark({
    detail,
    routes: watchingRoutes,
    cursor,
    minCreatedAtIso: captain.createdAt,
    ...(cand.failureHint && { failureHint: cand.failureHint }),
  });

  let outcome: 'completed' | 'failed';
  let turnId: string | undefined;
  let completedAt: string;
  let previewText: string;

  if (failureCheck.failed) {
    outcome = 'failed';
    turnId = failureCheck.turnId;
    completedAt = failureCheck.failedAt;
    previewText =
      cand.failureHint?.detail ??
      detail.lastFailure?.detail ??
      findLatestCompletedAssistantTurn(detail)?.text ??
      '';
  } else {
    if (!isTargetSessionIdle(detail)) return { kind: 'noop' };
    if (cand.scopeKind === 'matter_lead' && activeDelegationCount > 0) return { kind: 'noop' };
    const completion = evaluateSessionCompletion({
      detail,
      routes: watchingRoutes,
      cursor,
      minCreatedAtIso: captain.createdAt,
    });
    if (!completion.completed) return { kind: 'noop' };
    outcome = 'completed';
    turnId = completion.turnId;
    completedAt = completion.completedAt;
    previewText = completion.previewText;
  }

  if (
    await hasOpenDecisionForTurnOrBaseline({
      store: deps.store,
      captainId: captain.id,
      sessionId: targetSessionId,
      matterId: cand.matterId,
      turnId,
      minBaselineAt,
      baselineTurnIds,
    })
  ) {
    await deps.suppressForDecision({
      captainId: captain.id,
      sessionId: targetSessionId,
      matterId: cand.matterId,
      sourceTurnId: turnId,
      completedAt,
    });
    return { kind: 'suppressed' };
  }

  // Live chat noise suppression: skip waking Captain when user already read this turn in-place
  // (applies strictly to non-routed normal completions; NEVER suppresses routed tasks or failures).
  if (outcome === 'completed' && watchingRoutes.length === 0) {
    const readByUser = await isSessionReadByOwner(
      deps.host,
      captain.ownerId,
      targetSessionId,
      completedAt,
    );
    if (readByUser) {
      await deps.store.settleWatchCursor({
        captainId: captain.id,
        sessionId: targetSessionId,
        scopeKind: cand.scopeKind,
        ...(cand.matterId && { matterId: cand.matterId }),
        ...(turnId && { lastNotifiedTurnId: turnId }),
        lastNotifiedAt: completedAt,
      });
      return { kind: 'noop' };
    }
  }

  const latestRoute = watchingRoutes.at(-1);
  return {
    kind: 'ready',
    notification: {
      eventItem: {
        scopeKind: cand.scopeKind,
        sessionId: targetSessionId,
        title,
        ...(cand.matterId && { matterId: cand.matterId }),
        ...(latestRoute && { routeId: latestRoute.id }),
        outcome,
        ...(watchingRoutes.length > 1 && { merged: watchingRoutes.length }),
        ...(previewText && { preview: previewText }),
      },
      scopeKind: cand.scopeKind,
      sessionId: targetSessionId,
      ...(cand.matterId && { matterId: cand.matterId }),
      ...(turnId && { turnId }),
      completedAt,
      watchingRouteIds: watchingRoutes.map((r) => r.id),
      ...(existingRequestId && { existingRequestId }),
      ...(forceReplaceRequestId && { forceReplaceRequestId }),
    },
  };
}
