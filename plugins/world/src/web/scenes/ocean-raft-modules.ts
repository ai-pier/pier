import { resolveLeadDutyProfile } from '../../lead-duty.ts';
import type { WorldBuilding, WorldLevelInfo } from '../../model.ts';
import { formatCooldownRemaining } from '../iso-math.ts';
import {
  drawAttentionAlert,
  drawBuildingLabel,
  drawCooldownReactor,
  drawPixelCharacter,
} from '../pixel-characters.ts';
import type { RenderedBuildingHitBox, RenderedWorkerHitBox } from '../pixel-entities.ts';
import type { WorldPalette } from '../themes.ts';
import { drawGlassFilterColumn, drawRoundedDeck, drawSharkAlertFin } from './ocean-raft-water.ts';

const INK = '#162336';

/**
 * Draws the iconic central "Master Seawater Filter Tower" at (0,0) which evolves across
 * 4 dramatic stages based on overall World Level (Lv.1-2 -> Lv.3-4 -> Lv.5-7 -> Lv.8+).
 */
export function drawMasterSeawaterFilter(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  z: number,
  levelInfo: WorldLevelInfo | undefined,
  activeWorkers: number,
  theme: 'light' | 'dark',
  timeSec: number,
  pal: WorldPalette,
): void {
  const lv = levelInfo?.level ?? 1;
  const stage: 1 | 2 | 3 | 4 = lv >= 8 ? 4 : lv >= 5 ? 3 : lv >= 3 ? 2 : 1;
  const bob = Math.sin(timeSec * 1.9) * 2.5 * z;
  const y = cy + bob;
  const isDark = theme === 'dark';

  const deckW = (stage === 1 ? 102 : stage === 2 ? 116 : stage === 3 ? 130 : 144) * z;
  const deckH = deckW * 0.56;
  const topCol =
    stage <= 2
      ? isDark
        ? '#92582c'
        : '#d48d4e'
      : stage === 3
        ? isDark
          ? '#475569'
          : '#94a3b8'
        : isDark
          ? '#334155'
          : '#cbd5e1';
  const sideCol = stage <= 2 ? '#6b3b18' : '#1e293b';

  drawRoundedDeck(ctx, cx, y, deckW, deckH, 9 * z, topCol, sideCol, timeSec);

  // Corner red/yellow plastic float barrels on Stage 1-2 or armored pontoons on Stage 3-4
  ctx.save();
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1.4;
  const barrelColor = stage <= 2 ? '#ef4444' : '#f59e0b';
  for (const [ox, oy] of [
    [-deckW * 0.48, -deckH * 0.34],
    [deckW * 0.48, -deckH * 0.34],
    [-deckW * 0.48, deckH * 0.34],
    [deckW * 0.48, deckH * 0.34],
  ] as const) {
    ctx.fillStyle = barrelColor;
    ctx.beginPath();
    ctx.ellipse(cx + ox, y + oy + 4 * z, 7.5 * z, 5 * z, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();

  // Intake hose dipping into the ocean
  ctx.save();
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 3.2 * z;
  ctx.beginPath();
  ctx.moveTo(cx - deckW * 0.3, y - 4 * z);
  ctx.quadraticCurveTo(cx - deckW * 0.58, y + 6 * z, cx - deckW * 0.52, y + deckH * 0.42);
  ctx.stroke();
  ctx.restore();

  const filtering = activeWorkers > 0;

  if (stage === 1) {
    // Humble survival wood rack + single bubbling transparent seawater filter tube + blue bucket
    drawGlassFilterColumn(ctx, cx, y - 4 * z, 18 * z, 42 * z, filtering, timeSec);
    // Blue freshwater catch bucket
    ctx.fillStyle = '#0ea5e9';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.3;
    ctx.fillRect(cx + 18 * z, y - 6 * z, 13 * z, 11 * z);
    ctx.strokeRect(cx + 18 * z, y - 6 * z, 13 * z, 11 * z);
  } else if (stage === 2) {
    // Twin glass purifier columns + corrugated steel pump shed
    ctx.fillStyle = '#b45309';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(cx - 34 * z, y - 28 * z, 28 * z, 24 * z, 4);
    ctx.fill();
    ctx.stroke();
    drawGlassFilterColumn(ctx, cx + 2 * z, y - 4 * z, 16 * z, 46 * z, filtering, timeSec);
    drawGlassFilterColumn(ctx, cx + 22 * z, y - 4 * z, 16 * z, 38 * z, filtering, timeSec + 0.6);
  } else {
    // Stage 3-4: Multi-tier steel purifier fortress + solar array + giant central filter core + wind turbine
    ctx.fillStyle = stage === 4 ? '#1e3a5f' : '#334155';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(cx - 42 * z, y - 34 * z, 84 * z, 30 * z, 6);
    ctx.fill();
    ctx.stroke();
    // Illuminated sea-view windows
    ctx.fillStyle = isDark ? '#fde68a' : '#bae6fd';
    for (let i = -2; i <= 2; i += 1) {
      ctx.fillRect(cx + i * 14 * z - 4 * z, y - 24 * z, 8 * z, 9 * z);
    }
    // Giant central hyper-filter tower + flanking columns
    drawGlassFilterColumn(ctx, cx - 24 * z, y - 16 * z, 15 * z, 42 * z, filtering, timeSec + 0.4);
    drawGlassFilterColumn(ctx, cx, y - 20 * z, 24 * z, 58 * z, filtering, timeSec);
    drawGlassFilterColumn(ctx, cx + 24 * z, y - 16 * z, 15 * z, 42 * z, filtering, timeSec + 0.9);

    // Spinning wind turbine rotor on Stage 4 Ark Citadel
    if (stage === 4) {
      const tx = cx + 44 * z;
      const ty = y - 58 * z;
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 2.4 * z;
      ctx.beginPath();
      ctx.moveTo(tx, y - 16 * z);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.save();
      ctx.translate(tx, ty);
      ctx.rotate(timeSec * (filtering ? 3.2 : 0.8));
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2.2 * z;
      for (let b = 0; b < 3; b += 1) {
        ctx.rotate((Math.PI * 2) / 3);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -15 * z);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  // Iconic nameplate pill underneath the Central Seawater Filter
  const label = `海水过滤器 · Lv.${lv}`;
  ctx.save();
  ctx.font = `800 ${Math.max(10, Math.round(11 * z))}px "Inter", "PingFang SC", system-ui, sans-serif`;
  const w = Math.ceil(ctx.measureText(label).width) + 16;
  const h = Math.max(20, Math.round(21 * z));
  const rx = Math.round(cx - w * 0.5);
  const ry = Math.round(y + deckH * 0.5 + 8 * z);
  ctx.fillStyle = pal.badgeBg;
  ctx.beginPath();
  ctx.roundRect(rx, ry, w, h, 7);
  ctx.fill();
  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.fillStyle = '#e0f2fe';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, cx, ry + h * 0.5 + 0.5);
  ctx.restore();
}

function drawGrapplingHookCast(
  ctx: CanvasRenderingContext2D,
  startX: number,
  startY: number,
  z: number,
  timeSec: number,
  seed: number,
): void {
  const cycle = (timeSec * 0.55 + seed * 0.31) % 1;
  const reach = Math.sin(cycle * Math.PI); // casts out then reels back in!
  if (reach < 0.08) return;
  const dir = seed % 2 === 0 ? 1 : -1;
  const endX = startX + dir * (44 + reach * 34) * z;
  const endY = startY + (12 + reach * 16) * z;
  const ctrlX = (startX + endX) * 0.5;
  const ctrlY = Math.min(startY, endY) - 18 * reach * z;

  ctx.save();
  // Taut hemp rope arc
  ctx.strokeStyle = '#fef3c7';
  ctx.lineWidth = Math.max(1.2, 1.5 * z);
  ctx.beginPath();
  ctx.moveTo(startX, startY);
  ctx.quadraticCurveTo(ctrlX, ctrlY, endX, endY);
  ctx.stroke();

  // Splash ring & target salvage crate being reeled in
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  ctx.ellipse(endX, endY + 2 * z, 9 * z, 3.8 * z, 0, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = '#d97706';
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1.3;
  ctx.fillRect(endX - 5 * z, endY - 5 * z, 10 * z, 8 * z);
  ctx.strokeRect(endX - 5 * z, endY - 5 * z, 10 * z, 8 * z);

  // Steel grappling hook prongs
  ctx.strokeStyle = '#e2e8f0';
  ctx.lineWidth = 1.8 * z;
  ctx.beginPath();
  ctx.moveTo(endX - 3 * z, endY - 5 * z);
  ctx.lineTo(endX, endY - 9 * z);
  ctx.lineTo(endX + 3 * z, endY - 5 * z);
  ctx.stroke();
  ctx.restore();
}

function drawQueuedDriftCrates(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  queuedCount: number,
  z: number,
  timeSec: number,
): void {
  const shown = Math.min(4, queuedCount);
  ctx.save();
  for (let i = 0; i < shown; i += 1) {
    const cx = x - i * 12 * z;
    const cy = y + i * 4 * z + Math.sin(timeSec * 3.2 + i) * 2.4 * z;
    ctx.fillStyle = '#f59e0b';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.2;
    ctx.fillRect(cx - 4.5 * z, cy - 4.5 * z, 9 * z, 7.5 * z);
    ctx.strokeRect(cx - 4.5 * z, cy - 4.5 * z, 9 * z, 7.5 * z);
  }
  const badge = `Q×${queuedCount}`;
  ctx.font = `700 ${Math.max(9, Math.round(10 * z))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const bw = Math.ceil(ctx.measureText(badge).width) + 8;
  ctx.fillStyle = 'rgba(12, 42, 68, 0.92)';
  ctx.fillRect(Math.round(x - bw * 0.5 - 8 * z), Math.round(y - 22 * z), bw, 15);
  ctx.fillStyle = '#fde68a';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(badge, Math.round(x - 8 * z), Math.round(y - 14.5 * z));
  ctx.restore();
}

/**
 * Renders a single floating Matter/Workspace Raft Module with 4-tier architecture,
 * buoyancy bobbing, working purifier & grappling hook animations, shark alerts, and crew.
 */
export function drawRaftModule(
  ctx: CanvasRenderingContext2D,
  building: WorldBuilding,
  cx: number,
  cy: number,
  phase: number,
  z: number,
  pal: WorldPalette,
  theme: 'light' | 'dark',
  timeSec: number,
  nowMs: number,
  selected: boolean,
  hovered: boolean,
  hoveredWorkerId: string | null,
  leadsOnly = false,
  isEn = false,
): {
  buildingHit: RenderedBuildingHitBox;
  workerHits: RenderedWorkerHitBox[];
} {
  const bob = Math.sin(timeSec * 2.1 + phase) * 2.6 * z;
  const y = cy + bob;
  const isDark = theme === 'dark';

  // Circling shark fin beside attention-blocked raft modules
  if (building.attentionCount > 0) {
    drawSharkAlertFin(ctx, cx, y + 6 * z, z, timeSec + phase, pal);
  }

  const deckW =
    (building.level === 1 ? 88 : building.level === 2 ? 98 : building.level === 3 ? 110 : 122) * z;
  const deckH = deckW * 0.56;
  const topColor =
    building.level === 1
      ? isDark
        ? '#8c542b'
        : '#d69254'
      : building.level === 2
        ? isDark
          ? '#9a4f26'
          : '#c96f38'
        : building.level === 3
          ? isDark
            ? '#475569'
            : '#94a3b8'
          : isDark
            ? '#334155'
            : '#cbd5e1';
  const sideColor = building.level <= 2 ? '#5c3114' : '#1e293b';

  // Selection / hover ocean halo
  if (selected || hovered) {
    ctx.save();
    ctx.strokeStyle = selected ? '#fde047' : '#38bdf8';
    ctx.lineWidth = Math.max(2, 2.8 * z);
    ctx.beginPath();
    ctx.roundRect(cx - deckW * 0.57, y - deckH * 0.57, deckW * 1.14, deckH * 1.14 + 6 * z, 13);
    ctx.stroke();
    ctx.restore();
  }

  drawRoundedDeck(ctx, cx, y, deckW, deckH, 8 * z, topColor, sideColor, timeSec + phase);

  // Tier-specific superstructure on back edge of the raft
  const structY = y - deckH * 0.24;
  ctx.save();
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1.5;
  if (building.level === 1) {
    // Lv.1 Driftwood plank: tarp shade canopy + mini hand filter bottle
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.moveTo(cx - 28 * z, structY - 16 * z);
    ctx.lineTo(cx + 8 * z, structY - 22 * z);
    ctx.lineTo(cx + 12 * z, structY - 6 * z);
    ctx.lineTo(cx - 24 * z, structY - 2 * z);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    drawGlassFilterColumn(
      ctx,
      cx + 22 * z,
      structY + 2 * z,
      10 * z,
      24 * z,
      building.activeCount > 0,
      timeSec + phase,
    );
  } else if (building.level === 2) {
    // Lv.2 Salvage Dock: rusty corrugated cargo container + water drum + filter unit
    ctx.fillStyle = '#c2410c';
    ctx.beginPath();
    ctx.roundRect(cx - 32 * z, structY - 26 * z, 42 * z, 24 * z, 3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(cx - 24 * z, structY - 19 * z, 11 * z, 9 * z);
    drawGlassFilterColumn(
      ctx,
      cx + 24 * z,
      structY + 2 * z,
      13 * z,
      30 * z,
      building.activeCount > 0,
      timeSec + phase,
    );
  } else if (building.level === 3) {
    // Lv.3 Purifier Deck: two-story steel deckhouse + glowing twin branch filter columns
    ctx.fillStyle = '#334155';
    ctx.beginPath();
    ctx.roundRect(cx - 38 * z, structY - 32 * z, 52 * z, 30 * z, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = isDark ? '#fde68a' : '#bae6fd';
    ctx.fillRect(cx - 30 * z, structY - 24 * z, 14 * z, 10 * z);
    ctx.fillRect(cx - 10 * z, structY - 24 * z, 14 * z, 10 * z);
    drawGlassFilterColumn(
      ctx,
      cx + 26 * z,
      structY + 2 * z,
      14 * z,
      36 * z,
      building.activeCount > 0,
      timeSec + phase,
    );
  } else {
    // Lv.4 Steel Sea Ark: armored bridge with panoramic glass + beacon mast + twin filters
    ctx.fillStyle = '#1e3a5f';
    ctx.beginPath();
    ctx.roundRect(cx - 44 * z, structY - 38 * z, 60 * z, 36 * z, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.roundRect(cx - 38 * z, structY - 31 * z, 48 * z, 13 * z, 3);
    ctx.fill();
    ctx.stroke();
    // Glowing orange navigation beacon on roof
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.arc(cx - 14 * z, structY - 43 * z, 3.6 * z, 0, Math.PI * 2);
    ctx.fill();
    drawGlassFilterColumn(
      ctx,
      cx + 28 * z,
      structY + 2 * z,
      16 * z,
      42 * z,
      building.activeCount > 0,
      timeSec + phase,
    );
  }
  ctx.restore();

  // Animated grappling hook salvaging crates while working
  if (building.activeCount > 0) {
    drawGrapplingHookCast(ctx, cx + deckW * 0.36, y + 2 * z, z, timeSec, Math.round(phase * 10));
  }

  // Cooldown overheated filter canister
  if (building.cooldownCount > 0) {
    drawCooldownReactor(
      ctx,
      cx + deckW * 0.48,
      y - 4 * z,
      z,
      'raft',
      timeSec,
      formatCooldownRemaining(building.earliestCooldownResetAt, nowMs),
    );
  }

  // Queued drifting crates lined up beside raft
  if (building.queuedCount > 0) {
    drawQueuedDriftCrates(
      ctx,
      cx - deckW * 0.44,
      y + deckH * 0.25,
      building.queuedCount,
      z,
      timeSec,
    );
  }

  // Place our Runtime x Model ocean crew on the raft deck (Lead Captain front-and-center!)
  const workerHits: RenderedWorkerHitBox[] = [];
  const hasRealLead = building.leadWorker?.role === 'lead';
  const duty = hasRealLead
    ? resolveLeadDutyProfile({
        buildingTitle: building.title,
        workerTitle: building.leadWorker!.title,
        isEn,
        topologyAccentColor: building.leadWorker!.topologyAccentColor,
        topologyBadge: building.leadWorker!.topologyBadge,
      })
    : undefined;
  const leadWorkers = building.workers.filter((w) => w.role === 'lead');
  const subWorkers = leadsOnly
    ? building.workers
        .filter((w) => w.role !== 'lead' && (w.state === 'working' || w.state === 'approval'))
        .slice(0, 2)
    : building.workers.filter((w) => w.role !== 'lead');

  const spread = deckW * 0.28;
  const subSlots: ReadonlyArray<readonly [number, number]> = [
    [-spread, 2],
    [spread, 2],
    [-spread * 1.15, -4],
    [spread * 1.15, -4],
    [-spread * 0.55, 10],
    [spread * 0.55, 10],
    [0, 2],
  ];

  subWorkers.forEach((worker, idx) => {
    const slot = subSlots[idx % subSlots.length]!;
    const wx = cx + slot[0];
    const wy = y + slot[1] * z;
    drawPixelCharacter(
      ctx,
      wx,
      wy,
      z,
      worker,
      'raft',
      timeSec + idx + phase,
      worker.sessionId === hoveredWorkerId,
      undefined,
      isEn,
    );
    workerHits.push({ building, worker, cx: wx, cy: wy - 19 * z, radius: 17 * z });
  });

  leadWorkers.forEach((worker, idx) => {
    const lx = cx + (idx === 0 ? 0 : (idx % 2 === 1 ? -1 : 1) * 26 * z);
    const ly = y + 12 * z;
    const leadDuty = resolveLeadDutyProfile({
      buildingTitle: building.title,
      workerTitle: worker.title,
      isEn,
      topologyAccentColor: worker.topologyAccentColor,
      topologyBadge: worker.topologyBadge,
    });
    drawPixelCharacter(
      ctx,
      lx,
      ly,
      z,
      worker,
      'raft',
      timeSec + idx + phase,
      worker.sessionId === hoveredWorkerId,
      leadDuty,
      isEn,
    );
    workerHits.push({ building, worker, cx: lx, cy: ly - 26 * z, radius: 24 * z });
  });

  // Attention exclamation diamond perched cleanly above superstructure & lead status bubble
  if (building.attentionCount > 0) {
    drawAttentionAlert(ctx, cx, structY - 64 * z, z, 'raft', building.attentionCount, timeSec);
  }

  // Clean nameplate pill beneath pontoon
  if (z >= 0.54 || selected || hovered || building.attentionCount > 0 || hasRealLead) {
    drawBuildingLabel(
      ctx,
      cx,
      y + deckH * 0.5 + 24 * z,
      building,
      pal,
      z,
      selected || hovered,
      duty,
    );
  }

  return {
    buildingHit: {
      building,
      cx,
      cy: y,
      x1: cx - deckW * 0.54,
      y1: structY - 40 * z,
      x2: cx + deckW * 0.54,
      y2: y + deckH * 0.58,
    },
    workerHits,
  };
}
