import { basename } from 'node:path';
import { agentName, type AttentionItem, type Session } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  WORLD_BUILDING_TIERS,
  WORLD_GRID_SIZE,
  WORLD_MAX_BUILDINGS,
  WORLD_MAX_TOTAL_WORKERS,
  WORLD_MAX_WORKERS_PER_BUILDING,
  type WorldBuilding,
  type WorldBuildingGrowthRecord,
  type WorldBuildingLayout,
  type WorldSessionReadRecord,
  type WorldWorker,
  type WorldWorkerState,
} from './model.ts';
import { classifyWorkPhase } from './work-phase.ts';

/**
 * Spacious 24x24 isometric city lots with >= 3-tile spacing between every building
 * and a wide central boulevard at x=11..12 / y=11..12 so buildings, workers, and labels never crowd.
 */
const GOLDEN_BUILDING_SLOTS: ReadonlyArray<readonly [number, number]> = [
  // Inner core ring (4 flagship lots framing the central plaza)
  [8, 8],
  [15, 8],
  [8, 15],
  [15, 15],
  // Mid-ring avenues (8 spacious lots)
  [4, 8],
  [19, 8],
  [8, 4],
  [15, 4],
  [4, 15],
  [19, 15],
  [8, 19],
  [15, 19],
  // Outer garden districts (12 spacious lots)
  [4, 4],
  [19, 4],
  [4, 19],
  [19, 19],
  [1, 9],
  [22, 9],
  [1, 14],
  [22, 14],
  [9, 1],
  [14, 1],
  [9, 22],
  [14, 22],
];

const ACTIVE_COOLDOWN_MAX_AHEAD_MS = 24 * 3600_000;
const RECENT_FAILURE_WINDOW_MS = 2 * 3600_000;
const RECENT_LEAD_UNREAD_MS = 30 * 60_000;

export function deriveWorkspaceTitle(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, '');
  if (!trimmed) return 'Workspace';
  return basename(trimmed) || trimmed;
}

export function resolveSessionGroupKey(session: Session, topo?: SessionTopologyInfo): string {
  return topo?.groupId ? `group:${topo.groupId}` : `cwd:${session.cwd || 'workspace'}`;
}

export function isActiveQuotaCooldown(session: Session, nowMs: number): boolean {
  const failure = session.lastFailure;
  if (!failure) return false;
  if (failure.kind !== 'quota_exhausted' && failure.kind !== 'rate_limited') return false;
  if (failure.resetsAt) {
    const resetMs = Date.parse(failure.resetsAt);
    if (Number.isFinite(resetMs)) {
      const remaining = resetMs - nowMs;
      return remaining > 0 && remaining <= ACTIVE_COOLDOWN_MAX_AHEAD_MS;
    }
  }
  const observed = Date.parse(failure.observedAt ?? session.updatedAt);
  return Number.isFinite(observed) && nowMs - observed <= RECENT_FAILURE_WINDOW_MS;
}

function classifyWorkerState(
  session: Session,
  hasAttention: boolean,
  cooldown: boolean,
): WorldWorkerState {
  if (session.activity.state === 'waiting-approval' || session.activity.state === 'waiting-input') {
    return 'approval';
  }
  if (session.activity.state === 'failed' && cooldown) {
    return 'cooldown';
  }
  if (session.activity.state === 'failed') return 'failed';
  if (session.activity.state === 'running' || (session.activity.waiting?.length ?? 0) > 0) {
    return 'working';
  }
  if (hasAttention) return 'approval';
  return 'idle';
}

