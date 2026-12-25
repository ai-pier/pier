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
): {
  buildingHit: RenderedBuildingHitBox;
  workerHits: RenderedWorkerHitBox[];
  roofTopY: number;
  screenX: number;
  screenY: number;
} {
  const z = camera.zoom;
  const pt = isoToScreen(building.gridX, building.gridY, camera, width, height);
  const halfW = ISO_TILE_W * 0.44 * z;
  const halfH = ISO_TILE_H * 0.44 * z;
  const stories = building.level;
  const wallH = (20 + stories * 11) * z;

  const statusColor =
    building.status === 'attention'
      ? pal.attentionGlow
      : building.status === 'cooldown'
        ? pal.cooldownGlow
        : building.status === 'active'
          ? pal.activeGlow
          : pal.idleGlow;

  ctx.save();
  drawIsoDiamond(ctx, pt.x, pt.y + 1 * z, halfW * 1.12, halfH * 1.12);
  ctx.fillStyle = selected || hovered ? statusColor : pal.shadow;
  ctx.globalAlpha = selected ? 0.34 : hovered ? 0.24 : 0.7;
  ctx.fill();
  if (selected || hovered) {
    ctx.globalAlpha = 1;
    ctx.strokeStyle = statusColor;
    ctx.lineWidth = Math.max(1.5, 2.2 * z);
    ctx.stroke();
  }
  ctx.restore();

  const leftX = pt.x - halfW;
  const rightX = pt.x + halfW;
  const frontY = pt.y + halfH;
  const backY = pt.y - halfH;

  ctx.fillStyle = pal.wallLeft;
  ctx.beginPath();
  ctx.moveTo(leftX, pt.y);
  ctx.lineTo(pt.x, frontY);
  ctx.lineTo(pt.x, frontY - wallH);
  ctx.lineTo(leftX, pt.y - wallH);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = pal.wallRight;
  ctx.beginPath();
  ctx.moveTo(pt.x, frontY);
  ctx.lineTo(rightX, pt.y);
  ctx.lineTo(rightX, pt.y - wallH);
  ctx.lineTo(pt.x, frontY - wallH);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = 'rgba(15, 23, 42, 0.32)';
  ctx.lineWidth = Math.max(1, 1.1 * z);
  ctx.beginPath();
  ctx.moveTo(pt.x, frontY);
  ctx.lineTo(pt.x, frontY - wallH);
  ctx.stroke();

  const windowRows = Math.min(3, stories);
  for (let r = 0; r < windowRows; r += 1) {
    const wy = frontY - (12 + r * 11) * z;
    for (let c = 0; c < 2; c += 1) {
      const lit = building.activeCount > 0 || (r === 0 && (c === 0 || building.totalSessions > 1));
      const flicker =
        lit && building.activeCount > 0
          ? 0.8 + 0.2 * Math.sin(timeSec * 5 + r * 2 + c + building.gridX)
          : 1;
      ctx.save();
      ctx.globalAlpha = flicker;
      ctx.fillStyle = lit ? pal.windowLit : pal.windowDim;
      const lwx = pt.x - (11 + c * 12) * z;
      const lwy = wy - (5 + c * 5) * z;
      ctx.fillRect(
        Math.round(lwx),
        Math.round(lwy),
        Math.max(3, Math.round(6 * z)),
        Math.max(3, Math.round(5 * z)),
      );
      const rwx = pt.x + (5 + c * 12) * z;
      const rwy = wy - (5 + c * 5) * z;
      ctx.fillRect(
        Math.round(rwx),
        Math.round(rwy),
        Math.max(3, Math.round(6 * z)),
        Math.max(3, Math.round(5 * z)),
      );
      ctx.restore();
    }
  }

  const roofCenterY = pt.y - wallH;
  if (skin === 'cyber') {
    drawCyberRoof(
      ctx,
      pt.x,
      roofCenterY,
      frontY,
      halfW,
      halfH,
      z,
      stories,
      building.activeCount > 0,
      pal,
      statusColor,
      timeSec,
    );
  } else {
    drawFarmRoof(ctx, pt.x, leftX, rightX, frontY, backY, wallH, roofCenterY, z, stories, pal);
  }

  if (building.cooldownCount > 0) {
    drawCooldownReactor(
      ctx,
      rightX + 8 * z,
      pt.y + 4 * z,
      z,
      skin,
      timeSec,
      formatCooldownRemaining(building.earliestCooldownResetAt, nowMs),
    );
  }

  if (building.queuedCount > 0) {
    drawQueueLine(ctx, pt.x - 16 * z, frontY + 8 * z, building.queuedCount, z, skin, timeSec);
  }

  const workerHits: RenderedWorkerHitBox[] = [];
  const workerOffsets: ReadonlyArray<readonly [number, number]> = [
    [0, 10],
    [-22, 4],
    [22, 4],
    [-12, 16],
    [13, 16],
    [-28, -4],
    [28, -4],
    [0, 21],
  ];

  building.workers.forEach((worker, idx) => {
    const slot = workerOffsets[idx % workerOffsets.length]!;
    const walkPhase = timeSec * (worker.state === 'working' ? 5.2 : 1.8) + idx * 1.7;
    const wanderX = worker.state === 'working' ? Math.sin(walkPhase) * 3.5 * z : 0;
    const bounceY =
      worker.state === 'working'
        ? Math.abs(Math.sin(walkPhase * 1.4)) * -2.6 * z
        : Math.sin(walkPhase) * -0.8 * z;
    const wx = pt.x + slot[0] * z + wanderX;
    const wy = frontY + slot[1] * z + bounceY;
    drawPixelCharacter(ctx, wx, wy, z, worker, skin, timeSec + idx);
    workerHits.push({
      building,
      worker,
      cx: wx,
      cy: wy - 7 * z,
      radius: 11 * z,
    });
  });

  const roofTopY = roofCenterY - (skin === 'cyber' ? 24 : 28) * z;
  if (building.attentionCount > 0) {
    drawAttentionAlert(ctx, pt.x, roofTopY - 8 * z, z, skin, building.attentionCount, timeSec);
  }

  // LOD label clarity: in wide overview zoom (< 0.68), only show labels for emphasized or attention buildings
  if (z >= 0.68 || selected || hovered || building.attentionCount > 0) {
    drawBuildingLabel(ctx, pt.x, frontY + 25 * z, building, pal, z, selected || hovered);
  }

  return {
    buildingHit: {
      building,
      cx: pt.x,
      cy: pt.y - wallH * 0.4,
      x1: leftX - 4 * z,
      y1: roofTopY - 6 * z,
      x2: rightX + 4 * z,
      y2: frontY + 12 * z,
    },
    workerHits,
    roofTopY,
    screenX: pt.x,
    screenY: pt.y,
  };
}

