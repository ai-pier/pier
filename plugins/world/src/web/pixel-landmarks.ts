import type { WorldSkin, WorldSnapshot } from '../model.ts';
import {
  formatCompactTokens,
  getLandmarkTitle,
  type WorldCapabilityData,
  type WorldLandmarkKind,
} from '../world-capability-types.ts';
import { isoToScreen, type IsoCamera } from './iso-math.ts';
import type { RenderedWorkerHitBox } from './pixel-entities.ts';
import { raftUnitToScreen } from './scenes/ocean-raft-layout.ts';
import type { WorldPalette } from './themes.ts';

export interface RenderedLandmarkHitBox {
  kind: WorldLandmarkKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  cx: number;
  cy: number;
}

interface LandmarkPlacement {
  kind: WorldLandmarkKind;
  badge: string;
  title: string;
  active: boolean;
  accent: string;
  screen: { x: number; y: number };
}

function buildActiveLandmarks(input: {
  capabilityData?: WorldCapabilityData;
  skin: WorldSkin;
  isEn: boolean;
  camera: IsoCamera;
  width: number;
  height: number;
}): LandmarkPlacement[] {
  const data = input.capabilityData;
  if (!data) return [];

  const list: LandmarkPlacement[] = [];
  const toPoint = (isoX: number, isoY: number, raftX: number, raftY: number) =>
    input.skin === 'raft'
      ? raftUnitToScreen(raftX, raftY, input.camera, input.width, input.height)
      : isoToScreen(isoX, isoY, input.camera, input.width, input.height);

  if (data.schedules.hasProvider) {
    const enabled = data.schedules.enabledCount;
    const running = data.schedules.runningCount;
    list.push({
      kind: 'schedules',
      title: getLandmarkTitle('schedules', input.skin, input.isEn),
      badge:
        running > 0
          ? input.isEn
            ? `● ${running} RUN`
            : `● ${running} 运行`
          : input.isEn
            ? `◷ ${enabled} JOBS`
            : `◷ ${enabled} 定时`,
      active: running > 0 || enabled > 0,
      accent: input.skin === 'farm' ? '#d97706' : '#38bdf8',
      screen: toPoint(11, 2, -2.5, -2.0),
    });
  }

  if (data.channels.hasProvider) {
    const connected = data.channels.connectedCount;
    const rules = data.channels.activeRulesCount;
    list.push({
      kind: 'channels',
      title: getLandmarkTitle('channels', input.skin, input.isEn),
      badge:
        connected > 0
          ? input.isEn
            ? `◈ ${connected} LIVE`
            : `◈ ${connected} 在线`
          : input.isEn
            ? `◈ ${rules} RULES`
            : `◈ ${rules} 规则`,
      active: connected > 0,
      accent: input.skin === 'farm' ? '#16a34a' : '#a855f7',
      screen: toPoint(21, 11, 2.5, -2.0),
    });
  }

  if (data.usage.hasProvider) {
    const todayTokens = data.usage.today?.totalTokens ?? 0;
    list.push({
      kind: 'usage',
      title: getLandmarkTitle('usage', input.skin, input.isEn),
      badge:
        todayTokens > 0
          ? `◆ ${formatCompactTokens(todayTokens)}`
          : input.isEn
            ? '◆ VAULT'
            : '◆ 产值',
      active: todayTokens > 0,
      accent: input.skin === 'raft' ? '#06b6d4' : '#f59e0b',
      screen: toPoint(11, 21, 2.6, 2.0),
    });
  }

  return list;
}

