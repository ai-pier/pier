import { WORLD_GRID_SIZE, type WorldBuilding } from '../../model.ts';
import type { GridCoord, IsoCamera, ScreenPoint } from '../iso-math.ts';

/**
 * Radial modular raft topology centered around the permanent Seawater Filter hub (0, 0).
 * Unlike the 24x24 isometric land grid, modules organically snap into concentric floating rings
 * connected by swaying plank/rope bridges, while staying 100% compatible with SQLite (gridX, gridY).
 */

const RAFT_RING_SLOTS: ReadonlyArray<readonly [number, number]> = [
  // Inner ring (6 snug modular pontoons directly bridged to the Central Seawater Filter)
  [-1, -1],
  [1, -1],
  [-2, 0],
  [2, 0],
  [-1, 1],
  [1, 1],
  // Mid ring (10 expanded salvage decks)
  [0, -2],
  [-2, -2],
  [2, -2],
  [-3, -1],
  [3, -1],
  [-3, 1],
  [3, 1],
  [-2, 2],
  [2, 2],
  [0, 2],
  // Outer ark ring (8 frontier ocean platforms)
  [-1, -3],
  [1, -3],
  [-4, 0],
  [4, 0],
  [-3, -2],
  [3, -2],
  [-1, 3],
  [1, 3],
];

const RAFT_UNIT_X = 156;
const RAFT_UNIT_Y = 112;
const RAFT_ORIGIN_GRID = 12;

export interface PlacedRaftModule {
  building: WorldBuilding;
  rx: number;
  ry: number;
  screen: ScreenPoint;
  parentScreen: ScreenPoint;
  phase: number;
}

export function raftUnitToScreen(
  rx: number,
  ry: number,
  camera: IsoCamera,
  width: number,
  height: number,
): ScreenPoint {
  const z = camera.zoom;
  const cx = width * 0.5 + camera.offsetX;
  const cy = height * 0.48 + camera.offsetY;
  // Subtle organic isometric stagger so modules read like interlocking hexagonal ocean rafts
  const staggerX = (Math.abs(Math.round(ry)) % 2) * 14;
  return {
    x: cx + (rx * RAFT_UNIT_X + staggerX) * z,
    y: cy + ry * RAFT_UNIT_Y * z,
  };
}

export function screenToRaftGridSlot(
  x: number,
  y: number,
  camera: IsoCamera,
  width: number,
  height: number,
): GridCoord | null {
  const z = Math.max(0.25, camera.zoom);
  const cx = width * 0.5 + camera.offsetX;
  const cy = height * 0.48 + camera.offsetY;
  const ry = Math.round((y - cy) / (RAFT_UNIT_Y * z));
  const staggerX = (Math.abs(ry) % 2) * 14;
  const rx = Math.round(((x - cx) / z - staggerX) / RAFT_UNIT_X);
  // Keep central (0,0) reserved for the Seawater Filter Master Tower
  if (rx === 0 && ry === 0) return null;
  const gx = RAFT_ORIGIN_GRID + rx;
  const gy = RAFT_ORIGIN_GRID + ry;
  if (gx < 0 || gx >= WORLD_GRID_SIZE || gy < 0 || gy >= WORLD_GRID_SIZE) return null;
  return { gx, gy };
}

export function clampRaftGridSlot(slot: GridCoord): GridCoord {
  const gx = Math.max(1, Math.min(WORLD_GRID_SIZE - 2, Math.round(slot.gx)));
  const gy = Math.max(1, Math.min(WORLD_GRID_SIZE - 2, Math.round(slot.gy)));
  if (gx === RAFT_ORIGIN_GRID && gy === RAFT_ORIGIN_GRID) {
    return { gx: RAFT_ORIGIN_GRID + 1, gy: RAFT_ORIGIN_GRID };
  }
  return { gx, gy };
}

export function resolveBuildingRaftCoord(
  building: WorldBuilding,
  index: number,
): readonly [number, number] {
  if (building.customPlaced) {
    const rx = building.gridX - RAFT_ORIGIN_GRID;
    const ry = building.gridY - RAFT_ORIGIN_GRID;
    if (rx !== 0 || ry !== 0) return [rx, ry];
  }
  const preset = RAFT_RING_SLOTS[index % RAFT_RING_SLOTS.length]!;
  return preset;
}

export function computeRaftLayout(
  buildings: readonly WorldBuilding[],
  camera: IsoCamera,
  width: number,
  height: number,
): {
  hubScreen: ScreenPoint;
  modules: PlacedRaftModule[];
} {
  const hubScreen = raftUnitToScreen(0, 0, camera, width, height);
  const rawPlaced = buildings.map((building, idx) => {
    const [rx, ry] = resolveBuildingRaftCoord(building, idx);
    const screen = raftUnitToScreen(rx, ry, camera, width, height);
    const phase = ((rx * 13 + ry * 29 + idx * 7) & 31) * 0.25;
    return { building, rx, ry, screen, phase };
  });

  // Connect each module by rope bridge to the nearest closer-to-center raft (or the central hub)
  const modules: PlacedRaftModule[] = rawPlaced.map((item) => {
    const distSelf = Math.hypot(item.rx, item.ry);
    let bestParent = hubScreen;
    let bestDist = distSelf;
    if (distSelf > 1.7) {
      for (const cand of rawPlaced) {
        if (cand === item) continue;
        const candHubDist = Math.hypot(cand.rx, cand.ry);
        if (candHubDist >= distSelf - 0.1) continue;
        const d = Math.hypot(item.rx - cand.rx, item.ry - cand.ry);
        if (d < bestDist + 0.35) {
          bestDist = d;
          bestParent = cand.screen;
        }
      }
    }
    return { ...item, parentScreen: bestParent };
  });

  return { hubScreen, modules };
}

export function defaultRaftCamera(width: number, height: number): IsoCamera {
  const minDim = Math.min(width, height);
  const zoom = minDim < 500 ? 0.66 : minDim < 760 ? 0.84 : 0.96;
  return { offsetX: 0, offsetY: 12, zoom };
}

export function overviewRaftCamera(width: number, height: number): IsoCamera {
  const fitX = (width - 60) / (RAFT_UNIT_X * 9.2);
  const fitY = (height - 96) / (RAFT_UNIT_Y * 7.6);
  const zoom = Math.max(0.42, Math.min(0.95, Math.min(fitX, fitY)));
  return { offsetX: 0, offsetY: 10, zoom };
}
