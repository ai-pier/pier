import {
  formatFeedEventLabel,
  type WorldBuilding,
  type WorldFeedEvent,
  type WorldSkin,
  type WorldSnapshot,
  type WorldWorker,
} from '../model.ts';
import type { WorldLandmarkKind } from '../world-capability-types.ts';
import {
  isoToScreen,
  isInsideGrid,
  screenToIso,
  type GridCoord,
  type IsoCamera,
  type ScreenPoint,
} from './iso-math.ts';
import type { WorldEffectsPool } from './particle-pool.ts';
import {
  drawBuilding,
  type RenderedBuildingHitBox,
  type RenderedWorkerHitBox,
} from './pixel-entities.ts';
import { getWorldPalette, type WorldPalette } from './themes.ts';

export interface WorldEngineTelemetry {
  rafActive: boolean;
  fps: number;
  frameTimeMs: number;
  dpr: number;
  renderedBuildings: number;
  renderedWorkers: number;
  particles: number;
  sleepReason: 'running' | 'inactive' | 'hidden' | 'idle-sleep';
}

export interface HoveredWorkerInfo {
  building: WorldBuilding;
  worker: WorldWorker;
  x: number;
  y: number;
}

export interface WorldCanvasCallbacks {
  onSelectBuilding(building: WorldBuilding | null): void;
  onSelectWorker(building: WorldBuilding, worker: WorldWorker): void;
  onSelectLandmark?(kind: WorldLandmarkKind): void;
  onMoveBuilding(building: WorldBuilding, gridX: number, gridY: number): void;
  onHoverWorker?(hovered: HoveredWorkerInfo | null): void;
  onTelemetry?(telemetry: WorldEngineTelemetry): void;
}

export function hitTestBuilding(
  buildingHits: readonly RenderedBuildingHitBox[],
  x: number,
  y: number,
): WorldBuilding | null {
  for (let i = buildingHits.length - 1; i >= 0; i -= 1) {
    const box = buildingHits[i]!;
    if (x >= box.x1 && x <= box.x2 && y >= box.y1 && y <= box.y2) {
      return box.building;
    }
  }
  return null;
}

export function hitTestWorker(
  workerHits: readonly RenderedWorkerHitBox[],
  x: number,
  y: number,
): RenderedWorkerHitBox | null {
  for (let i = workerHits.length - 1; i >= 0; i -= 1) {
    const hit = workerHits[i]!;
    const dx = x - hit.cx;
    const dy = y - hit.cy;
    if (dx * dx + dy * dy <= hit.radius * hit.radius) {
      return hit;
    }
  }
  return null;
}

export function resolveCanvasHover(input: {
  x: number;
  y: number;
  width: number;
  height: number;
  camera: IsoCamera;
  editMode: boolean;
  buildingHits: readonly RenderedBuildingHitBox[];
  workerHits: readonly RenderedWorkerHitBox[];
}): {
  hoverBuildingId: string | null;
  hoverWorker: HoveredWorkerInfo | null;
  hoverTile: GridCoord | null;
  cursor: string;
} {
  const hitW = input.editMode ? null : hitTestWorker(input.workerHits, input.x, input.y);
  const hitB = hitW ? hitW.building : hitTestBuilding(input.buildingHits, input.x, input.y);
  const tile = screenToIso(input.x, input.y, input.camera, input.width, input.height);
  const hoverTile = isInsideGrid(tile) ? tile : null;
  const cursor = input.editMode && hitB ? 'grab' : hitW || hitB ? 'pointer' : 'default';
  return {
    hoverBuildingId: hitB?.id ?? null,
    hoverWorker: hitW
      ? { building: hitW.building, worker: hitW.worker, x: hitW.cx, y: hitW.cy }
      : null,
    hoverTile,
    cursor,
  };
}

export function renderVisibleBuildings(input: {
  ctx: CanvasRenderingContext2D;
  buildings: readonly WorldBuilding[];
  camera: IsoCamera;
  width: number;
  height: number;
  pal: WorldPalette;
  skin: WorldSkin;
  simTimeSec: number;
  nowMs: number;
  selectedBuildingId: string | null;
  hoverBuildingId: string | null;
  hoverWorkerId: string | null;
  leadsOnly?: boolean;
  isEn?: boolean;
  atlas: HTMLImageElement | null;
}): {
  buildingHits: RenderedBuildingHitBox[];
  workerHits: RenderedWorkerHitBox[];
} {
  const sorted = [...input.buildings].sort((a, b) => a.gridX + a.gridY - (b.gridX + b.gridY));
  const buildingHits: RenderedBuildingHitBox[] = [];
  const workerHits: RenderedWorkerHitBox[] = [];
  const cullPad = 140 * input.camera.zoom;

  for (const building of sorted) {
    const approx = isoToScreen(
      building.gridX,
      building.gridY,
      input.camera,
      input.width,
      input.height,
    );
    if (
      approx.x < -cullPad ||
      approx.x > input.width + cullPad ||
      approx.y < -cullPad ||
      approx.y > input.height + cullPad
    ) {
      continue;
    }
    const rendered = drawBuilding(
      input.ctx,
      building,
      input.camera,
      input.width,
      input.height,
      input.pal,
      input.skin,
      input.simTimeSec,
      input.nowMs,
      building.id === input.selectedBuildingId,
      building.id === input.hoverBuildingId,
      input.atlas,
      input.hoverWorkerId,
      Boolean(input.leadsOnly),
      Boolean(input.isEn),
    );
    buildingHits.push(rendered.buildingHit);
    workerHits.push(...rendered.workerHits);
  }
  return { buildingHits, workerHits };
}