function drawCyberRoof(
  ctx: CanvasRenderingContext2D,
  cx: number,
  roofCenterY: number,
  frontY: number,
  halfW: number,
  halfH: number,
  z: number,
  stories: number,
  isActive: boolean,
  pal: WorldPalette,
  statusColor: string,
  timeSec: number,
): void {
  drawIsoDiamond(ctx, cx, roofCenterY, halfW, halfH);
  ctx.fillStyle = pal.roofTop;
  ctx.fill();
  ctx.strokeStyle = pal.roofTrim;
  ctx.lineWidth = Math.max(1.2, 1.6 * z);
  ctx.stroke();

  drawIsoDiamond(ctx, cx, roofCenterY, halfW * 0.56, halfH * 0.56);
  ctx.fillStyle = isActive ? pal.roofAccent : pal.windowDim;
  ctx.globalAlpha = isActive ? 0.55 + 0.25 * Math.sin(timeSec * 3.5) : 0.45;
  ctx.fill();
  ctx.globalAlpha = 1;

  if (stories >= 2) {
    const antX = cx + 8 * z;
    const antY = roofCenterY - 4 * z;
    ctx.fillStyle = pal.roofTrim;
    ctx.fillRect(
      Math.round(antX),
      Math.round(antY - 14 * z),
      Math.max(2, Math.round(2 * z)),
      Math.round(14 * z),
    );
    ctx.fillStyle = statusColor;
    ctx.fillRect(
      Math.round(antX - 2 * z),
      Math.round(antY - 16 * z),
      Math.round(5 * z),
      Math.round(4 * z),
    );
  }
  if (stories >= 3 && isActive) {
    const holoLift = Math.sin(timeSec * 3.2) * 2.5 * z;
    ctx.save();
    ctx.strokeStyle = pal.roofAccent;
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = Math.max(1.2, 1.6 * z);
    drawIsoDiamond(ctx, cx, roofCenterY - 10 * z + holoLift, halfW * 0.42, halfH * 0.42);
    ctx.stroke();
    ctx.restore();
  }

  ctx.fillStyle = '#0f172a';
  ctx.fillRect(
    Math.round(cx - 16 * z),
    Math.round(frontY - 14 * z),
    Math.round(8 * z),
    Math.round(9 * z),
  );
  ctx.fillStyle = isActive ? pal.roofTrim : pal.idleGlow;
  ctx.fillRect(
    Math.round(cx - 16 * z),
    Math.round(frontY - 15 * z),
    Math.round(8 * z),
    Math.max(1.5, Math.round(2 * z)),
  );
}

