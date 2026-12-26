import type { AttentionItem, Session } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPrincipal,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import {
  WORLD_MAX_BUILDING_DETAIL_SESSIONS,
  type WorldBuildingSessionsResponse,
} from './inspector-helpers.ts';
import type { WorldSessionReadRecord, WorldWorker } from './model.ts';
import { readSessionReadCursorsBatched } from './read-cursors.ts';
import { buildWorkerFromSession, resolveSessionGroupKey, workerPriority } from './world-builder.ts';

export {
  formatRelativeTime,
  isMeaningfulDeliverySummary,
  WORLD_MAX_BUILDING_DETAIL_SESSIONS,
  type WorldBuildingSessionsResponse,
} from './inspector-helpers.ts';

export function ownerFromPrincipal(principal?: PluginPrincipal): string {
  if (!principal || principal.role === 'admin') return 'default';
  return principal.id;
}

export function readCursorPrincipal(principal?: PluginPrincipal): string | undefined {
  if (!principal || principal.role === 'admin') return undefined;
  return principal.id;
}

export interface BuildBuildingSessionsInput {
  groupKey: string;
  sessions: readonly Session[];
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  attentionItems: readonly AttentionItem[];
  sessionReads?: readonly WorldSessionReadRecord[];
  readCursors?: Readonly<Record<string, string>>;
  queueCounts: ReadonlyMap<string, number>;
  activeTools?: ReadonlyMap<string, string>;
  nowMs: number;
  limit?: number;
}

export function buildBuildingSessionsDetail(
  input: BuildBuildingSessionsInput,
): WorldBuildingSessionsResponse {
  const maxItems = Math.max(1, Math.min(200, input.limit ?? WORLD_MAX_BUILDING_DETAIL_SESSIONS));
  const attentionBySession = new Map<string, AttentionItem[]>();
  for (const item of input.attentionItems) {
    if (!item.sessionId) continue;
    const bucket = attentionBySession.get(item.sessionId) ?? [];
    bucket.push(item);
    attentionBySession.set(item.sessionId, bucket);
  }
  const readMap = new Map((input.sessionReads ?? []).map((r) => [r.sessionId, r]));

  const matching: WorldWorker[] = [];
  for (const session of input.sessions) {
    const topo = input.topology.get(session.id);
    if (resolveSessionGroupKey(session, topo) !== input.groupKey) continue;
    matching.push(
      buildWorkerFromSession({
        session,
        topo,
        sessionAttentions: attentionBySession.get(session.id) ?? [],
        readRecord: readMap.get(session.id),
        readCursors: input.readCursors,
        queueCounts: input.queueCounts,
        activeTools: input.activeTools,
        nowMs: input.nowMs,
      }),
    );
  }

  matching.sort((a, b) => {
    const diff = workerPriority(b) - workerPriority(a);
    return diff !== 0 ? diff : Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });

  const counts = { leads: 0, attention: 0, working: 0, unread: 0, cooldown: 0, queued: 0 };
  for (const w of matching) {
    if (w.role === 'lead') counts.leads += 1;
    if (w.state === 'approval' || w.hasAttention) counts.attention += 1;
    if (w.state === 'working') counts.working += 1;
    if (w.unread && w.state !== 'working') counts.unread += 1;
    if (w.state === 'cooldown') counts.cooldown += 1;
    counts.queued += w.queuedCount;
  }

  return {
    groupKey: input.groupKey,
    totalSessions: matching.length,
    truncated: matching.length > maxItems,
    counts,
    workers: matching.slice(0, maxItems),
  };
}

export async function loadBuildingSessionsForRequest(input: {
  host: PierPluginServerHost;
  request: unknown;
  groupKey: string;
  listFallbackReads(ownerId: string): readonly WorldSessionReadRecord[];
  queueCounts: ReadonlyMap<string, number>;
  activeTools: ReadonlyMap<string, string>;
}): Promise<WorldBuildingSessionsResponse> {
  const { host, request, groupKey } = input;
  const principal = host.getRequestPrincipal(request);
  const ownerId = ownerFromPrincipal(principal);
  const principalId = readCursorPrincipal(principal);
  const nowMs = Date.now();
  const sessionList = host.listSessionsForRequest
    ? await host.listSessionsForRequest(request)
    : await host.listSessions();
  const visibleSessions = sessionList.sessions.filter((s) => !s.archived);
  const topology = host.readSessionTopologyOverview
    ? await host
        .readSessionTopologyOverview({ request, principal })
        .then((res) => res.items)
        .catch((err) => {
          console.debug('[pier-world] building-sessions topologyOverview degraded', err);
          return new Map<string, SessionTopologyInfo>();
        })
    : host.readSessionTopology
      ? await host.readSessionTopology()
      : new Map<string, SessionTopologyInfo>();
  const matchingIds = visibleSessions
    .filter((s) => resolveSessionGroupKey(s, topology.get(s.id)) === groupKey)
    .map((s) => s.id);
  const [attentionItems, readCursors] = await Promise.all([
    host.listAttention && matchingIds.length > 0
      ? host.listAttention({ principal, request, sessionIds: matchingIds })
      : Promise.resolve([] as readonly AttentionItem[]),
    host.readSessionReadCursors && matchingIds.length > 0
      ? readSessionReadCursorsBatched((opts) => host.readSessionReadCursors!(opts), {
          principalId,
          sessionIds: matchingIds,
        }).catch((err) => {
          console.debug('[pier-world] building-sessions readCursors degraded', err);
          return {} as Record<string, string>;
        })
      : Promise.resolve({} as Record<string, string>),
  ]);
  return buildBuildingSessionsDetail({
    groupKey,
    sessions: visibleSessions,
    topology,
    attentionItems,
    sessionReads: host.readSessionReadCursors ? [] : input.listFallbackReads(ownerId),
    readCursors,
    queueCounts: input.queueCounts,
    activeTools: input.activeTools,
    nowMs,
  });
}
