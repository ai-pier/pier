import {
  PierError,
  isLiveRunningActivity,
  type Detail,
  type SessionTopologyInfo,
} from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import { isVisibleAssistantReplyMessage } from './collector-host-reads.ts';
import {
  CAPTAIN_DEFAULT_OWNER_ID,
  type CaptainInstance,
  type CaptainRouteRecord,
  type CaptainWatchCursorRecord,
} from './model.ts';
import type { OverviewWorkspaceSnapshot } from './schemas-overview.ts';
import type { CaptainStore } from './store/contract.ts';

const TERMINAL_DELEGATION_STATUSES = new Set(['completed', 'cancelled']);
const ACTIVE_TOPOLOGY_DELEGATION_STATUSES = new Set([
  'active',
  'reviewing',
  'waiting_approval',
  'needs_human',
  'paused',
]);

export interface CapturedRouteBaseline {
  turnId?: string;
  at: string;
}

export interface MatterLiveWatchContext {
  targetSessionId?: string;
  matterTitle: string;
  activeDelegationCount: number;
}

export interface SessionCompletionEvaluation {
  completed: boolean;
  turnId?: string;
  completedAt: string;
  previewText: string;
}

export function isBusySendError(error: unknown): boolean {
  if (!(error instanceof PierError)) return false;
  return (
    error.status === 409 ||
    error.code === 'send_in_progress' ||
    error.code === 'session_in_use' ||
    error.code === 'session_busy' ||
    error.code === 'session_group_conflict'
  );
}

export function isTargetSessionIdle(detail: Detail): boolean {
  const activity = detail.session?.activity;
  return (
    activity?.state === 'idle' &&
    !isLiveRunningActivity(activity) &&
    detail.turns?.at(-1)?.status !== 'running'
  );
}

export function findLatestCompletedAssistantTurn(
  detail: Detail,
): { turnId?: string; text: string; at?: string } | undefined {
  const turnStatusById = new Map((detail.turns ?? []).map((t) => [t.id, t.status]));
  const messages = detail.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || !isVisibleAssistantReplyMessage(msg)) continue;
    const status = msg.turnId ? turnStatusById.get(msg.turnId) : undefined;
    if (status === 'running' || status === 'failed') continue;
    return { turnId: msg.turnId, text: msg.text!, at: msg.at };
  }
  return undefined;
}

function findRouteMessageIndex(detail: Detail, route: CaptainRouteRecord): number {
  const messages = detail.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'user') continue;
    if (
      route.requestId &&
      (msg.operationId === route.requestId || msg.sourceMessageId === route.requestId)
    ) {
      return i;
    }
    if (typeof msg.text === 'string' && msg.text.includes(`routeId="${route.id}"`)) {
      return i;
    }
  }
  return -1;
}