function drawFarmRoof(
  ctx: CanvasRenderingContext2D,
  cx: number,
  leftX: number,
  rightX: number,
  frontY: number,
  backY: number,
  wallH: number,
  roofCenterY: number,
  z: number,
  stories: number,
  pal: WorldPalette,
): void {
  const ridgeH = (14 + stories * 2) * z;
  const peakTop = { x: cx, y: roofCenterY - ridgeH };
  const frontEave = { x: cx, y: frontY - wallH + 2 * z };
  const leftEave = { x: leftX - 3 * z, y: roofCenterY + 1 * z };
  const rightEave = { x: rightX + 3 * z, y: roofCenterY + 1 * z };
  const backEave = { x: cx, y: backY - wallH - 1 * z };

  ctx.fillStyle = pal.roofTop;
  ctx.beginPath();
  ctx.moveTo(leftEave.x, leftEave.y);
  ctx.lineTo(frontEave.x, frontEave.y);
  ctx.lineTo(peakTop.x, peakTop.y);
  ctx.lineTo(backEave.x, backEave.y);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = pal.roofTrim;
  ctx.beginPath();
  ctx.moveTo(frontEave.x, frontEave.y);
  ctx.lineTo(rightEave.x, rightEave.y);
  ctx.lineTo(backEave.x, backEave.y);
  ctx.lineTo(peakTop.x, peakTop.y);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = '#fef3c7';
  ctx.lineWidth = Math.max(1.2, 1.5 * z);
  ctx.beginPath();
  ctx.moveTo(leftEave.x, leftEave.y);
  ctx.lineTo(frontEave.x, frontEave.y);
  ctx.lineTo(rightEave.x, rightEave.y);
  ctx.stroke();

  ctx.fillStyle = '#78350f';
  ctx.fillRect(
    Math.round(cx - 16 * z),
    Math.round(frontY - 14 * z),
    Math.round(8 * z),
    Math.round(10 * z),
  );
  for (let s = 0; s < 5; s += 1) {
    ctx.fillStyle = s % 2 === 0 ? '#dc2626' : '#fef3c7';
    const ax = cx - (24 - s * 4.4) * z;
    const ay = frontY - (17 - s * 2.1) * z;
    ctx.fillRect(Math.round(ax), Math.round(ay), Math.round(4.6 * z), Math.round(4.6 * z));
  }

  ctx.fillStyle = '#9a3412';
  ctx.fillRect(
    Math.round(cx + 8 * z),
    Math.round(roofCenterY - ridgeH - 3 * z),
    Math.round(6 * z),
    Math.round(11 * z),
  );
  ctx.fillStyle = '#fef3c7';
  ctx.fillRect(
    Math.round(cx + 7 * z),
    Math.round(roofCenterY - ridgeH - 4 * z),
    Math.round(8 * z),
    Math.max(2, Math.round(2 * z)),
  );
}