function computeBuildingGrowth(input: {
  totalSessions: number;
  activeCount: number;
  kind: 'matter' | 'workspace' | 'overflow';
  earliestTimestampMs: number;
  nowMs: number;
  saved?: WorldBuildingGrowthRecord;
}): {
  level: 1 | 2 | 3 | 4;
  growthXp: number;
  nextLevelXp: number | null;
  growthProgress: number;
  ageDays: number;
  completedTurns: number;
} {
  const savedFirstMs = input.saved ? Date.parse(input.saved.firstSeenAt) : Number.NaN;
  const originMs =
    Number.isFinite(savedFirstMs) && savedFirstMs < input.earliestTimestampMs
      ? savedFirstMs
      : input.earliestTimestampMs;
  const ageDays = Math.max(1, Math.floor(Math.max(0, input.nowMs - originMs) / 86_400_000) + 1);
  const matterBonus = input.kind === 'matter' ? 60 : 0;
  const sessionScaleXp = input.totalSessions * 32 + input.activeCount * 20;
  const timeMaturityXp = Math.min(250, (ageDays - 1) * 28);
  const persistedXp = input.saved?.growthXp ?? 0;
  const growthXp = Math.round(matterBonus + sessionScaleXp + timeMaturityXp + persistedXp);

  let derivedLevel: 1 | 2 | 3 | 4 = 1;
  for (const tier of WORLD_BUILDING_TIERS) {
    if (growthXp >= tier.minXp) derivedLevel = tier.level;
  }
  // Building evolution never regresses below its persisted milestone tier.
  const level = Math.max(derivedLevel, input.saved?.maxLevel ?? 1) as 1 | 2 | 3 | 4;
  const currentTier = WORLD_BUILDING_TIERS[level - 1]!;
  const nextTier = WORLD_BUILDING_TIERS[level] ?? null;
  const growthProgress = nextTier
    ? Math.max(
        0,
        Math.min(
          1,
          (growthXp - currentTier.minXp) / Math.max(1, nextTier.minXp - currentTier.minXp),
        ),
      )
    : 1;

  return {
    level,
    growthXp,
    nextLevelXp: nextTier ? nextTier.minXp : null,
    growthProgress,
    ageDays,
    completedTurns: input.saved?.completedTurns ?? 0,
  };
}

export function workerPriority(worker: WorldWorker): number {
  let score = 0;
  if (worker.role === 'lead') score += 450;
  if (worker.state === 'approval') score += 300;
  else if (worker.unread) score += 270;
  else if (worker.state === 'cooldown') score += 240;
  else if (worker.state === 'working') score += 200;
  else if (worker.state === 'failed') score += 160;
  if (worker.queuedCount > 0) score += 80;
  return score;
}

export interface BuildSingleWorkerInput {
  session: Session;
  topo?: SessionTopologyInfo;
  sessionAttentions: readonly AttentionItem[];
  readRecord?: WorldSessionReadRecord;
  readCursors?: Readonly<Record<string, string>>;
  queueCounts: ReadonlyMap<string, number>;
  activeTools?: ReadonlyMap<string, string>;
  nowMs: number;
}

