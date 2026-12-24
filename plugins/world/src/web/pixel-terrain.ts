import { WORLD_GRID_SIZE, type WorldDeviceBeacon, type WorldSkin } from '../model.ts';
import { ISO_TILE_H, ISO_TILE_W, isoToScreen, type GridCoord, type IsoCamera } from './iso-math.ts';
import type { WorldPalette } from './themes.ts';

export function drawIsoDiamond(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
): void {
  ctx.beginPath();
  ctx.moveTo(cx, cy - halfH);
  ctx.lineTo(cx + halfW, cy);
  ctx.lineTo(cx, cy + halfH);
  ctx.lineTo(cx - halfW, cy);
  ctx.closePath();
}

export function drawBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  pal: WorldPalette,
  skin: WorldSkin,
  theme: 'light' | 'dark',
  timeSec: number,
): void {
  const grad = ctx.createLinearGradient(0, 0, 0, height);
  grad.addColorStop(0, pal.skyTop);
  grad.addColorStop(1, pal.skyBottom);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Twinkling pixel stars (dark mode) or soft clouds/grid dots (light mode)
  ctx.save();
  for (let i = 0; i < 28; i += 1) {
    const sx = ((i * 197 + 53) % 997) / 997;
    const sy = ((i * 313 + 71) % 541) / 541;
    const px = Math.round(sx * width);
    const py = Math.round(sy * height * 0.58);
    const twinkle = 0.45 + 0.55 * Math.sin(timeSec * 1.8 + i * 1.3);
    ctx.globalAlpha = theme === 'dark' ? twinkle * 0.85 : 0.35;
    ctx.fillStyle = pal.starColor;
    const size = i % 5 === 0 ? 3 : 2;
    ctx.fillRect(px, py, size, size);
  }

  if (skin === 'farm' && theme === 'light') {
    // Crisp drifting pixel clouds
    ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.globalAlpha = 1;
    for (let c = 0; c < 4; c += 1) {
      const baseX = ((c * 340 + timeSec * (6 + c * 2)) % (width + 180)) - 90;
      const baseY = 44 + (c % 2) * 34;
      const rx = Math.round(baseX);
      ctx.fillRect(rx, baseY, 56, 12);
      ctx.fillRect(rx + 10, baseY - 8, 34, 8);
      ctx.fillRect(rx + 20, baseY - 14, 18, 6);
    }
  }
  ctx.restore();
}