export function emitBuildingAmbientParticles(input: {
  snapshot: WorldSnapshot | null;
  camera: IsoCamera;
  width: number;
  height: number;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  effects: WorldEffectsPool;
}): void {
  const { snapshot, camera, width, height, skin, theme, effects } = input;
  if (!snapshot) return;
  const pal = getWorldPalette(skin, theme);
  const z = camera.zoom;

  for (const building of snapshot.buildings) {
    const pt = isoToScreen(building.gridX, building.gridY, camera, width, height);
    if (building.activeCount > 0 && Math.random() < 0.65) {
      effects.spawnParticle({
        kind: skin === 'cyber' ? 'spark' : 'steam',
        x: pt.x + (Math.random() - 0.5) * 18 * z,
        y: pt.y - (26 + building.level * 8) * z,
        vx: (Math.random() - 0.5) * (skin === 'cyber' ? 26 : 8),
        vy: skin === 'cyber' ? -24 - Math.random() * 14 : -16 - Math.random() * 10,
        maxLife: skin === 'cyber' ? 0.65 : 1.15,
        size: skin === 'cyber' ? 2.4 : 3.4,
        color:
          skin === 'cyber'
            ? pal.sparkColors[Math.floor(Math.random() * pal.sparkColors.length)]!
            : 'rgba(255, 247, 237, 0.85)',
      });
    }
    if (building.cooldownCount > 0 && Math.random() < 0.7) {
      effects.spawnParticle({
        kind: 'steam',
        x: pt.x + 36 * z,
        y: pt.y - 18 * z,
        vx: (Math.random() - 0.5) * 6,
        vy: -18 - Math.random() * 8,
        maxLife: 1.0,
        size: 3.2,
        color: skin === 'cyber' ? '#e9d5ff' : '#fed7aa',
      });
    }
  }
}

export function spawnFeedFloaters(input: {
  events: readonly WorldFeedEvent[];
  seenIds: Set<string>;
  snapshot: WorldSnapshot | null;
  camera: IsoCamera;
  width: number;
  height: number;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  showFloatingText: boolean;
  effects: WorldEffectsPool;
  anchorToScreen?(building: WorldBuilding): ScreenPoint;
}): Set<string> {
  const {
    events,
    seenIds,
    snapshot,
    camera,
    width,
    height,
    skin,
    theme,
    isEn,
    showFloatingText,
    effects,
    anchorToScreen,
  } = input;
  if (!showFloatingText) {
    for (const ev of events) seenIds.add(ev.id);
    return seenIds;
  }

  const isInitial = seenIds.size === 0;
  const pal = getWorldPalette(skin, theme);
  let spawned = 0;

  for (const ev of events) {
    if (seenIds.has(ev.id)) continue;
    seenIds.add(ev.id);
    if (isInitial || spawned >= 3) continue;

    const building =
      (ev.sessionId
        ? snapshot?.buildings.find((b) => b.workers.some((w) => w.sessionId === ev.sessionId))
        : undefined) ?? snapshot?.buildings[0];
    const pt =
      building && anchorToScreen
        ? anchorToScreen(building)
        : isoToScreen(building?.gridX ?? 4, building?.gridY ?? 4, camera, width, height);
    const text = formatFeedEventLabel(ev, skin, isEn);

    effects.spawnFloater({
      x: pt.x,
      y: pt.y - 52 * camera.zoom - spawned * 18,
      text,
      color: ev.creditsDelta > ev.xpDelta ? pal.floaterCredit : pal.floaterXp,
      bg: pal.badgeBg,
    });

    for (let i = 0; i < 6; i += 1) {
      const angle = (Math.PI * 2 * i) / 6;
      effects.spawnParticle({
        kind: skin === 'raft' ? 'bubble' : skin === 'farm' ? 'coin' : 'spark',
        x: pt.x,
        y: pt.y - 36 * camera.zoom,
        vx: Math.cos(angle) * 28,
        vy: Math.sin(angle) * 22 - 18,
        maxLife: 0.9,
        size: 3,
        color: pal.sparkColors[i % pal.sparkColors.length]!,
      });
    }
    spawned += 1;
  }

  if (seenIds.size > 160) {
    return new Set(events.map((e) => e.id));
  }
  return seenIds;
}