export function buildWorkerFromSession(input: BuildSingleWorkerInput): WorldWorker {
  const { session, topo, sessionAttentions, readRecord, readCursors, queueCounts, activeTools } =
    input;
  const cooldown = isActiveQuotaCooldown(session, input.nowMs);
  const hasAttention =
    (!cooldown && sessionAttentions.length > 0) ||
    session.activity.state === 'waiting-approval' ||
    session.activity.state === 'waiting-input';
  const state = classifyWorkerState(session, hasAttention, cooldown);
  const role: WorldWorker['role'] =
    topo?.role === 'lead'
      ? 'lead'
      : topo?.role === 'managed_child' || topo?.isManagedChild
        ? 'child'
        : 'member';
  const queuedCount = Math.max(session.activity.queuedCount ?? 0, queueCounts.get(session.id) ?? 0);
  const effectiveProvider = session.provider;
  const lastCompletedAt = session.lastCompletedAt ?? readRecord?.lastCompletedAt ?? undefined;
  const coreReadAt =
    readCursors && Object.hasOwn(readCursors, session.id) ? readCursors[session.id] : undefined;
  const lastReadAt = coreReadAt ?? readRecord?.lastReadAt ?? undefined;
  let unread = false;
  if (state !== 'working') {
    if (lastCompletedAt) {
      const compMs = Date.parse(lastCompletedAt);
      const readMs = lastReadAt ? Date.parse(lastReadAt) : Number.NaN;
      if (Number.isFinite(compMs) && (!Number.isFinite(readMs) || compMs > readMs)) {
        unread = true;
      }
    } else if (role === 'lead' && state === 'idle' && !lastReadAt) {
      const updMs = Date.parse(session.updatedAt);
      if (Number.isFinite(updMs) && input.nowMs - updMs <= RECENT_LEAD_UNREAD_MS) {
        unread = true;
      }
    }
  }
  const activeTool =
    state === 'working' ? (session.activity.activeTool ?? activeTools?.get(session.id)) : undefined;
  const workPhase =
    state === 'working' ? classifyWorkPhase(activeTool, session.activity.focus?.text) : undefined;
  return {
    sessionId: session.id,
    title: session.customTitle?.trim() || session.title || session.nativeId,
    agent: session.agent,
    agentLabel: agentName(session.agent, session.agentLabel),
    ...(session.model && { model: session.model }),
    ...(session.effort && { effort: session.effort }),
    ...(effectiveProvider && { provider: effectiveProvider }),
    role,
    state,
    ...(workPhase && { workPhase }),
    ...(activeTool && { activeTool }),
    ...(unread && { unread: true }),
    ...(lastCompletedAt && { lastCompletedAt }),
    ...(session.activity.focus?.text && { focusText: session.activity.focus.text }),
    ...(session.device?.name && { deviceName: session.device.name }),
    queuedCount,
    hasAttention,
    ...(sessionAttentions[0]?.summary && { attentionSummary: sessionAttentions[0].summary }),
    ...(cooldown &&
      session.lastFailure?.resetsAt && { cooldownResetsAt: session.lastFailure.resetsAt }),
    ...(cooldown && session.lastFailure?.detail && { cooldownReason: session.lastFailure.detail }),
    ...(topo?.accentColor && { topologyAccentColor: topo.accentColor }),
    ...(topo?.badge && { topologyBadge: topo.badge }),
    ...(topo?.parentSessionId && { parentSessionId: topo.parentSessionId }),
    ...(topo?.delegationStatus && { delegationStatus: topo.delegationStatus }),
    ...(topo?.goalSummary && { goalSummary: topo.goalSummary }),
    ...(topo?.groupSummary && { groupSummary: topo.groupSummary }),
    updatedAt: session.updatedAt,
  };
}

function buildingPriority(building: WorldBuilding): number {
  let score = 0;
  if (building.attentionCount > 0) score += 450;
  if (building.leadWorker?.role === 'lead' && building.leadWorker.unread) score += 380;
  if (building.activeCount > 0) score += 320;
  if (building.leadWorker?.role === 'lead') score += 140;
  if (building.cooldownCount > 0) score += 220;
  if (building.queuedCount > 0) score += 150;
  score += Math.min(building.totalSessions, 20) * 5;
  return score;
}

export interface BuildWorldBuildingsInput {
  sessions: readonly Session[];
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  attentionItems: readonly AttentionItem[];
  savedLayouts: readonly WorldBuildingLayout[];
  savedGrowth?: readonly WorldBuildingGrowthRecord[];
  sessionReads?: readonly WorldSessionReadRecord[];
  /** Unified cross-device read cursors from Core `host.readSessionReadCursors`. */
  readCursors?: Readonly<Record<string, string>>;
  queueCounts: ReadonlyMap<string, number>;
  activeTools?: ReadonlyMap<string, string>;
  nowMs: number;
}

export interface BuiltWorldBuildings {
  buildings: WorldBuilding[];
  totalBuildings: number;
  activeWorkersTotal: number;
  attentionTotal: number;
  queuedTotal: number;
  cooldownTotal: number;
  leadCount: number;
  workingLeads: number;
  unreadLeads: number;
}

