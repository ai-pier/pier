import type { WorldBuilding, WorldSkin, WorldSnapshot } from '../model.ts';
import type { WorldLandmarkKind } from '../world-capability-types.ts';
import type { GridCoord, IsoCamera, ScreenPoint } from './iso-math.ts';
import type { WorldEffectsPool } from './particle-pool.ts';
import type { RenderedBuildingHitBox, RenderedWorkerHitBox } from './pixel-entities.ts';
import type { RenderedLandmarkHitBox } from './pixel-landmarks.ts';
import { isoIslandSceneRenderer } from './scenes/iso-island-scene.ts';
import { oceanRaftSceneRenderer } from './scenes/ocean-raft-scene.ts';

export interface WorldSceneRenderInput {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  camera: IsoCamera;
  snapshot: WorldSnapshot | null;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  timeSec: number;
  nowMs: number;
  selectedBuildingId: string | null;
  hoverBuildingId: string | null;
  hoverWorkerId: string | null;
  hoverLandmarkKind?: WorldLandmarkKind | null;
  hoverSlot: GridCoord | null;
  dragTargetSlot: GridCoord | null;
  editMode: boolean;
  leadsOnly: boolean;
  isEn: boolean;
  atlas: HTMLImageElement | null;
}

export interface WorldSceneRenderer {
  readonly id: 'iso-island' | 'ocean-raft';
  defaultCamera(width: number, height: number): IsoCamera;
  overviewCamera(width: number, height: number): IsoCamera;
  focusBuildingCamera(
    building: WorldBuilding,
    width: number,
    height: number,
    currentZoom: number,
  ): IsoCamera;
  screenToSlot(
    x: number,
    y: number,
    camera: IsoCamera,
    width: number,
    height: number,
  ): GridCoord | null;
  clampSlot(slot: GridCoord): GridCoord;
  buildingAnchorToScreen(
    building: WorldBuilding,
    camera: IsoCamera,
    width: number,
    height: number,
  ): ScreenPoint;
  renderFrame(input: WorldSceneRenderInput): {
    buildingHits: RenderedBuildingHitBox[];
    workerHits: RenderedWorkerHitBox[];
    landmarkHits: RenderedLandmarkHitBox[];
  };
  emitAmbientParticles(input: {
    snapshot: WorldSnapshot | null;
    camera: IsoCamera;
    width: number;
    height: number;
    skin: WorldSkin;
    theme: 'light' | 'dark';
    effects: WorldEffectsPool;
  }): void;
}

export function getSceneRenderer(skin: WorldSkin): WorldSceneRenderer {
  if (skin === 'raft') return oceanRaftSceneRenderer;
  return isoIslandSceneRenderer;
}