export function evaluateSessionCompletion(params: {
  detail: Detail;
  routes: readonly CaptainRouteRecord[];
  cursor?: CaptainWatchCursorRecord;
  minCreatedAtIso?: string;
}): SessionCompletionEvaluation {
  const { detail, routes, cursor, minCreatedAtIso } = params;
  const fallbackAt = detail.session?.updatedAt || new Date().toISOString();

  if (routes.length > 0) {
    const latestRoute = routes.at(-1)!;
    const turnStatusById = new Map((detail.turns ?? []).map((t) => [t.id, t.status]));
    const messages = detail.messages ?? [];
    const routeMsgIdx = findRouteMessageIndex(detail, latestRoute);
    if (routeMsgIdx >= 0) {
      for (let i = messages.length - 1; i > routeMsgIdx; i -= 1) {
        const msg = messages[i];
        if (!msg || !isVisibleAssistantReplyMessage(msg)) continue;
        const status = msg.turnId ? turnStatusById.get(msg.turnId) : undefined;
        if (status === 'running' || status === 'failed') continue;
        return {
          completed: true,
          turnId: msg.turnId,
          completedAt: msg.at || fallbackAt,
          previewText: msg.text!,
        };
      }
      return { completed: false, completedAt: fallbackAt, previewText: '' };
    }

    const latestReply = findLatestCompletedAssistantTurn(detail);
    if (!latestReply) return { completed: false, completedAt: fallbackAt, previewText: '' };
    const baselineTurnId = latestRoute.watchBaselineTurnId;
    const baselineMs = Date.parse(latestRoute.watchBaselineAt ?? latestRoute.createdAt);
    const replyAt = latestReply.at || fallbackAt;
    const replyMs = Date.parse(replyAt);

    if (baselineTurnId) {
      const newer =
        (latestReply.turnId && latestReply.turnId !== baselineTurnId) ||
        (!latestReply.turnId &&
          Number.isFinite(replyMs) &&
          Number.isFinite(baselineMs) &&
          replyMs > baselineMs);
      return newer
        ? {
            completed: true,
            turnId: latestReply.turnId,
            completedAt: replyAt,
            previewText: latestReply.text,
          }
        : { completed: false, completedAt: fallbackAt, previewText: '' };
    }
    if (
      latestRoute.action === 'create_matter' ||
      (Number.isFinite(replyMs) && Number.isFinite(baselineMs) && replyMs >= baselineMs)
    ) {
      return {
        completed: true,
        turnId: latestReply.turnId,
        completedAt: replyAt,
        previewText: latestReply.text,
      };
    }
    return { completed: false, completedAt: fallbackAt, previewText: '' };
  }

  // General first-level session (non-routed matter_lead or standalone)
  const latestReply = findLatestCompletedAssistantTurn(detail);
  if (!latestReply) return { completed: false, completedAt: fallbackAt, previewText: '' };
  const replyAt = latestReply.at || fallbackAt;
  const replyMs = Date.parse(replyAt);

  if (cursor?.lastNotifiedTurnId && latestReply.turnId === cursor.lastNotifiedTurnId) {
    return { completed: false, completedAt: replyAt, previewText: '' };
  }
  if (cursor?.lastNotifiedAt) {
    const lastMs = Date.parse(cursor.lastNotifiedAt);
    if (
      !latestReply.turnId &&
      Number.isFinite(replyMs) &&
      Number.isFinite(lastMs) &&
      replyMs <= lastMs
    ) {
      return { completed: false, completedAt: replyAt, previewText: '' };
    }
  } else if (minCreatedAtIso) {
    const minMs = Date.parse(minCreatedAtIso);
    if (Number.isFinite(replyMs) && Number.isFinite(minMs) && replyMs < minMs) {
      return { completed: false, completedAt: replyAt, previewText: '' };
    }
  }

  return {
    completed: true,
    turnId: latestReply.turnId,
    completedAt: replyAt,
    previewText: latestReply.text,
  };
}

export function isSessionFailedSinceWatermark(params: {
  detail: Detail;
  routes: readonly CaptainRouteRecord[];
  cursor?: CaptainWatchCursorRecord;
  minCreatedAtIso?: string;
  failureHint?: { detail?: string; turnId?: string };
}): { failed: boolean; turnId?: string; failedAt: string } {
  const { detail, routes, cursor, minCreatedAtIso, failureHint } = params;
  const latestTurn = detail.turns?.at(-1);
  const failedAt = detail.session?.updatedAt || new Date().toISOString();
  const liveFailed =
    detail.session?.activity?.state === 'failed' || latestTurn?.status === 'failed';

  // If a failureHint came from an event (which could be replayed across daemon restart),
  // verify it has NOT been superseded by a newer completed turn in live session detail.
  const hintTurnId = failureHint?.turnId;
  const hintMatchesLive = Boolean(
    failureHint &&
    (liveFailed ||
      !latestTurn ||
      (hintTurnId ? latestTurn.id === hintTurnId : latestTurn.status !== 'completed')),
  );
  if (!liveFailed && !hintMatchesLive) return { failed: false, failedAt };

  const turnId = hintTurnId ?? latestTurn?.id;
  if (turnId && cursor?.lastNotifiedTurnId && turnId === cursor.lastNotifiedTurnId) {
    return { failed: false, failedAt };
  }
  if (
    latestTurn?.id &&
    cursor?.lastNotifiedTurnId &&
    latestTurn.id === cursor.lastNotifiedTurnId &&
    latestTurn.status !== 'failed'
  ) {
    return { failed: false, failedAt };
  }
  const latestRoute = routes.at(-1);
  if (latestRoute?.watchBaselineTurnId && turnId && turnId === latestRoute.watchBaselineTurnId) {
    return { failed: false, failedAt };
  }
  const floorIso =
    latestRoute?.watchBaselineAt ??
    latestRoute?.createdAt ??
    cursor?.lastNotifiedAt ??
    minCreatedAtIso;
  if (!failureHint && floorIso) {
    const floorMs = Date.parse(floorIso);
    const failedMs = Date.parse(failedAt);
    if (Number.isFinite(failedMs) && Number.isFinite(floorMs) && failedMs < floorMs) {
      return { failed: false, failedAt };
    }
  }
  return { failed: true, turnId, failedAt };
}