export function buildWorldBuildings(input: BuildWorldBuildingsInput): BuiltWorldBuildings {
  const attentionBySession = new Map<string, AttentionItem[]>();
  for (const item of input.attentionItems) {
    if (!item.sessionId) continue;
    const bucket = attentionBySession.get(item.sessionId) ?? [];
    bucket.push(item);
    attentionBySession.set(item.sessionId, bucket);
  }

  const groups = new Map<
    string,
    { groupKey: string; title: string; kind: 'matter' | 'workspace'; sessions: Session[] }
  >();
  for (const session of input.sessions) {
    const topo = input.topology.get(session.id);
    const groupKey = topo?.groupId ? `group:${topo.groupId}` : `cwd:${session.cwd || 'workspace'}`;
    const title = topo?.groupTitle?.trim() || deriveWorkspaceTitle(session.cwd);
    const kind: 'matter' | 'workspace' = topo?.groupId ? 'matter' : 'workspace';
    const existing = groups.get(groupKey);
    if (existing) existing.sessions.push(session);
    else groups.set(groupKey, { groupKey, title, kind, sessions: [session] });
  }

  const layoutMap = new Map(input.savedLayouts.map((l) => [l.groupKey, l]));
  const growthMap = new Map((input.savedGrowth ?? []).map((g) => [g.groupKey, g]));
  const readMap = new Map((input.sessionReads ?? []).map((r) => [r.sessionId, r]));
  const rawBuildings: WorldBuilding[] = [];

  for (const group of groups.values()) {
    const workers: WorldWorker[] = group.sessions.map((session) =>
      buildWorkerFromSession({
        session,
        topo: input.topology.get(session.id),
        sessionAttentions: attentionBySession.get(session.id) ?? [],
        readRecord: readMap.get(session.id),
        readCursors: input.readCursors,
        queueCounts: input.queueCounts,
        activeTools: input.activeTools,
        nowMs: input.nowMs,
      }),
    );

    workers.sort((a, b) => {
      const diff = workerPriority(b) - workerPriority(a);
      return diff !== 0 ? diff : Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });

    const leadWorker = workers.find((w) => w.role === 'lead') ?? workers[0];
    const activeCount = workers.filter((w) => w.state === 'working').length;
    const attentionCount = workers.filter((w) => w.state === 'approval' || w.hasAttention).length;
    const cooldownWorkers = workers.filter((w) => w.state === 'cooldown');
    const queuedCount = workers.reduce((sum, w) => sum + w.queuedCount, 0);
    const resetTimestamps = cooldownWorkers
      .map((w) => w.cooldownResetsAt)
      .filter((v): v is string => Boolean(v))
      .sort();
    const status: WorldBuilding['status'] =
      attentionCount > 0
        ? 'attention'
        : cooldownWorkers.length > 0
          ? 'cooldown'
          : activeCount > 0
            ? 'active'
            : 'idle';
    const latestUpdate = workers.reduce(
      (latest, w) => (Date.parse(w.updatedAt) > Date.parse(latest) ? w.updatedAt : latest),
      workers[0]?.updatedAt ?? new Date(input.nowMs).toISOString(),
    );
    const earliestMs = workers.reduce((minMs, w) => {
      const ts = Date.parse(w.updatedAt);
      return Number.isFinite(ts) && ts < minMs ? ts : minMs;
    }, input.nowMs);
    const growth = computeBuildingGrowth({
      totalSessions: workers.length,
      activeCount,
      kind: group.kind,
      earliestTimestampMs: earliestMs,
      nowMs: input.nowMs,
      saved: growthMap.get(group.groupKey),
    });

    const groupSummary =
      workers.find((w) => w.role === 'lead' && w.groupSummary)?.groupSummary ??
      workers.find((w) => w.groupSummary)?.groupSummary;

    rawBuildings.push({
      id: group.groupKey,
      groupKey: group.groupKey,
      title: group.title,
      ...(groupSummary && { groupSummary }),
      kind: group.kind,
      level: growth.level,
      growthXp: growth.growthXp,
      nextLevelXp: growth.nextLevelXp,
      growthProgress: growth.growthProgress,
      ageDays: growth.ageDays,
      completedTurns: growth.completedTurns,
      gridX: 0,
      gridY: 0,
      customPlaced: layoutMap.has(group.groupKey),
      ...(leadWorker && { leadWorker }),
      workers: workers.slice(0, WORLD_MAX_WORKERS_PER_BUILDING),
      totalSessions: workers.length,
      activeCount,
      attentionCount,
      queuedCount,
      cooldownCount: cooldownWorkers.length,
      ...(resetTimestamps[0] && { earliestCooldownResetAt: resetTimestamps[0] }),
      status,
      updatedAt: latestUpdate,
    });
  }

  rawBuildings.sort((a, b) => {
    const diff = buildingPriority(b) - buildingPriority(a);
    return diff !== 0 ? diff : Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });

  const selected = rawBuildings.slice(0, WORLD_MAX_BUILDINGS);
  if (rawBuildings.length > WORLD_MAX_BUILDINGS) {
    const overflow = rawBuildings.slice(WORLD_MAX_BUILDINGS);
    const overflowSessions = overflow.reduce((s, b) => s + b.totalSessions, 0);
    const overflowActive = overflow.reduce((s, b) => s + b.activeCount, 0);
    const overflowAttention = overflow.reduce((s, b) => s + b.attentionCount, 0);
    const overflowQueued = overflow.reduce((s, b) => s + b.queuedCount, 0);
    const overflowCooldown = overflow.reduce((s, b) => s + b.cooldownCount, 0);
    const overflowGrowth = computeBuildingGrowth({
      totalSessions: overflowSessions,
      activeCount: overflowActive,
      kind: 'overflow',
      earliestTimestampMs: input.nowMs,
      nowMs: input.nowMs,
      saved: growthMap.get('overflow:hub'),
    });
    selected[WORLD_MAX_BUILDINGS - 1] = {
      id: 'overflow:hub',
      groupKey: 'overflow:hub',
      title: `+${overflow.length} 归档枢纽`,
      kind: 'overflow',
      level: overflowGrowth.level,
      growthXp: overflowGrowth.growthXp,
      nextLevelXp: overflowGrowth.nextLevelXp,
      growthProgress: overflowGrowth.growthProgress,
      ageDays: overflowGrowth.ageDays,
      completedTurns: overflowGrowth.completedTurns,
      gridX: 0,
      gridY: 0,
      customPlaced: layoutMap.has('overflow:hub'),
      workers: overflow.flatMap((b) => b.workers).slice(0, WORLD_MAX_WORKERS_PER_BUILDING),
      totalSessions: overflowSessions,
      activeCount: overflowActive,
      attentionCount: overflowAttention,
      queuedCount: overflowQueued,
      cooldownCount: overflowCooldown,
      status:
        overflowAttention > 0
          ? 'attention'
          : overflowCooldown > 0
            ? 'cooldown'
            : overflowActive > 0
              ? 'active'
              : 'idle',
      updatedAt: overflow[0]?.updatedAt ?? new Date(input.nowMs).toISOString(),
    };
  }

  assignBuildingGridSlots(selected, layoutMap);
  enforceWorkerBudget(selected);

  const leadWorkers = selected
    .filter((b) => b.kind !== 'overflow')
    .flatMap((b) => b.workers.filter((w) => w.role === 'lead'));

  return {
    buildings: selected,
    totalBuildings: rawBuildings.length,
    activeWorkersTotal: rawBuildings.reduce((s, b) => s + b.activeCount, 0),
    attentionTotal: rawBuildings.reduce((s, b) => s + b.attentionCount, 0),
    queuedTotal: rawBuildings.reduce((s, b) => s + b.queuedCount, 0),
    cooldownTotal: rawBuildings.reduce((s, b) => s + b.cooldownCount, 0),
    leadCount: leadWorkers.length,
    workingLeads: leadWorkers.filter((w) => w.state === 'working').length,
    unreadLeads: leadWorkers.filter((w) => Boolean(w.unread)).length,
  };
}

