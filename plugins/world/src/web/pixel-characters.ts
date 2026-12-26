import { resolveCharacterIdentity } from '../character-identity.ts';
import type { LeadDutyProfile } from '../lead-duty.ts';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { getWorkPhaseVisual } from '../work-phase.ts';
import {
  CHAR_SPRITE_LOGICAL_H,
  CHAR_SPRITE_LOGICAL_W,
  getCompositedCharacterSprite,
} from './character-sprite-cache.ts';
import { drawWorkerMicroAction } from './pixel-micro-actions.ts';
import type { WorldPalette } from './themes.ts';

function drawLeadStatusPill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  z: number,
  worker: WorldWorker,
  skin: WorldSkin,
  duty: LeadDutyProfile | undefined,
  phase: number,
  isEn: boolean,
): void {
  const isApproval = worker.state === 'approval';
  const isUnread = Boolean(worker.unread) && worker.state !== 'working';
  const isWorking = worker.state === 'working';
  const isCooldown = worker.state === 'cooldown';

  const icon = duty?.icon ?? '★';
  let text = `${icon}`;
  let bg = 'rgba(15, 23, 42, 0.88)';
  let border = duty?.accentColor ?? '#fbbf24';
  let fg = '#f8fafc';
  let dotColor: string | null = null;

  if (isApproval) {
    text = isEn ? `${icon} ! ACT` : `${icon} ! 拍板`;
    bg = 'rgba(180, 83, 9, 0.96)';
    border = '#fde047';
    fg = '#fffbeb';
  } else if (isUnread) {
    text = isEn ? `${icon} ✓ READY` : `${icon} ✓ 好了`;
    bg = 'rgba(6, 95, 70, 0.96)';
    border = '#34d399';
    fg = '#ecfdf5';
    dotColor = '#6ee7b7';
  } else if (isWorking) {
    const phaseVis = getWorkPhaseVisual(worker.workPhase ?? 'build', skin);
    text = isEn ? `${icon} ${phaseVis.shortTagEn}` : `${icon} ${phaseVis.shortTagZh}`;
    bg = 'rgba(15, 23, 42, 0.94)';
    border = phaseVis.accentColor;
    fg = '#ecfdf5';
    dotColor = phaseVis.accentColor;
  } else if (isCooldown) {
    text = `${icon} CD`;
    bg = 'rgba(88, 28, 135, 0.94)';
    border = '#d8b4fe';
    fg = '#f5d0fe';
  } else {
    text = `${icon} ${duty ? (isEn ? duty.labelEn : duty.labelZh) : isEn ? 'Lead' : '主控'}`;
    bg = 'rgba(15, 23, 42, 0.84)';
    border = duty?.accentColor ?? '#94a3b8';
    fg = '#e2e8f0';
  }

  const hop = isApproval || isUnread ? Math.abs(Math.sin(phase * 3.8)) * 2.5 * z : 0;
  const py = y - hop;

  ctx.save();
  const fontSize = Math.max(9.5, Math.round(10.5 * z));
  ctx.font = `800 ${fontSize}px "Inter", "PingFang SC", system-ui, sans-serif`;
  const dotSpace = dotColor ? 9 * z : 0;
  const w = Math.ceil(ctx.measureText(text).width) + 12 + dotSpace;
  const h = Math.max(18, Math.round(19 * z));
  const rx = Math.round(x - w * 0.5);
  const ry = Math.round(py - h);

  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(rx, ry, w, h, 9);
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = Math.max(1.4, 1.7 * z);
  ctx.stroke();

  // Speech bubble pointer triangle
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.moveTo(x - 3.5 * z, ry + h - 0.5);
  ctx.lineTo(x + 3.5 * z, ry + h - 0.5);
  ctx.lineTo(x, ry + h + 4 * z);
  ctx.closePath();
  ctx.fill();

  if (dotColor) {
    const pulse = 0.65 + 0.35 * Math.sin(phase * 6);
    ctx.fillStyle = dotColor;
    ctx.globalAlpha = pulse;
    ctx.beginPath();
    ctx.arc(rx + 8, ry + h * 0.5, 3 * z, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, rx + dotSpace * 0.5 + w * 0.5, ry + h * 0.5 + 0.5);
  ctx.restore();
}

export function drawPixelCharacter(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  z: number,
  worker: WorldWorker,
  skin: WorldSkin,
  phase: number,
  hovered = false,
  duty?: LeadDutyProfile,
  isEn = false,
): void {
  const identity = resolveCharacterIdentity({
    agent: worker.agent,
    role: worker.role,
    model: worker.model,
    modelLabel: worker.modelLabel,
    effort: worker.effort,
    skin,
    isEn,
  });
  const isLead = worker.role === 'lead';
  const working = worker.state === 'working';
  const unread = Boolean(worker.unread) && !working;
  const hasModelAccent = identity.model.family !== 'default';
  const ringColor = isLead
    ? (duty?.accentColor ?? '#fbbf24')
    : hasModelAccent
      ? identity.model.accentColor
      : identity.runtimeColor;

  // Soft isometric ground ring + elevated Commander Dais for Lead Coordinators
  ctx.save();
  if (isLead) {
    // Duty-colored outer command dais halo so every Lead's responsibility pops on the map
    const pulse = working ? 1 + 0.12 * Math.sin(phase * 4.5) : 1;
    ctx.beginPath();
    ctx.ellipse(x, y + 1.5 * z, 19.5 * z * pulse, 9.2 * z * pulse, 0, 0, Math.PI * 2);
    ctx.fillStyle = duty?.tintBg ?? 'rgba(251, 191, 36, 0.24)';
    ctx.fill();
    ctx.lineWidth = Math.max(1.8, 2.4 * z);
    ctx.strokeStyle = unread ? '#34d399' : ringColor;
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.ellipse(x, y + 1 * z, (isLead ? 15 : 10.5) * z, (isLead ? 7 : 4.8) * z, 0, 0, Math.PI * 2);
  ctx.fillStyle = hovered ? 'rgba(251, 191, 36, 0.34)' : 'rgba(15, 23, 42, 0.34)';
  ctx.fill();
  ctx.lineWidth = Math.max(1.3, (hovered ? 2.4 : isLead ? 2.1 : 1.6) * z);
  ctx.strokeStyle = hovered ? '#fbbf24' : isLead ? '#fbbf24' : ringColor;
  ctx.globalAlpha = working || hovered || isLead ? 0.98 : 0.7;
  ctx.stroke();

  // Flagship model double-ring shimmer
  if (identity.model.tier === 'flagship' && !isLead) {
    const pulse = 1 + 0.14 * Math.sin(phase * 3.8);
    ctx.beginPath();
    ctx.ellipse(x, y + 1 * z, 14 * z * pulse, 6.4 * z * pulse, 0, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(1, 1.2 * z);
    ctx.strokeStyle = '#fbbf24';
    ctx.globalAlpha = 0.5;
    ctx.stroke();
  }
  ctx.restore();

  // Draw offscreen-cached 2.5D Runtime x Model figurine (Lead is 1.35x larger for instant visual hierarchy!)
  const sprite = getCompositedCharacterSprite(identity, worker.role, skin);
  const scaleBoost = hovered ? 1.12 : 1;
  const targetH = (isLead ? 46 : 34) * z * scaleBoost;
  const targetW = (CHAR_SPRITE_LOGICAL_W / CHAR_SPRITE_LOGICAL_H) * targetH;
  const sway = working ? Math.sin(phase * 5.2) * 0.068 : Math.sin(phase * 1.6) * 0.015;
  const bob = working
    ? Math.abs(Math.sin(phase * 5.2)) * (identity.model.tier === 'fast' ? 4.4 : 3.4) * z
    : Math.sin(phase * 1.8) * 1.1 * z;

  if (sprite) {
    ctx.save();
    ctx.translate(x, y - bob);
    ctx.rotate(sway);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sprite, -targetW * 0.5, -targetH + 4 * z, targetW, targetH);
    ctx.restore();
  } else {
    const r = (isLead ? 9 : 6.5) * z;
    ctx.fillStyle = identity.runtimeColor;
    ctx.beginPath();
    ctx.arc(x, y - r * 1.4, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Subtle living spark for working flagship/fast models
  if (working && (identity.model.tier === 'flagship' || identity.model.tier === 'fast')) {
    const sparkPhase = (phase * 1.8) % 1;
    const sx = x + Math.sin(phase * 4.2) * 12 * z;
    const sy = y - (26 + sparkPhase * 18) * z;
    ctx.save();
    ctx.globalAlpha = 1 - sparkPhase;
    ctx.fillStyle = identity.model.tier === 'flagship' ? '#fde047' : identity.model.glowColor;
    ctx.beginPath();
    ctx.arc(sx, sy, 2.2 * z, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Tool-level micro-action animation beside active workers (Research / Build / Verify, 0 extra tokens)
  if (working && z >= 0.56) {
    drawWorkerMicroAction(ctx, x, y, z, worker.workPhase ?? 'build', skin, phase, isLead);
  }

  // Show floating status bubble above Lead ONLY when urgent/active/unread (keeps idle map clean & airy!)
  const leadHasLiveSignal =
    worker.state === 'approval' ||
    worker.state === 'working' ||
    worker.state === 'cooldown' ||
    unread;
  if (isLead && z >= 0.52 && (leadHasLiveSignal || hovered)) {
    drawLeadStatusPill(ctx, x, y - targetH - 3 * z, z, worker, skin, duty, phase, isEn);
    return;
  }

  // Mini unread green dot on finished non-lead worker
  if (!isLead && unread) {
    ctx.save();
    ctx.fillStyle = '#10b981';
    ctx.strokeStyle = '#ecfdf5';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(x + 9 * z, y - targetH + 6 * z, 4 * z, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // Mini exclamation pip on approval-blocked sub-worker
  if (worker.state === 'approval') {
    const hop = Math.abs(Math.sin(phase * 5)) * 3 * z;
    const badgeY = y - 45 * z - hop;
    ctx.save();
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.arc(x, badgeY, 6.5 * z, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#fef3c7';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.fillStyle = '#0f172a';
    ctx.font = `900 ${Math.max(9, Math.round(10 * z))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('!', x, badgeY + 0.5);
    ctx.restore();
  }
}

export function drawCooldownReactor(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  z: number,
  skin: WorldSkin,
  timeSec: number,
  label: string,
): void {
  const pulse = 0.45 + 0.55 * Math.sin(timeSec * 4.2);
  ctx.save();
  ctx.fillStyle = skin === 'cyber' ? '#1e1b4b' : '#431407';
  ctx.fillRect(
    Math.round(x - 5.5 * z),
    Math.round(y - 24 * z),
    Math.round(11 * z),
    Math.round(24 * z),
  );
  const fillH = Math.round((8 + pulse * 10) * z);
  ctx.fillStyle = skin === 'cyber' ? '#c084fc' : '#f97316';
  ctx.fillRect(Math.round(x - 4 * z), Math.round(y - fillH - 2 * z), Math.round(8 * z), fillH);
  ctx.strokeStyle = '#e9d5ff';
  ctx.lineWidth = 1;
  ctx.strokeRect(
    Math.round(x - 5.5 * z) + 0.5,
    Math.round(y - 24 * z) + 0.5,
    Math.round(11 * z) - 1,
    Math.round(24 * z) - 1,
  );

  const text = `CD ${label}`;
  ctx.font = `700 ${Math.max(9, Math.round(10 * z))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const w = Math.ceil(ctx.measureText(text).width) + 10;
  const h = Math.round(16 * z);
  ctx.fillStyle = 'rgba(88, 28, 135, 0.92)';
  ctx.fillRect(Math.round(x - w * 0.5), Math.round(y - 42 * z), w, h);
  ctx.fillStyle = '#f5d0fe';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, Math.round(x), Math.round(y - 42 * z + h * 0.5));
  ctx.restore();
}

export function drawQueueLine(
  ctx: CanvasRenderingContext2D,
  startX: number,
  startY: number,
  queuedCount: number,
  z: number,
  skin: WorldSkin,
  timeSec: number,
): void {
  const shown = Math.min(4, queuedCount);
  ctx.save();
  for (let i = 0; i < shown; i += 1) {
    const qx = startX - i * 9 * z;
    const qy = startY + i * 4.5 * z;
    const hop = Math.abs(Math.sin(timeSec * 3.4 + i)) * 2 * z;
    ctx.fillStyle = skin === 'cyber' ? '#38bdf8' : '#fb923c';
    ctx.fillRect(
      Math.round(qx - 3 * z),
      Math.round(qy - 8 * z - hop),
      Math.round(6 * z),
      Math.round(8 * z),
    );
    ctx.fillStyle = '#fef3c7';
    ctx.fillRect(
      Math.round(qx - 2.2 * z),
      Math.round(qy - 11.5 * z - hop),
      Math.round(4.4 * z),
      Math.round(3.5 * z),
    );
  }
  const badge = `Q×${queuedCount}`;
  ctx.font = `700 ${Math.max(9, Math.round(10 * z))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const bw = Math.ceil(ctx.measureText(badge).width) + 8;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
  ctx.fillRect(Math.round(startX - bw * 0.5 - 6 * z), Math.round(startY - 25 * z), bw, 15);
  ctx.fillStyle = '#fde68a';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(badge, Math.round(startX - 6 * z), Math.round(startY - 17.5 * z));
  ctx.restore();
}

export function drawAttentionAlert(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  z: number,
  skin: WorldSkin,
  count: number,
  timeSec: number,
): void {
  const bob = Math.sin(timeSec * 5.2) * 4.5 * z;
  const ay = y + bob;
  ctx.save();
  const ring = (timeSec * 1.8) % 1;
  ctx.strokeStyle = skin === 'cyber' ? '#fbbf24' : '#f97316';
  ctx.globalAlpha = 1 - ring;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.arc(x, ay, (11 + ring * 14) * z, 0, Math.PI * 2);
  ctx.stroke();

  ctx.globalAlpha = 1;
  const r = 12.5 * z;
  ctx.fillStyle = skin === 'cyber' ? '#f59e0b' : '#ea580c';
  ctx.beginPath();
  ctx.moveTo(x, ay - r);
  ctx.lineTo(x + r, ay);
  ctx.lineTo(x, ay + r);
  ctx.lineTo(x - r, ay);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#fef3c7';
  ctx.lineWidth = 1.8;
  ctx.stroke();

  ctx.fillStyle = '#0f172a';
  ctx.font = `900 ${Math.max(11, Math.round(13.5 * z))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(count > 1 ? `!${count}` : '!', Math.round(x), Math.round(ay + 0.5));
  ctx.restore();
}

export function drawBuildingLabel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  building: WorldBuilding,
  pal: WorldPalette,
  z: number,
  emphasized: boolean,
  duty?: LeadDutyProfile,
): void {
  const maxChars = emphasized ? 14 : 10;
  const raw = duty ? duty.shortName : building.title.trim();
  const title = raw.length > maxChars ? `${raw.slice(0, maxChars - 1)}…` : raw;
  const lvTag = duty ? `${duty.icon} Lv.${building.level}` : `Lv.${building.level}`;
  const lead = building.leadWorker?.role === 'lead' ? building.leadWorker : undefined;
  const statusDot =
    lead?.state === 'working'
      ? '#4ade80'
      : lead?.unread
        ? '#34d399'
        : building.attentionCount > 0
          ? '#fbbf24'
          : null;

  ctx.save();
  const fontSize = Math.max(9.5, Math.round(10.5 * z));
  ctx.font = `700 ${fontSize}px "Inter", "PingFang SC", system-ui, sans-serif`;
  const titleW = Math.ceil(ctx.measureText(title).width);
  ctx.font = `800 ${Math.max(8.5, fontSize - 1)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const lvW = Math.ceil(ctx.measureText(lvTag).width) + 8;

  const padX = 6;
  const gap = 4;
  const dotSpace = statusDot ? 10 : 0;
  const w = lvW + gap + titleW + padX * 2 + dotSpace;
  const h = Math.max(18, Math.round(20 * z));
  const rx = Math.round(x - w * 0.5);
  const ry = Math.round(y - h * 0.5);

  ctx.fillStyle = pal.badgeBg;
  ctx.beginPath();
  ctx.roundRect(rx, ry, w, h, 6);
  ctx.fill();
  ctx.strokeStyle = emphasized
    ? (duty?.accentColor ?? pal.roofTrim)
    : (duty?.accentColor ?? pal.badgeBorder);
  ctx.lineWidth = emphasized || duty ? 1.7 : 1;
  ctx.stroke();

  // Level + duty icon pill inside nameplate
  ctx.fillStyle = duty?.accentColor ?? pal.roofTrim;
  ctx.beginPath();
  ctx.roundRect(rx + 4, ry + 3, lvW, h - 6, 4);
  ctx.fill();

  ctx.fillStyle = '#0f172a';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(lvTag, rx + 4 + lvW * 0.5, ry + h * 0.5 + 0.5);

  ctx.font = `700 ${fontSize}px "Inter", "PingFang SC", system-ui, sans-serif`;
  ctx.fillStyle = pal.badgeText;
  ctx.textAlign = 'left';
  ctx.fillText(title, rx + 4 + lvW + gap, ry + h * 0.5 + 0.5);

  if (statusDot) {
    ctx.fillStyle = statusDot;
    ctx.beginPath();
    ctx.arc(rx + w - 9, ry + h * 0.5, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}