export async function isSessionReadByOwner(
  host: PierPluginServerHost,
  ownerId: string,
  sessionId: string,
  completedAtIso: string,
): Promise<boolean> {
  if (typeof host.readSessionReadCursors !== 'function') return false;
  try {
    const cursors = await host.readSessionReadCursors({
      principalId: ownerId,
      sessionIds: [sessionId],
    });
    const readAt = cursors?.[sessionId];
    if (!readAt) return false;
    const readMs = Date.parse(readAt);
    const completedMs = Date.parse(completedAtIso);
    return Number.isFinite(readMs) && Number.isFinite(completedMs) && readMs >= completedMs;
  } catch (error) {
    console.warn(
      '[pier.captain] Read cursor check failed; treating as unread:',
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

export async function resolveCaptainSubject(
  store: CaptainStore,
  captain: CaptainInstance,
): Promise<PluginSubject> {
  const persisted = await store.getSubject(captain.id);
  if (persisted?.subject) return persisted.subject;
  return {
    id: captain.ownerId,
    role: captain.ownerId === CAPTAIN_DEFAULT_OWNER_ID ? 'admin' : 'user',
  };
}

export async function readTopologySafe(
  host: PierPluginServerHost,
  subject: PluginSubject,
): Promise<ReadonlyMap<string, SessionTopologyInfo> | undefined> {
  if (typeof host.readSessionTopology !== 'function') return undefined;
  try {
    return await host.readSessionTopology({
      principal: { id: subject.id, role: subject.role },
    });
  } catch (error) {
    console.warn(
      '[pier.captain] Watch topology read failed:',
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

export async function captureTargetRouteBaseline(
  host: PierPluginServerHost,
  subject: PluginSubject,
  targetSessionId: string,
): Promise<CapturedRouteBaseline> {
  const now = new Date().toISOString();
  if (!targetSessionId.trim()) return { at: now };
  try {
    const detail = await host.requestAs<Detail>(subject, {
      origin: 'automation',
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(targetSessionId)}?turns=4`,
    });
    const latestReply = findLatestCompletedAssistantTurn(detail);
    const fallbackCompleted = [...(detail.turns ?? [])]
      .reverse()
      .find((t) => t.status === 'completed');
    return { turnId: latestReply?.turnId ?? fallbackCompleted?.id, at: now };
  } catch (error) {
    console.warn(
      '[pier.captain] Route baseline capture degraded:',
      error instanceof Error ? error.message : String(error),
    );
    return { at: now };
  }
}

export interface BatchWatchSnapshots {
  topo?: ReadonlyMap<string, SessionTopologyInfo>;
  workspace?: Partial<OverviewWorkspaceSnapshot>;
  hasWorkspace: boolean;
}

export async function readBatchWatchSnapshots(
  host: PierPluginServerHost,
  subject: PluginSubject,
  isClosed?: () => boolean,
): Promise<BatchWatchSnapshots> {
  if (isClosed?.()) return { hasWorkspace: false };
  const topo = await readTopologySafe(host, subject);
  if (isClosed?.()) return { topo, hasWorkspace: false };
  if (host.workspace().sessionGroupingPluginId !== 'matters') {
    return { topo, hasWorkspace: false };
  }
  try {
    const workspace = await host.requestAs<Partial<OverviewWorkspaceSnapshot>>(subject, {
      origin: 'automation',
      method: 'GET',
      url: '/api/matters/workspace?compact=1',
    });
    return { topo, workspace, hasWorkspace: true };
  } catch (error) {
    if (!isClosed?.()) {
      console.warn(
        '[pier.captain] Watch workspace read failed; falling back to topology:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return { topo, hasWorkspace: false };
  }
}

export async function readMatterLiveWatchContext(
  host: PierPluginServerHost,
  subject: PluginSubject,
  matterId: string,
  fallbackSessionId: string | undefined,
  fallbackTitle: string | undefined,
  preloaded?: BatchWatchSnapshots,
  isClosed?: () => boolean,
): Promise<MatterLiveWatchContext> {
  const topo = preloaded ? preloaded.topo : await readTopologySafe(host, subject);
  let topoLeadSessionId: string | undefined;
  let topoTitle: string | undefined;
  let topoActiveDelegations = 0;
  if (topo) {
    for (const [sid, info] of topo.entries()) {
      if (info.groupId !== matterId) continue;
      topoTitle ??= info.groupTitle;
      if (info.role === 'lead' && !info.isManagedChild && !topoLeadSessionId) {
        topoLeadSessionId = sid;
      }
      if (
        info.isManagedChild &&
        info.delegationStatus &&
        ACTIVE_TOPOLOGY_DELEGATION_STATUSES.has(info.delegationStatus)
      ) {
        topoActiveDelegations += 1;
      }
    }
  }

  let wsLeadSessionId: string | undefined;
  let wsTitle: string | undefined;
  let wsActiveDelegations = 0;
  let ws = preloaded?.workspace;
  if (!preloaded && !isClosed?.() && host.workspace().sessionGroupingPluginId === 'matters') {
    try {
      ws = await host.requestAs<Partial<OverviewWorkspaceSnapshot>>(subject, {
        origin: 'automation',
        method: 'GET',
        url: '/api/matters/workspace?compact=1',
      });
    } catch (error) {
      if (!isClosed?.()) {
        console.warn(
          '[pier.captain] Watch workspace read failed; falling back to topology:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }
  if (ws) {
    const matter = (ws.matters ?? []).find((m) => m.id === matterId);
    wsTitle = matter?.title;
    const activeCoord = (ws.bindings ?? []).find(
      (b) =>
        b.matterId === matterId &&
        b.role === 'coordinator' &&
        b.focused !== false &&
        b.workState !== 'archived',
    );
    wsLeadSessionId = activeCoord?.sessionId;
    wsActiveDelegations = (ws.delegations ?? []).filter(
      (d) => d.matterId === matterId && !TERMINAL_DELEGATION_STATUSES.has(d.status),
    ).length;
  }

  return {
    targetSessionId: wsLeadSessionId ?? topoLeadSessionId ?? fallbackSessionId,
    matterTitle: wsTitle ?? topoTitle ?? fallbackTitle ?? matterId,
    activeDelegationCount: Math.max(wsActiveDelegations, topoActiveDelegations),
  };
}

export async function hasOpenDecisionForTurnOrBaseline(params: {
  store: CaptainStore;
  captainId: string;
  sessionId: string;
  matterId?: string;
  turnId?: string;
  minBaselineAt?: string;
  baselineTurnIds?: ReadonlySet<string>;
}): Promise<boolean> {
  const bySession = await params.store.listInboxItems({
    captainId: params.captainId,
    sessionId: params.sessionId,
    state: 'open',
    verdict: 'decision',
    limit: 20,
  });
  const byMatter = params.matterId
    ? await params.store.listInboxItems({
        captainId: params.captainId,
        matterId: params.matterId,
        state: 'open',
        verdict: 'decision',
        limit: 20,
      })
    : [];
  const combined = new Map([...bySession, ...byMatter].map((i) => [i.id, i]));
  const minMs = params.minBaselineAt ? Date.parse(params.minBaselineAt) : Number.NaN;
  for (const item of combined.values()) {
    if (item.sourceKind === 'captain') continue;
    if (params.baselineTurnIds?.has(item.sourceTurnId)) continue;
    if (params.turnId && item.sourceTurnId === params.turnId) return true;
    const createdMs = Date.parse(item.createdAt);
    if (Number.isFinite(minMs) && Number.isFinite(createdMs) && createdMs >= minMs) {
      return true;
    }
  }
  return false;
}