function assignBuildingGridSlots(
  buildings: WorldBuilding[],
  layoutMap: ReadonlyMap<string, WorldBuildingLayout>,
): void {
  const occupied = new Set<string>();
  for (const building of buildings) {
    const custom = layoutMap.get(building.groupKey);
    if (
      custom &&
      custom.gridX >= 0 &&
      custom.gridX < WORLD_GRID_SIZE &&
      custom.gridY >= 0 &&
      custom.gridY < WORLD_GRID_SIZE
    ) {
      const key = `${custom.gridX},${custom.gridY}`;
      if (!occupied.has(key)) {
        building.gridX = custom.gridX;
        building.gridY = custom.gridY;
        building.customPlaced = true;
        occupied.add(key);
        continue;
      }
    }
    building.customPlaced = false;
  }

  const pickNextFreeSlot = (preferOuter: boolean): readonly [number, number] => {
    const slots = preferOuter ? [...GOLDEN_BUILDING_SLOTS].reverse() : GOLDEN_BUILDING_SLOTS;
    for (const slot of slots) {
      const key = `${slot[0]},${slot[1]}`;
      if (!occupied.has(key)) {
        occupied.add(key);
        return slot;
      }
    }
    for (let y = 1; y < WORLD_GRID_SIZE - 1; y += 3) {
      for (let x = 1; x < WORLD_GRID_SIZE - 1; x += 3) {
        const key = `${x},${y}`;
        if (!occupied.has(key)) {
          occupied.add(key);
          return [x, y];
        }
      }
    }
    return [0, 0];
  };

  for (const building of buildings) {
    if (building.customPlaced) continue;
    const [gx, gy] = pickNextFreeSlot(building.kind === 'overflow');
    building.gridX = gx;
    building.gridY = gy;
  }
}

