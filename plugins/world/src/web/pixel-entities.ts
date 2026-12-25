import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import {
  ISO_TILE_H,
  ISO_TILE_W,
  formatCooldownRemaining,
  isoToScreen,
  type IsoCamera,
} from './iso-math.ts';
import {
  drawAttentionAlert,
  drawBuildingLabel,
  drawCooldownReactor,
  drawPixelCharacter,
  drawQueueLine,
} from './pixel-characters.ts';
import { drawIsoDiamond } from './pixel-terrain.ts';
import { buildingSpriteId, drawAtlasSprite, getSpriteRect } from './sprite-atlas.ts';
import type { WorldPalette } from './themes.ts';

export interface RenderedBuildingHitBox {
  building: WorldBuilding;
  cx: number;
  cy: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface RenderedWorkerHitBox {
  building: WorldBuilding;
  worker: WorldWorker;
  cx: number;
  cy: number;
  radius: number;
}

/** Visual footprint width per evolution tier so Lv.1 -> Lv.4 growth feels dramatic and rewarding. */
const TIER_SPRITE_WIDTH: Readonly<Record<1 | 2 | 3 | 4, number>> = {
  1: 148,
  2: 170,
  3: 190,
  4: 214,
};

export function drawBuilding(
  ctx: CanvasRenderingContext2D,
  building: WorldBuilding,
  camera: IsoCamera,
  width: number,
  height: number,
  pal: WorldPalette,
  skin: WorldSkin,
  timeSec: number,
  nowMs: number,
  selected: boolean,
  hovered: boolean,
  atlas: HTMLImageElement | null,
  hoveredWorkerId: string | null = null,
): {
  buildingHit: RenderedBuildingHitBox;
  workerHits: RenderedWorkerHitBox[];
  roofTopY: number;
  screenX: number;
  screenY: number;
} {
  const z = camera.zoom;
  const pt = isoToScreen(building.gridX, building.gridY, camera, width, height);
  const spriteId = buildingSpriteId(skin, building.level);
  const rect = getSpriteRect(spriteId);
  const spriteW = TIER_SPRITE_WIDTH[building.level] * z;
  const spriteH = (rect.h / rect.w) * spriteW;

  // Isometric diamond bottom of our curated sprites rests right at ~96% of sprite height.
  const baseBottomY = pt.y + ISO_TILE_H * 0.85 * z;
  const drawX = pt.x - spriteW * 0.5;
  const drawY = baseBottomY - spriteH * 0.96;

  const statusColor =
    building.status === 'attention'
      ? pal.attentionGlow
      : building.status === 'cooldown'
        ? pal.cooldownGlow
        : building.status === 'active'
          ? pal.activeGlow
          : pal.idleGlow;

  // Ground glow halo beneath building footprint (subtle living pulse when active)
  const padW = spriteW * 0.52;
  const padH = padW * 0.5;
  const padCenterY = baseBottomY - padH * 0.86;
  ctx.save();
  drawIsoDiamond(ctx, pt.x, padCenterY + 2 * z, padW, padH);
  if (selected || hovered) {
    ctx.fillStyle = statusColor;
    ctx.globalAlpha = selected ? 0.34 : 0.22;
    ctx.fill();
    ctx.globalAlpha = 0.95;
    ctx.strokeStyle = statusColor;
    ctx.lineWidth = Math.max(1.8, 2.4 * z);
    ctx.stroke();
  } else if (building.activeCount > 0 || building.attentionCount > 0) {
    const pulse = 0.16 + 0.14 * Math.sin(timeSec * 3.0 + building.gridX);
    ctx.fillStyle = statusColor;
    ctx.globalAlpha = pulse;
    ctx.fill();
  } else {
    ctx.fillStyle = pal.shadow;
    ctx.globalAlpha = 0.45;
    ctx.fill();
  }
  ctx.restore();

  // Render high-craft 2.5D hand-painted building sprite
  if (atlas) {
    drawAtlasSprite(ctx, atlas, spriteId, drawX, drawY, spriteW, spriteH);
  } else {
    // Fast geometric placeholder before atlas completes initial decode
    const halfW = ISO_TILE_W * 0.5 * z;
    const halfH = ISO_TILE_H * 0.5 * z;
    drawIsoDiamond(ctx, pt.x, pt.y, halfW, halfH);
    ctx.fillStyle = pal.roofTop;
    ctx.fill();
  }

  // Cooldown reactor column on right flank
  if (building.cooldownCount > 0) {
    drawCooldownReactor(
      ctx,
      pt.x + spriteW * 0.44,
      baseBottomY - 12 * z,
      z,
      skin,
      timeSec,
      formatCooldownRemaining(building.earliestCooldownResetAt, nowMs),
    );
  }

  // Queued couriers / waiting guests lined up outside front gate
  if (building.queuedCount > 0) {
    drawQueueLine(
      ctx,
      pt.x - spriteW * 0.22,
      baseBottomY + 4 * z,
      building.queuedCount,
      z,
      skin,
      timeSec,
    );
  }

  // Arrange cute chibi characters along the front courtyard perimeter
  const workerHits: RenderedWorkerHitBox[] = [];
  const spread = spriteW * 0.28;
  const workerOffsets: ReadonlyArray<readonly [number, number]> = [
    [0, 6],
    [-spread * 0.85, -4],
    [spread * 0.85, -4],
    [-spread * 0.48, 12],
    [spread * 0.48, 12],
    [-spread * 1.15, -14],
    [spread * 1.15, -14],
    [0, 18],
  ];

  building.workers.forEach((worker, idx) => {
    const slot = workerOffsets[idx % workerOffsets.length]!;
    const walkPhase = timeSec * (worker.state === 'working' ? 4.4 : 1.6) + idx * 1.7;
    const wanderX = worker.state === 'working' ? Math.sin(walkPhase * 0.7) * 4 * z : 0;
    const wx = pt.x + slot[0] + wanderX;
    const wy = baseBottomY + slot[1] * z;
    drawPixelCharacter(
      ctx,
      wx,
      wy,
      z,
      worker,
      skin,
      timeSec + idx,
      worker.sessionId === hoveredWorkerId,
    );
    workerHits.push({
      building,
      worker,
      cx: wx,
      cy: wy - 20 * z,
      radius: 19 * z,
    });
  });

  // Bouncing attention exclamation badge above roof spire
  const roofTopY = drawY + 6 * z;
  if (building.attentionCount > 0) {
    drawAttentionAlert(ctx, pt.x, roofTopY - 10 * z, z, skin, building.attentionCount, timeSec);
  }

  // Clean LOD nameplate underneath courtyard
  if (z >= 0.62 || selected || hovered || building.attentionCount > 0) {
    drawBuildingLabel(ctx, pt.x, baseBottomY + 26 * z, building, pal, z, selected || hovered);
  }

  return {
    buildingHit: {
      building,
      cx: pt.x,
      cy: drawY + spriteH * 0.5,
      x1: drawX + spriteW * 0.08,
      y1: drawY + spriteH * 0.06,
      x2: drawX + spriteW * 0.92,
      y2: baseBottomY + 8 * z,
    },
    workerHits,
    roofTopY,
    screenX: pt.x,
    screenY: pt.y,
  };
}