function drawClockTowerShape(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  z: number,
  skin: WorldSkin,
  theme: 'light' | 'dark',
  accent: string,
  timeSec: number,
  active: boolean,
): void {
  const bodyColor =
    skin === 'cyber'
      ? theme === 'dark'
        ? '#1e293b'
        : '#334155'
      : skin === 'farm'
        ? '#b45309'
        : '#0f766e';
  const roofColor = skin === 'cyber' ? accent : skin === 'farm' ? '#92400e' : '#f59e0b';

  // Pedestal base
  ctx.fillStyle = theme === 'dark' ? 'rgba(15, 23, 42, 0.85)' : 'rgba(226, 232, 240, 0.92)';
  ctx.beginPath();
  ctx.ellipse(x, y + 6 * z, 24 * z, 11 * z, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(1.2, 1.5 * z);
  ctx.stroke();

  // Tower shaft
  ctx.fillStyle = bodyColor;
  ctx.beginPath();
  ctx.roundRect(x - 11 * z, y - 34 * z, 22 * z, 38 * z, 3 * z);
  ctx.fill();

  // Roof spire
  ctx.fillStyle = roofColor;
  ctx.beginPath();
  ctx.moveTo(x - 14 * z, y - 33 * z);
  ctx.lineTo(x, y - 48 * z);
  ctx.lineTo(x + 14 * z, y - 33 * z);
  ctx.closePath();
  ctx.fill();

  // Clock dial
  const dialY = y - 22 * z;
  ctx.fillStyle = '#f8fafc';
  ctx.beginPath();
  ctx.arc(x, dialY, 7.5 * z, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(1, 1.3 * z);
  ctx.stroke();

  // Hands (animated when active)
  const minuteAngle = (active ? timeSec * 1.4 : 0.7) - Math.PI / 2;
  const hourAngle = (active ? timeSec * 0.25 : 2.1) - Math.PI / 2;
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = Math.max(1, 1.4 * z);
  ctx.beginPath();
  ctx.moveTo(x, dialY);
  ctx.lineTo(x + Math.cos(hourAngle) * 4 * z, dialY + Math.sin(hourAngle) * 4 * z);
  ctx.moveTo(x, dialY);
  ctx.lineTo(x + Math.cos(minuteAngle) * 5.8 * z, dialY + Math.sin(minuteAngle) * 5.8 * z);
  ctx.stroke();
}

function drawRelayPostShape(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  z: number,
  skin: WorldSkin,
  theme: 'light' | 'dark',
  accent: string,
  timeSec: number,
  active: boolean,
): void {
  ctx.fillStyle = theme === 'dark' ? 'rgba(15, 23, 42, 0.85)' : 'rgba(226, 232, 240, 0.92)';
  ctx.beginPath();
  ctx.ellipse(x, y + 6 * z, 23 * z, 10.5 * z, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(1.2, 1.5 * z);
  ctx.stroke();

  // Cabin / Mast
  ctx.fillStyle = skin === 'farm' ? '#78350f' : theme === 'dark' ? '#1e293b' : '#475569';
  ctx.beginPath();
  ctx.roundRect(x - 12 * z, y - 22 * z, 24 * z, 26 * z, 4 * z);
  ctx.fill();

  // Antenna mast & signal dish
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(1.5, 2 * z);
  ctx.beginPath();
  ctx.moveTo(x, y - 22 * z);
  ctx.lineTo(x, y - 42 * z);
  ctx.stroke();

  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.arc(x, y - 43 * z, 4 * z, 0, Math.PI * 2);
  ctx.fill();

  // Concentric radio rings when connected
  if (active) {
    const pulse = (timeSec * 0.9) % 1;
    ctx.strokeStyle = accent;
    ctx.globalAlpha = 0.7 * (1 - pulse);
    ctx.lineWidth = Math.max(1, 1.4 * z);
    ctx.beginPath();
    ctx.arc(x, y - 43 * z, (6 + pulse * 14) * z, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Envelope / Signal slit
  ctx.fillStyle = '#fef3c7';
  ctx.beginPath();
  ctx.roundRect(x - 7 * z, y - 15 * z, 14 * z, 9 * z, 2 * z);
  ctx.fill();
  ctx.strokeStyle = '#92400e';
  ctx.lineWidth = Math.max(0.8, 1 * z);
  ctx.beginPath();
  ctx.moveTo(x - 7 * z, y - 15 * z);
  ctx.lineTo(x, y - 10 * z);
  ctx.lineTo(x + 7 * z, y - 15 * z);
  ctx.stroke();
}

function drawOutputVaultShape(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  z: number,
  skin: WorldSkin,
  theme: 'light' | 'dark',
  accent: string,
  timeSec: number,
  active: boolean,
): void {
  ctx.fillStyle = theme === 'dark' ? 'rgba(15, 23, 42, 0.85)' : 'rgba(226, 232, 240, 0.92)';
  ctx.beginPath();
  ctx.ellipse(x, y + 6 * z, 24 * z, 11 * z, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(1.2, 1.5 * z);
  ctx.stroke();

  // Vault / Granary / Freshwater Tank body
  ctx.fillStyle =
    skin === 'farm'
      ? '#d97706'
      : skin === 'raft'
        ? '#0e7490'
        : theme === 'dark'
          ? '#1e293b'
          : '#334155';
  ctx.beginPath();
  ctx.roundRect(x - 15 * z, y - 28 * z, 30 * z, 32 * z, 5 * z);
  ctx.fill();

  // Dome cap
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.ellipse(x, y - 28 * z, 15 * z, 6 * z, 0, 0, Math.PI * 2);
  ctx.fill();

  // Energy / Grain / Water gauge window
  const fillRatio = active ? 0.58 + 0.16 * Math.sin(timeSec * 1.8) : 0.35;
  const gaugeH = 16 * z;
  const gaugeY = y - 21 * z;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
  ctx.beginPath();
  ctx.roundRect(x - 7 * z, gaugeY, 14 * z, gaugeH, 3 * z);
  ctx.fill();
  ctx.fillStyle = skin === 'raft' ? '#67e8f9' : '#fde047';
  const filledH = gaugeH * fillRatio;
  ctx.beginPath();
  ctx.roundRect(x - 6 * z, gaugeY + gaugeH - filledH, 12 * z, filledH, 2.5 * z);
  ctx.fill();
}

/**
 * Draw conditional interactive capability landmarks (Clock Tower, Signal Relay, Output Vault).
 * Renders nothing when no corresponding capability provider is enabled.
 */
export function drawCapabilityLandmarks(input: {
  ctx: CanvasRenderingContext2D;
  snapshot: WorldSnapshot | null;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  pal: WorldPalette;
  camera: IsoCamera;
  width: number;
  height: number;
  timeSec: number;
  isEn: boolean;
  hoverLandmarkKind?: WorldLandmarkKind | null;
}): RenderedLandmarkHitBox[] {
  const placements = buildActiveLandmarks({
    capabilityData: input.snapshot?.capabilityData,
    skin: input.skin,
    isEn: input.isEn,
    camera: input.camera,
    width: input.width,
    height: input.height,
  });
  if (placements.length === 0) return [];

  const { ctx, camera, skin, theme, pal, timeSec } = input;
  const z = camera.zoom;
  const hits: RenderedLandmarkHitBox[] = [];
  const cullPad = 90 * z;

  for (const item of placements) {
    const bob = skin === 'raft' ? Math.sin(timeSec * 1.6 + item.screen.x * 0.02) * 2.5 * z : 0;
    const x = item.screen.x;
    const y = item.screen.y + bob;
    if (x < -cullPad || x > input.width + cullPad || y < -cullPad || y > input.height + cullPad) {
      continue;
    }

    const hovered = input.hoverLandmarkKind === item.kind;
    ctx.save();
    if (hovered) {
      ctx.fillStyle = theme === 'dark' ? 'rgba(56, 189, 248, 0.2)' : 'rgba(14, 165, 233, 0.16)';
      ctx.beginPath();
      ctx.ellipse(x, y + 6 * z, 30 * z, 15 * z, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    if (item.kind === 'schedules') {
      drawClockTowerShape(ctx, x, y, z, skin, theme, item.accent, timeSec, item.active);
    } else if (item.kind === 'channels') {
      drawRelayPostShape(ctx, x, y, z, skin, theme, item.accent, timeSec, item.active);
    } else {
      drawOutputVaultShape(ctx, x, y, z, skin, theme, item.accent, timeSec, item.active);
    }

    // Compact badge pill underneath landmark
    const fontPx = Math.max(9.5, Math.min(11.5, 10.5 * z));
    ctx.font = `700 ${fontPx}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    const badgeW = Math.min(130, ctx.measureText(item.badge).width + 14);
    const badgeH = Math.max(17, 18 * z);
    const pillX = x - badgeW / 2;
    const pillY = y + 13 * z;
    ctx.fillStyle = pal.badgeBg;
    ctx.beginPath();
    ctx.roundRect(pillX, pillY, badgeW, badgeH, 9);
    ctx.fill();
    ctx.strokeStyle = hovered ? item.accent : pal.badgeBorder;
    ctx.lineWidth = hovered ? 1.6 : 1;
    ctx.stroke();

    ctx.fillStyle = pal.badgeText;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(item.badge, x, pillY + badgeH / 2 + 0.5);
    ctx.restore();

    hits.push({
      kind: item.kind,
      x1: x - 30 * z,
      y1: y - 50 * z,
      x2: x + 30 * z,
      y2: pillY + badgeH + 4,
      cx: x,
      cy: y - 16 * z,
    });
  }

  return hits;
}

export function hitTestLandmark(
  hits: readonly RenderedLandmarkHitBox[],
  x: number,
  y: number,
): RenderedLandmarkHitBox | null {
  for (let i = hits.length - 1; i >= 0; i -= 1) {
    const box = hits[i]!;
    if (x >= box.x1 && x <= box.x2 && y >= box.y1 && y <= box.y2) {
      return box;
    }
  }
  return null;
}

/**
 * Draw subtle glowing dispatch arcs linking a supervising parent worker (`parentSessionId`)
 * to active/reviewing/attention delegated children currently rendered on screen.
 * Capped at 12 arcs per frame so busy workspaces remain clean and fast.
 */
export function drawDispatchSupplyLines(input: {
  ctx: CanvasRenderingContext2D;
  workerHits: readonly RenderedWorkerHitBox[];
  skin: WorldSkin;
  theme: 'light' | 'dark';
  timeSec: number;
}): void {
  const { ctx, workerHits, skin, theme, timeSec } = input;
  if (workerHits.length < 2) return;

  const bySession = new Map<string, RenderedWorkerHitBox>();
  for (const hit of workerHits) {
    bySession.set(hit.worker.sessionId, hit);
  }

  let drawn = 0;
  ctx.save();
  for (const child of workerHits) {
    if (drawn >= 12) break;
    const parentId = child.worker.parentSessionId;
    if (!parentId) continue;
    const isRelevant =
      child.worker.state === 'working' ||
      child.worker.state === 'approval' ||
      child.worker.delegationStatus === 'active' ||
      child.worker.delegationStatus === 'reviewing' ||
      child.worker.delegationStatus === 'waiting_approval' ||
      child.worker.delegationStatus === 'needs_human';
    if (!isRelevant) continue;
    const parent = bySession.get(parentId);
    if (!parent) continue;

    const dx = child.cx - parent.cx;
    const dy = child.cy - parent.cy;
    const dist = Math.hypot(dx, dy);
    if (dist < 14) continue;

    const midX = (parent.cx + child.cx) / 2;
    const midY = (parent.cy + child.cy) / 2 - Math.min(34, dist * 0.22);
    const isAlert =
      child.worker.state === 'approval' ||
      child.worker.delegationStatus === 'waiting_approval' ||
      child.worker.delegationStatus === 'needs_human';

    const strokeColor = isAlert
      ? '#f59e0b'
      : skin === 'farm'
        ? theme === 'dark'
          ? 'rgba(251, 191, 36, 0.72)'
          : 'rgba(217, 119, 6, 0.65)'
        : theme === 'dark'
          ? 'rgba(34, 211, 238, 0.72)'
          : 'rgba(2, 132, 199, 0.62)';

    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = isAlert ? 2 : 1.5;
    ctx.setLineDash([5, 5]);
    ctx.lineDashOffset = -(timeSec * 22);
    ctx.beginPath();
    ctx.moveTo(parent.cx, parent.cy);
    ctx.quadraticCurveTo(midX, midY, child.cx, child.cy);
    ctx.stroke();

    // Small moving energy pulse dot along the dispatch arc
    const t = (timeSec * 0.55 + drawn * 0.19) % 1;
    const inv = 1 - t;
    const px = inv * inv * parent.cx + 2 * inv * t * midX + t * t * child.cx;
    const py = inv * inv * parent.cy + 2 * inv * t * midY + t * t * child.cy;
    ctx.setLineDash([]);
    ctx.fillStyle = strokeColor;
    ctx.beginPath();
    ctx.arc(px, py, 2.8, 0, Math.PI * 2);
    ctx.fill();

    drawn += 1;
  }
  ctx.restore();
}