function enforceWorkerBudget(buildings: WorldBuilding[]): void {
  let budget = WORLD_MAX_TOTAL_WORKERS;
  const allocated: WorldWorker[][] = buildings.map(() => []);
  const queues: WorldWorker[][] = buildings.map((b) => [...b.workers]);

  // Pass 1a: Guarantee every non-overflow building at least 1 top worker (Lead first)
  // so no rendered matter/workspace building is ever starved to zero workers.
  for (let i = 0; i < buildings.length && budget > 0; i += 1) {
    if (buildings[i]!.kind === 'overflow') continue;
    const first = queues[i]!.shift();
    if (first) {
      allocated[i]!.push(first);
      budget -= 1;
    }
  }

  // Pass 1b: Guarantee any additional Lead Commanders across multi-lead matters.
  for (let i = 0; i < buildings.length && budget > 0; i += 1) {
    if (buildings[i]!.kind === 'overflow') continue;
    const q = queues[i]!;
    while (budget > 0 && q.length > 0 && q[0]!.role === 'lead') {
      allocated[i]!.push(q.shift()!);
      budget -= 1;
    }
  }

  // Pass 2: Distribute remaining worker slots round-robin in building priority order.
  let progressed = true;
  while (budget > 0 && progressed) {
    progressed = false;
    for (let i = 0; i < buildings.length && budget > 0; i += 1) {
      const next = queues[i]!.shift();
      if (next) {
        allocated[i]!.push(next);
        budget -= 1;
        progressed = true;
      }
    }
  }

  for (let i = 0; i < buildings.length; i += 1) {
    buildings[i]!.workers = allocated[i]!;
  }
}