export function drawFloatingIslandTerrain(
  ctx: CanvasRenderingContext2D,
  camera: IsoCamera,
  width: number,
  height: number,
  pal: WorldPalette,
  skin: WorldSkin,
  timeSec: number,
  hoverTile: GridCoord | null,
  dragTargetTile: GridCoord | null,
  editMode: boolean,
): void {
  const halfW = ISO_TILE_W * 0.5 * camera.zoom;
  const halfH = ISO_TILE_H * 0.5 * camera.zoom;
  const slabDepth = Math.round(20 * camera.zoom);

  // Outer floating island 3D cliff thickness
  const topCorner = isoToScreen(0, 0, camera, width, height);
  const rightCorner = isoToScreen(WORLD_GRID_SIZE - 1, 0, camera, width, height);
  const bottomCorner = isoToScreen(WORLD_GRID_SIZE - 1, WORLD_GRID_SIZE - 1, camera, width, height);
  const leftCorner = isoToScreen(0, WORLD_GRID_SIZE - 1, camera, width, height);

  const pLeft = { x: leftCorner.x - halfW, y: leftCorner.y };
  const pBottom = { x: bottomCorner.x, y: bottomCorner.y + halfH };
  const pRight = { x: rightCorner.x + halfW, y: rightCorner.y };

  // Soft drop shadow beneath floating island
  ctx.save();
  ctx.fillStyle = pal.shadow;
  ctx.beginPath();
  ctx.moveTo(topCorner.x, topCorner.y - halfH + slabDepth + 14 * camera.zoom);
  ctx.lineTo(pRight.x, pRight.y + slabDepth + 16 * camera.zoom);
  ctx.lineTo(pBottom.x, pBottom.y + slabDepth + 18 * camera.zoom);
  ctx.lineTo(pLeft.x, pLeft.y + slabDepth + 16 * camera.zoom);
  ctx.closePath();
  ctx.fill();

  // Left slab face
  ctx.fillStyle = pal.islandSideLeft;
  ctx.beginPath();
  ctx.moveTo(pLeft.x, pLeft.y);
  ctx.lineTo(pBottom.x, pBottom.y);
  ctx.lineTo(pBottom.x, pBottom.y + slabDepth);
  ctx.lineTo(pLeft.x, pLeft.y + slabDepth);
  ctx.closePath();
  ctx.fill();

  // Right slab face
  ctx.fillStyle = pal.islandSideRight;
  ctx.beginPath();
  ctx.moveTo(pBottom.x, pBottom.y);
  ctx.lineTo(pRight.x, pRight.y);
  ctx.lineTo(pRight.x, pRight.y + slabDepth);
  ctx.lineTo(pBottom.x, pBottom.y + slabDepth);
  ctx.closePath();
  ctx.fill();

  // Crisp upper lip edge
  ctx.strokeStyle = pal.islandLip;
  ctx.lineWidth = Math.max(1.5, 2 * camera.zoom);
  ctx.beginPath();
  ctx.moveTo(pLeft.x, pLeft.y + 1);
  ctx.lineTo(pBottom.x, pBottom.y + 1);
  ctx.lineTo(pRight.x, pRight.y + 1);
  ctx.stroke();
  ctx.restore();

  // Draw isometric grid tiles
  for (let gy = 0; gy < WORLD_GRID_SIZE; gy += 1) {
    for (let gx = 0; gx < WORLD_GRID_SIZE; gx += 1) {
      const pt = isoToScreen(gx, gy, camera, width, height);
      const isCenterPlaza = (gx === 4 || gx === 5) && (gy === 4 || gy === 5);
      const isRoad = gx === 4 || gy === 4;
      const isPond = skin === 'farm' && gx === 8 && (gy === 8 || gy === 9);
      const isWheat = skin === 'farm' && (gx === 0 || gx === 1) && (gy === 8 || gy === 9);

      drawIsoDiamond(ctx, pt.x, pt.y, halfW, halfH);
      if (isPond) {
        ctx.fillStyle = pal.waterFill;
      } else if (isCenterPlaza) {
        ctx.fillStyle = pal.plazaFill;
      } else if (isRoad) {
        ctx.fillStyle = pal.roadFill;
      } else {
        ctx.fillStyle = (gx + gy) % 2 === 0 ? pal.tileA : pal.tileB;
      }
      ctx.fill();

      ctx.strokeStyle = editMode ? pal.roofTrim : pal.tileStroke;
      ctx.lineWidth = editMode ? 0.9 : 0.7;
      ctx.stroke();

      // Road detail stripes / glowing data conduit
      if (isRoad && !isCenterPlaza) {
        ctx.save();
        ctx.strokeStyle = pal.roadStripe;
        ctx.globalAlpha = skin === 'cyber' ? 0.55 + 0.25 * Math.sin(timeSec * 3 + gx + gy) : 0.45;
        ctx.lineWidth = Math.max(1, 2 * camera.zoom);
        ctx.beginPath();
        if (gx === 4) {
          ctx.moveTo(pt.x - halfW * 0.25, pt.y - halfH * 0.25);
          ctx.lineTo(pt.x + halfW * 0.25, pt.y + halfH * 0.25);
        } else {
          ctx.moveTo(pt.x - halfW * 0.25, pt.y + halfH * 0.25);
          ctx.lineTo(pt.x + halfW * 0.25, pt.y - halfH * 0.25);
        }
        ctx.stroke();
        ctx.restore();
      }

      // Pond shimmer pixels
      if (isPond) {
        const wave = Math.sin(timeSec * 2.5 + gx + gy) * 3 * camera.zoom;
        ctx.fillStyle = pal.waterHighlight;
        ctx.fillRect(
          Math.round(pt.x - 7 * camera.zoom + wave),
          Math.round(pt.y - 2 * camera.zoom),
          Math.round(10 * camera.zoom),
          Math.max(2, Math.round(2 * camera.zoom)),
        );
        ctx.fillRect(
          Math.round(pt.x + 2 * camera.zoom - wave),
          Math.round(pt.y + 4 * camera.zoom),
          Math.round(7 * camera.zoom),
          Math.max(2, Math.round(2 * camera.zoom)),
        );
      }

      // Golden pixel wheat rows in farm skin
      if (isWheat) {
        const sway = Math.sin(timeSec * 2.2 + gx * 1.4 + gy) * 1.6 * camera.zoom;
        ctx.fillStyle = '#eab308';
        for (let r = -2; r <= 2; r += 1) {
          const wx = Math.round(pt.x + r * 6 * camera.zoom + sway);
          const wy = Math.round(pt.y - 6 * camera.zoom + Math.abs(r) * 2 * camera.zoom);
          ctx.fillRect(
            wx,
            wy,
            Math.max(2, Math.round(3 * camera.zoom)),
            Math.round(9 * camera.zoom),
          );
          ctx.fillStyle = '#fef08a';
          ctx.fillRect(
            wx,
            wy,
            Math.max(2, Math.round(3 * camera.zoom)),
            Math.max(2, Math.round(3 * camera.zoom)),
          );
          ctx.fillStyle = '#eab308';
        }
      }

      // Hover or drag drop target highlight
      const isDragTarget = dragTargetTile && dragTargetTile.gx === gx && dragTargetTile.gy === gy;
      const isHovered = hoverTile && hoverTile.gx === gx && hoverTile.gy === gy;
      if (isDragTarget || (editMode && isHovered)) {
        drawIsoDiamond(ctx, pt.x, pt.y, halfW - 1, halfH - 0.5);
        ctx.fillStyle = isDragTarget ? 'rgba(56, 189, 248, 0.32)' : 'rgba(251, 191, 36, 0.22)';
        ctx.fill();
        ctx.strokeStyle = isDragTarget ? '#38bdf8' : '#fbbf24';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }
  }

  // Central landmark ornament (Cyber Nexus Core vs Farm Cozy Fountain/Signpost)
  drawCentralLandmark(ctx, camera, width, height, pal, skin, timeSec);
}

function drawCentralLandmark(
  ctx: CanvasRenderingContext2D,
  camera: IsoCamera,
  width: number,
  height: number,
  pal: WorldPalette,
  skin: WorldSkin,
  timeSec: number,
): void {
  const center = isoToScreen(4.5, 4.5, camera, width, height);
  const z = camera.zoom;
  const pulse = 0.65 + 0.35 * Math.sin(timeSec * 3.1);

  ctx.save();
  if (skin === 'cyber') {
    // Glowing holographic core ring at plaza center
    drawIsoDiamond(ctx, center.x, center.y, 26 * z, 13 * z);
    ctx.fillStyle = pal.plazaGlow;
    ctx.fill();
    ctx.strokeStyle = pal.roofTrim;
    ctx.lineWidth = Math.max(1.5, 2 * z);
    ctx.stroke();

    // Floating holographic diamond crystal
    const bob = Math.sin(timeSec * 2.8) * 3.5 * z;
    const cy = center.y - 18 * z + bob;
    ctx.fillStyle = pal.roofAccent;
    ctx.globalAlpha = 0.85 * pulse + 0.15;
    ctx.beginPath();
    ctx.moveTo(center.x, cy - 12 * z);
    ctx.lineTo(center.x + 8 * z, cy);
    ctx.lineTo(center.x, cy + 10 * z);
    ctx.lineTo(center.x - 8 * z, cy);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(
      Math.round(center.x - 2 * z),
      Math.round(cy - 5 * z),
      Math.round(3 * z),
      Math.round(4 * z),
    );
  } else {
    // Cozy sunlit stone fountain with water splash
    drawIsoDiamond(ctx, center.x, center.y, 24 * z, 12 * z);
    ctx.fillStyle = '#cbd5e1';
    ctx.fill();
    drawIsoDiamond(ctx, center.x, center.y, 17 * z, 8.5 * z);
    ctx.fillStyle = pal.waterFill;
    ctx.fill();
    // Center spout
    ctx.fillStyle = '#94a3b8';
    ctx.fillRect(
      Math.round(center.x - 3 * z),
      Math.round(center.y - 12 * z),
      Math.round(6 * z),
      Math.round(12 * z),
    );
    // Animated water droplets
    ctx.fillStyle = pal.waterHighlight;
    const dropOffset = (timeSec * 14) % 8;
    ctx.fillRect(
      Math.round(center.x - 6 * z),
      Math.round(center.y - (13 - dropOffset) * z),
      Math.round(3 * z),
      Math.round(3 * z),
    );
    ctx.fillRect(
      Math.round(center.x + 4 * z),
      Math.round(center.y - (11 - ((dropOffset + 4) % 8)) * z),
      Math.round(3 * z),
      Math.round(3 * z),
    );
  }
  ctx.restore();
}

export function drawCornerDecorations(
  ctx: CanvasRenderingContext2D,
  camera: IsoCamera,
  width: number,
  height: number,
  pal: WorldPalette,
  skin: WorldSkin,
  devices: readonly WorldDeviceBeacon[],
  occupiedTiles: ReadonlySet<string>,
  timeSec: number,
): void {
  const z = camera.zoom;
  const decorSpots: ReadonlyArray<{
    gx: number;
    gy: number;
    kind: 'beacon' | 'tree' | 'windmill' | 'lamp';
  }> = [
    { gx: 0, gy: 4, kind: 'beacon' },
    { gx: 9, gy: 0, kind: 'windmill' },
    { gx: 0, gy: 7, kind: 'tree' },
    { gx: 9, gy: 5, kind: 'tree' },
    { gx: 5, gy: 9, kind: 'tree' },
    { gx: 3, gy: 4, kind: 'lamp' },
    { gx: 5, gy: 4, kind: 'lamp' },
  ];

  decorSpots.forEach((spot, idx) => {
    if (occupiedTiles.has(`${spot.gx},${spot.gy}`)) return;
    const pt = isoToScreen(spot.gx, spot.gy, camera, width, height);

    if (spot.kind === 'lamp') {
      // Cozy street lamp / cyber neon bollard lining the central promenade
      ctx.fillStyle = skin === 'cyber' ? '#334155' : '#5c4033';
      ctx.fillRect(
        Math.round(pt.x - 1.5 * z),
        Math.round(pt.y - 16 * z),
        Math.max(2, Math.round(3 * z)),
        Math.round(16 * z),
      );
      const glow = 0.65 + 0.35 * Math.sin(timeSec * 2.4 + idx);
      ctx.save();
      ctx.fillStyle = skin === 'cyber' ? pal.propAccent : '#fde047';
      ctx.globalAlpha = glow;
      ctx.fillRect(
        Math.round(pt.x - 3 * z),
        Math.round(pt.y - 19 * z),
        Math.round(6 * z),
        Math.round(4 * z),
      );
      ctx.restore();
      return;
    }

    if (skin === 'cyber') {
      const online = devices[idx]?.online ?? idx === 0;
      // Cyber relay tower & energy pylon
      ctx.fillStyle = pal.propPrimary;
      ctx.fillRect(
        Math.round(pt.x - 4 * z),
        Math.round(pt.y - 26 * z),
        Math.round(8 * z),
        Math.round(24 * z),
      );
      ctx.fillStyle = online ? pal.propSecondary : pal.idleGlow;
      ctx.fillRect(
        Math.round(pt.x - 2 * z),
        Math.round(pt.y - 34 * z),
        Math.round(4 * z),
        Math.round(10 * z),
      );
      if (online) {
        const ring = ((timeSec * 1.4 + idx * 0.4) % 1) * 16 * z;
        ctx.save();
        ctx.strokeStyle = pal.propAccent;
        ctx.globalAlpha = 1 - ring / (16 * z);
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y - 34 * z, ring + 2 * z, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    } else if (spot.kind === 'windmill') {
      // Cute rotating pixel farm windmill
      ctx.fillStyle = '#e7d3ad';
      ctx.fillRect(
        Math.round(pt.x - 8 * z),
        Math.round(pt.y - 28 * z),
        Math.round(16 * z),
        Math.round(28 * z),
      );
      ctx.fillStyle = '#b91c1c';
      ctx.fillRect(
        Math.round(pt.x - 9 * z),
        Math.round(pt.y - 34 * z),
        Math.round(18 * z),
        Math.round(7 * z),
      );
      ctx.save();
      ctx.translate(pt.x, pt.y - 25 * z);
      ctx.rotate(timeSec * 1.1);
      ctx.fillStyle = '#fef3c7';
      ctx.fillRect(-2 * z, -16 * z, 4 * z, 32 * z);
      ctx.fillRect(-16 * z, -2 * z, 32 * z, 4 * z);
      ctx.restore();
    } else {
      // Layered pixel pine/blossom tree
      ctx.fillStyle = '#78350f';
      ctx.fillRect(
        Math.round(pt.x - 3 * z),
        Math.round(pt.y - 8 * z),
        Math.round(6 * z),
        Math.round(10 * z),
      );
      const leafMain = idx % 2 === 0 ? pal.propPrimary : pal.propSecondary;
      const leafTop = idx % 2 === 0 ? pal.propSecondary : '#f9a8d4';
      ctx.fillStyle = leafMain;
      ctx.fillRect(
        Math.round(pt.x - 11 * z),
        Math.round(pt.y - 18 * z),
        Math.round(22 * z),
        Math.round(11 * z),
      );
      ctx.fillStyle = leafTop;
      ctx.fillRect(
        Math.round(pt.x - 8 * z),
        Math.round(pt.y - 26 * z),
        Math.round(16 * z),
        Math.round(9 * z),
      );
      ctx.fillRect(
        Math.round(pt.x - 4 * z),
        Math.round(pt.y - 31 * z),
        Math.round(8 * z),
        Math.round(6 * z),
      );
    }
  });
}
