import { basename } from 'node:path';
import { agentName, type AttentionItem, type Session } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  WORLD_GRID_SIZE,
  WORLD_MAX_BUILDINGS,
  WORLD_MAX_TOTAL_WORKERS,
  WORLD_MAX_WORKERS_PER_BUILDING,
  type WorldBuilding,
  type WorldBuildingLayout,
  type WorldWorker,
  type WorldWorkerState,
} from './model.ts';

/** Curated isometric lots leaving a central crossroad promenade at x=4 / y=4. */
const GOLDEN_BUILDING_SLOTS: ReadonlyArray<readonly [number, number]> = [
  [2, 2],
  [6, 2],
  [2, 6],
  [6, 6],
  [1, 3],
  [7, 3],
  [3, 1],
  [5, 1],
  [1, 5],
  [7, 5],
  [3, 7],
  [5, 7],
  [1, 1],
  [7, 1],
  [1, 7],
  [7, 7],
  [0, 2],
  [8, 2],
  [0, 6],
  [8, 6],
  [2, 0],
  [6, 0],
  [2, 8],
  [6, 8],
];

function deriveWorkspaceTitle(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, '');
  if (!trimmed) return 'Workspace';
  return basename(trimmed) || trimmed;
}

export function isQuotaOrRateFailure(session: Session): boolean {
  const kind = session.lastFailure?.kind;
  return kind === 'quota_exhausted' || kind === 'rate_limited';
}

function classifyWorkerState(session: Session, hasAttention: boolean): WorldWorkerState {
  if (session.activity.state === 'waiting-approval' || session.activity.state === 'waiting-input') {
    return 'approval';
  }
  if (session.activity.state === 'failed' && isQuotaOrRateFailure(session)) {
    return 'cooldown';
  }
  if (session.activity.state === 'failed') return 'failed';
  if (session.activity.state === 'running' || (session.activity.waiting?.length ?? 0) > 0) {
    return 'working';
  }
  if (hasAttention) return 'approval';
  return 'idle';
}

function computeBuildingLevel(totalSessions: number, activeCount: number): 1 | 2 | 3 | 4 {
  if (totalSessions >= 6 || activeCount >= 4) return 4;
  if (totalSessions >= 4 || activeCount >= 2) return 3;
  if (totalSessions >= 2 || activeCount >= 1) return 2;
  return 1;
}

function workerPriority(worker: WorldWorker): number {
  let score = 0;
  if (worker.role === 'lead') score += 400;
  if (worker.state === 'approval') score += 300;
  else if (worker.state === 'cooldown') score += 240;
  else if (worker.state === 'working') score += 200;
  else if (worker.state === 'failed') score += 160;
  if (worker.queuedCount > 0) score += 80;
  return score;
}

function buildingPriority(building: WorldBuilding): number {
  let score = 0;
  if (building.attentionCount > 0) score += 400;
  if (building.activeCount > 0) score += 300;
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
  queueCounts: ReadonlyMap<string, number>;
  nowMs: number;
}

export interface BuiltWorldBuildings {
  buildings: WorldBuilding[];
  totalBuildings: number;
  activeWorkersTotal: number;
  attentionTotal: number;
  queuedTotal: number;
  cooldownTotal: number;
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
  const rawBuildings: WorldBuilding[] = [];

  for (const group of groups.values()) {
    const workers: WorldWorker[] = group.sessions.map((session) => {
      const topo = input.topology.get(session.id);
      const sessionAttentions = attentionBySession.get(session.id) ?? [];
      const cooldown = isQuotaOrRateFailure(session);
      const hasAttention =
        (!cooldown && sessionAttentions.length > 0) ||
        session.activity.state === 'waiting-approval' ||
        session.activity.state === 'waiting-input';
      const state = classifyWorkerState(session, hasAttention);
      const role: WorldWorker['role'] =
        topo?.role === 'lead'
          ? 'lead'
          : topo?.role === 'managed_child' || topo?.isManagedChild
            ? 'child'
            : 'member';
      const queuedCount = input.queueCounts.get(session.id) ?? 0;
      return {
        sessionId: session.id,
        title: session.customTitle?.trim() || session.title || session.nativeId,
        agent: session.agent,
        agentLabel: agentName(session.agent, session.agentLabel),
        role,
        state,
        ...(session.activity.focus?.text && { focusText: session.activity.focus.text }),
        ...(session.device?.name && { deviceName: session.device.name }),
        queuedCount,
        hasAttention,
        ...(sessionAttentions[0]?.summary && { attentionSummary: sessionAttentions[0].summary }),
        ...(cooldown &&
          session.lastFailure?.resetsAt && { cooldownResetsAt: session.lastFailure.resetsAt }),
        ...(cooldown &&
          session.lastFailure?.detail && { cooldownReason: session.lastFailure.detail }),
        updatedAt: session.updatedAt,
      };
    });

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

    rawBuildings.push({
      id: group.groupKey,
      groupKey: group.groupKey,
      title: group.title,
      kind: group.kind,
      level: computeBuildingLevel(workers.length, activeCount),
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
    selected[WORLD_MAX_BUILDINGS - 1] = {
      id: 'overflow:hub',
      groupKey: 'overflow:hub',
      title: `+${overflow.length} Logistics Hub`,
      kind: 'overflow',
      level: computeBuildingLevel(overflowSessions, overflowActive),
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

  return {
    buildings: selected,
    totalBuildings: rawBuildings.length,
    activeWorkersTotal: rawBuildings.reduce((s, b) => s + b.activeCount, 0),
    attentionTotal: rawBuildings.reduce((s, b) => s + b.attentionCount, 0),
    queuedTotal: rawBuildings.reduce((s, b) => s + b.queuedCount, 0),
    cooldownTotal: rawBuildings.reduce((s, b) => s + b.cooldownCount, 0),
  };
}

function assignBuildingGridSlots(
  buildings: WorldBuilding[],
  layoutMap: ReadonlyMap<string, WorldBuildingLayout>,
): void {
  const occupied = new Set<string>();
  for (const building of buildings) {
    const custom = layoutMap.get(building.groupKey);
    if (custom) {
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

  const pickNextFreeSlot = (): readonly [number, number] => {
    for (const slot of GOLDEN_BUILDING_SLOTS) {
      const key = `${slot[0]},${slot[1]}`;
      if (!occupied.has(key)) {
        occupied.add(key);
        return slot;
      }
    }
    for (let y = 0; y < WORLD_GRID_SIZE; y += 1) {
      for (let x = 0; x < WORLD_GRID_SIZE; x += 1) {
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
    const [gx, gy] = pickNextFreeSlot();
    building.gridX = gx;
    building.gridY = gy;
  }
}

function enforceWorkerBudget(buildings: WorldBuilding[]): void {
  let budget = WORLD_MAX_TOTAL_WORKERS;
  for (const building of buildings) {
    if (budget <= 0) {
      building.workers = [];
    } else if (building.workers.length > budget) {
      building.workers = building.workers.slice(0, budget);
      budget = 0;
    } else {
      budget -= building.workers.length;
    }
  }
}
