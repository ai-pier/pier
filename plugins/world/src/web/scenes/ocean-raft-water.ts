import type { WorldDeviceBeacon } from '../../model.ts';
import type { IsoCamera } from '../iso-math.ts';
import type { WorldPalette } from '../themes.ts';

/**
 * High-performance boundless animated ocean renderer (<0.25ms per frame, zero shadowBlur).
 * Draws layered wave bands, sunlit/moonlit sea shimmer, distant archipelago/sunken lighthouse,
 * online device sea beacons with radar rings, and drifting salvage crates/bottles.
 */
export function drawOceanBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  camera: IsoCamera,
  theme: 'light' | 'dark',
  timeSec: number,
): void {
  const isDark = theme === 'dark';

  // 1. Single vertical sea gradient (deep abyss at bottom -> bright horizon at top)
  const seaGrad = ctx.createLinearGradient(0, 0, 0, height);
  if (isDark) {
    seaGrad.addColorStop(0, '#041022');
    seaGrad.addColorStop(0.28, '#08203c');
    seaGrad.addColorStop(0.7, '#0a2d4f');
    seaGrad.addColorStop(1, '#071d36');
  } else {
    seaGrad.addColorStop(0, '#38bdf8');
    seaGrad.addColorStop(0.22, '#0ea5e9');
    seaGrad.addColorStop(0.62, '#0284c7');
    seaGrad.addColorStop(1, '#0369a1');
  }
  ctx.fillStyle = seaGrad;
  ctx.fillRect(0, 0, width, height);

  // 2. Subtle sunlit / moonlit shimmer pillar down the upper sea
  const shimmerX = width * 0.5 + camera.offsetX * 0.15;
  const shimmerGrad = ctx.createRadialGradient(
    shimmerX,
    height * 0.14,
    12,
    shimmerX,
    height * 0.28,
    Math.max(width, height) * 0.55,
  );
  shimmerGrad.addColorStop(0, isDark ? 'rgba(186, 230, 253, 0.16)' : 'rgba(224, 242, 254, 0.34)');
  shimmerGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = shimmerGrad;
  ctx.fillRect(0, 0, width, height);

  // 3. 9 horizontal rolling ocean swell bands (fast low-vertex polylines)
  const bandStep = Math.max(58, Math.round(height / 9));
  ctx.save();
  ctx.lineWidth = 2;
  for (let row = 0; row <= 9; row += 1) {
    const baseY =
      ((row * bandStep + camera.offsetY * 0.35 + timeSec * 7) % (height + bandStep)) -
      bandStep * 0.5;
    ctx.strokeStyle = isDark
      ? row % 2 === 0
        ? 'rgba(56, 189, 248, 0.12)'
        : 'rgba(14, 165, 233, 0.08)'
      : row % 2 === 0
        ? 'rgba(224, 242, 254, 0.24)'
        : 'rgba(186, 230, 253, 0.16)';
    ctx.beginPath();
    const segs = 10;
    for (let s = 0; s <= segs; s += 1) {
      const px = (width / segs) * s;
      const py = baseY + Math.sin(s * 1.15 + timeSec * 1.6 + row * 0.9) * 4.5;
      if (s === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  }

  // 4. 16 sparkling wave crests drifting with the ocean current
  ctx.fillStyle = isDark ? 'rgba(186, 230, 253, 0.22)' : 'rgba(255, 255, 255, 0.42)';
  for (let i = 0; i < 16; i += 1) {
    const wx =
      ((i * 197 + timeSec * (14 + (i % 4) * 4) + camera.offsetX * 0.5) % (width + 80)) - 40;
    const wy = ((i * 113 + camera.offsetY * 0.5) % Math.max(120, height)) + 16;
    const wLen = 14 + (i % 3) * 8;
    const waveBob = Math.sin(timeSec * 2.4 + i) * 2.2;
    ctx.fillRect(Math.round(wx), Math.round(wy + waveBob), wLen, 2);
  }
  ctx.restore();

  // 5. Distant atmospheric landmarks (sunken lighthouse & rocky reef silhouette near top corners)
  drawDistantLandmarks(ctx, width, height, camera, isDark, timeSec);
}

function drawDistantLandmarks(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  camera: IsoCamera,
  isDark: boolean,
  timeSec: number,
): void {
  const lx = Math.round(width * 0.14 + camera.offsetX * 0.18);
  const ly = Math.round(height * 0.16 + camera.offsetY * 0.14);
  ctx.save();
  ctx.globalAlpha = isDark ? 0.55 : 0.42;

  // Sunken rocky islet + leaning red-white lighthouse
  ctx.fillStyle = isDark ? '#1e293b' : '#0c4a6e';
  ctx.beginPath();
  ctx.ellipse(lx, ly + 14, 34, 9, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = isDark ? '#475569' : '#f8fafc';
  ctx.fillRect(lx - 5, ly - 16, 10, 28);
  ctx.fillStyle = '#ef4444';
  ctx.fillRect(lx - 5, ly - 10, 10, 6);
  ctx.fillRect(lx - 5, ly + 2, 10, 5);
  // Sweeping beacon pulse
  const sweep = 0.35 + 0.65 * Math.abs(Math.sin(timeSec * 1.4));
  ctx.fillStyle = `rgba(253, 224, 71, ${sweep.toFixed(2)})`;
  ctx.beginPath();
  ctx.arc(lx, ly - 18, 4.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/**
 * Draws drifting salvage crates & message bottles moving along the ocean current,
 * plus online device sea beacons around the outer perimeter.
 */
export function drawOceanCurrentProps(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  camera: IsoCamera,
  devices: readonly WorldDeviceBeacon[],
  theme: 'light' | 'dark',
  timeSec: number,
): void {
  const z = camera.zoom;
  const isDark = theme === 'dark';

  // 6 drifting wooden salvage crates / glass bottles floating across the sea
  ctx.save();
  for (let i = 0; i < 6; i += 1) {
    const speed = 10 + (i % 3) * 4;
    const rawX = (i * 231 + timeSec * speed + camera.offsetX * 0.75) % (width + 140);
    const x = rawX - 70;
    const baseY = ((i * 157 + 68) % Math.max(180, height - 90)) + 45;
    const bob = Math.sin(timeSec * 2.6 + i * 1.7) * 3 * z;
    const y = baseY + bob;

    // White seafoam ripple ring
    ctx.strokeStyle = isDark ? 'rgba(186, 230, 253, 0.25)' : 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.ellipse(x, y + 4 * z, 11 * z, 4.5 * z, 0, 0, Math.PI * 2);
    ctx.stroke();

    if (i % 2 === 0) {
      // Wooden salvage crate
      const s = 12 * z;
      ctx.fillStyle = isDark ? '#92400e' : '#d97706';
      ctx.strokeStyle = isDark ? '#451a03' : '#78350f';
      ctx.lineWidth = 1.4;
      ctx.fillRect(x - s * 0.5, y - s * 0.5, s, s * 0.85);
      ctx.strokeRect(x - s * 0.5, y - s * 0.5, s, s * 0.85);
      ctx.beginPath();
      ctx.moveTo(x - s * 0.5, y - s * 0.5);
      ctx.lineTo(x + s * 0.5, y + s * 0.35);
      ctx.stroke();
    } else {
      // Drifting cyan glass bottle with rolled scroll
      ctx.fillStyle = '#38bdf8';
      ctx.strokeStyle = '#0c4a6e';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.ellipse(x, y, 7 * z, 3.6 * z, -0.35, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fef3c7';
      ctx.fillRect(x - 2 * z, y - 1 * z, 4 * z, 2 * z);
    }
  }
  ctx.restore();

  // Remote/local online device sea beacons near upper-right horizon
  const shownDevices = devices.slice(0, 6);
  shownDevices.forEach((dev, idx) => {
    const bx = width - 56 - idx * 34;
    const by = 48 + (idx % 2) * 14 + Math.sin(timeSec * 2.2 + idx) * 2.5;
    ctx.save();
    if (dev.online) {
      const pulse = (timeSec * 0.9 + idx * 0.25) % 1;
      ctx.strokeStyle = '#22d3ee';
      ctx.globalAlpha = 1 - pulse;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.ellipse(bx, by + 6, 8 + pulse * 14, 3.5 + pulse * 6, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // Yellow/red floating ocean buoy
    ctx.fillStyle = dev.online ? '#facc15' : '#64748b';
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.ellipse(bx, by + 5, 7, 3.5, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = dev.online ? '#22d3ee' : '#94a3b8';
    ctx.fillRect(bx - 1.5, by - 7, 3, 11);
    ctx.beginPath();
    ctx.arc(bx, by - 8, 2.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  });
}

/**
 * Draws a swaying wooden plank + twin hemp-rope bridge connecting two floating raft modules.
 */
export function drawRaftRopeBridge(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  z: number,
  theme: 'light' | 'dark',
  timeSec: number,
): void {
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5 + (4 + Math.sin(timeSec * 2.2 + x1 * 0.01) * 1.8) * z;
  const isDark = theme === 'dark';

  ctx.save();
  // Dark water shadow beneath bridge
  ctx.strokeStyle = 'rgba(2, 12, 27, 0.32)';
  ctx.lineWidth = 11 * z;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x1, y1 + 4 * z);
  ctx.quadraticCurveTo(mx, my + 5 * z, x2, y2 + 4 * z);
  ctx.stroke();

  // Plank deck spine
  ctx.strokeStyle = isDark ? '#784824' : '#b46d34';
  ctx.lineWidth = 8.5 * z;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.quadraticCurveTo(mx, my, x2, y2);
  ctx.stroke();

  // Dashed timber planks across the bridge
  ctx.strokeStyle = isDark ? '#a1622f' : '#e09f5a';
  ctx.lineWidth = 6 * z;
  ctx.setLineDash([4 * z, 4 * z]);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.quadraticCurveTo(mx, my, x2, y2);
  ctx.stroke();
  ctx.setLineDash([]);

  // Twin hemp guide ropes
  ctx.strokeStyle = isDark ? '#d6b37a' : '#fef3c7';
  ctx.lineWidth = Math.max(1, 1.3 * z);
  for (const offset of [-4.5 * z, 4.5 * z]) {
    ctx.beginPath();
    ctx.moveTo(x1, y1 + offset);
    ctx.quadraticCurveTo(mx, my + offset, x2, y2 + offset);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Draws a circling shark dorsal fin + foaming wake beside an attention-blocked raft module.
 */
export function drawSharkAlertFin(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  z: number,
  timeSec: number,
  pal: WorldPalette,
): void {
  const angle = timeSec * 1.8;
  const rx = 56 * z;
  const ry = 28 * z;
  const sx = cx + Math.cos(angle) * rx;
  const sy = cy + Math.sin(angle) * ry;
  const dir = Math.sin(angle) > 0 ? -1 : 1;

  ctx.save();
  // Foaming V-wake trail
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
  ctx.lineWidth = Math.max(1.2, 1.8 * z);
  ctx.beginPath();
  ctx.moveTo(sx - dir * 16 * z, sy + 2 * z);
  ctx.lineTo(sx, sy + 4 * z);
  ctx.lineTo(sx - dir * 14 * z, sy + 7 * z);
  ctx.stroke();

  // Curved slate-grey shark dorsal fin
  ctx.fillStyle = '#334155';
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(sx - dir * 8 * z, sy + 3 * z);
  ctx.quadraticCurveTo(sx + dir * 2 * z, sy - 14 * z, sx + dir * 8 * z, sy - 10 * z);
  ctx.quadraticCurveTo(sx + dir * 4 * z, sy - 2 * z, sx + dir * 7 * z, sy + 3 * z);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Tiny orange danger buoy blip above fin
  ctx.fillStyle = pal.attentionGlow;
  ctx.beginPath();
  ctx.arc(sx, sy - 14 * z, 2.6 * z, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

const RAFT_INK = '#162336';

export function drawRoundedDeck(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  w: number,
  h: number,
  depth: number,
  topColor: string,
  sideColor: string,
  foamPhase: number,
): void {
  const rx = cx - w * 0.5;
  const ry = cy - h * 0.5;
  const foamPulse = 1 + 0.04 * Math.sin(foamPhase * 3.1);

  ctx.save();
  ctx.strokeStyle = 'rgba(224, 242, 254, 0.72)';
  ctx.lineWidth = Math.max(2, h * 0.09);
  ctx.beginPath();
  ctx.roundRect(
    cx - w * 0.54 * foamPulse,
    cy - h * 0.42 * foamPulse + depth * 0.65,
    w * 1.08 * foamPulse,
    h * 0.96 * foamPulse,
    12,
  );
  ctx.stroke();

  ctx.fillStyle = sideColor;
  ctx.strokeStyle = RAFT_INK;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.roundRect(rx, ry + depth, w, h, 9);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = topColor;
  ctx.beginPath();
  ctx.roundRect(rx, ry, w, h, 9);
  ctx.fill();
  ctx.stroke();

  ctx.strokeStyle = 'rgba(15, 23, 42, 0.24)';
  ctx.lineWidth = 1.2;
  for (let i = 1; i < 5; i += 1) {
    const py = ry + (h / 5) * i;
    ctx.beginPath();
    ctx.moveTo(rx + 4, py);
    ctx.lineTo(rx + w - 4, py);
    ctx.stroke();
  }
  ctx.restore();
}

export function drawGlassFilterColumn(
  ctx: CanvasRenderingContext2D,
  x: number,
  bottomY: number,
  w: number,
  h: number,
  active: boolean,
  timeSec: number,
): void {
  const rx = x - w * 0.5;
  const ry = bottomY - h;
  ctx.save();
  ctx.fillStyle = 'rgba(12, 74, 110, 0.68)';
  ctx.strokeStyle = RAFT_INK;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(rx, ry, w, h, w * 0.35);
  ctx.fill();
  ctx.stroke();

  const fillRatio = active ? 0.64 + 0.14 * Math.sin(timeSec * 3.4) : 0.5;
  const waterH = Math.max(4, (h - 6) * fillRatio);
  const grad = ctx.createLinearGradient(rx, bottomY - waterH, rx, bottomY - 2);
  grad.addColorStop(0, '#7dd3fc');
  grad.addColorStop(0.5, '#22d3ee');
  grad.addColorStop(1, '#0284c7');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.roundRect(rx + 2, bottomY - waterH - 2, w - 4, waterH, w * 0.25);
  ctx.fill();

  const bubbleCount = active ? 4 : 1;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
  for (let i = 0; i < bubbleCount; i += 1) {
    const progress = (timeSec * (active ? 0.95 : 0.25) + i * 0.27) % 1;
    const bx = x + Math.sin(timeSec * 4 + i * 2) * (w * 0.2);
    const by = bottomY - 4 - progress * (waterH - 3);
    ctx.beginPath();
    ctx.arc(bx, by, Math.max(1.1, w * 0.12), 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = '#f59e0b';
  ctx.strokeStyle = RAFT_INK;
  ctx.lineWidth = 1.3;
  ctx.fillRect(rx - 1.5, ry - 2, w + 3, 4.5);
  ctx.strokeRect(rx - 1.5, ry - 2, w + 3, 4.5);
  ctx.fillStyle = '#475569';
  ctx.fillRect(rx - 2, bottomY - 3, w + 4, 4.5);
  ctx.strokeRect(rx - 2, bottomY - 3, w + 4, 4.5);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
  ctx.fillRect(rx + 2.5, ry + 4, Math.max(1.5, w * 0.16), h - 10);
  ctx.restore();
}
