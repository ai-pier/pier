import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { getAgentColor, type WorldPalette } from './themes.ts';

export function drawPixelCharacter(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  z: number,
  worker: WorldWorker,
  skin: WorldSkin,
  phase: number,
): void {
  const px = Math.max(1.4, 2.2 * z);
  const outfit = getAgentColor(worker.agent);
  const isLead = worker.role === 'lead';

  ctx.fillStyle = 'rgba(15, 23, 42, 0.35)';
  ctx.fillRect(Math.round(x - 3 * px), Math.round(y), Math.round(6 * px), Math.round(2 * px));

  const step = worker.state === 'working' ? Math.round(Math.sin(phase * 6)) : 0;
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(
    Math.round(x - 2 * px),
    Math.round(y - 2 * px + step),
    Math.round(1.6 * px),
    Math.round(2.4 * px),
  );
  ctx.fillRect(
    Math.round(x + 0.5 * px),
    Math.round(y - 2 * px - step),
    Math.round(1.6 * px),
    Math.round(2.4 * px),
  );

  ctx.fillStyle = outfit;
  ctx.fillRect(
    Math.round(x - 2.4 * px),
    Math.round(y - 6.2 * px),
    Math.round(4.8 * px),
    Math.round(4.2 * px),
  );

  ctx.fillStyle = skin === 'farm' ? '#fef3c7' : '#e2e8f0';
  ctx.fillRect(
    Math.round(x - 1.2 * px),
    Math.round(y - 5.2 * px),
    Math.round(2.4 * px),
    Math.round(2.4 * px),
  );

  const armLift = worker.state === 'working' ? Math.sin(phase * 8) * px : 0;
  ctx.fillStyle = '#fed7aa';
  ctx.fillRect(
    Math.round(x - 3.6 * px),
    Math.round(y - 5.6 * px + armLift),
    Math.round(1.3 * px),
    Math.round(2.6 * px),
  );
  ctx.fillRect(
    Math.round(x + 2.3 * px),
    Math.round(y - 5.6 * px - armLift),
    Math.round(1.3 * px),
    Math.round(2.6 * px),
  );

  if (worker.state === 'working') {
    ctx.fillStyle = skin === 'farm' ? '#ffffff' : '#22d3ee';
    ctx.fillRect(
      Math.round(x + 3.2 * px),
      Math.round(y - 6.2 * px - armLift),
      Math.round(1.8 * px),
      Math.round(2 * px),
    );
  }

  ctx.fillStyle = '#fde68a';
  ctx.fillRect(
    Math.round(x - 2.2 * px),
    Math.round(y - 10 * px),
    Math.round(4.4 * px),
    Math.round(3.8 * px),
  );

  if (skin === 'cyber') {
    ctx.fillStyle = isLead ? '#fbbf24' : '#22d3ee';
    ctx.fillRect(
      Math.round(x - 1.6 * px),
      Math.round(y - 8.4 * px),
      Math.round(3.2 * px),
      Math.round(1.1 * px),
    );
  } else {
    ctx.fillStyle = '#1f2937';
    ctx.fillRect(
      Math.round(x - 1.3 * px),
      Math.round(y - 8.4 * px),
      Math.round(0.9 * px),
      Math.round(1 * px),
    );
    ctx.fillRect(
      Math.round(x + 0.6 * px),
      Math.round(y - 8.4 * px),
      Math.round(0.9 * px),
      Math.round(1 * px),
    );
  }

  if (isLead) {
    ctx.fillStyle = skin === 'cyber' ? '#fbbf24' : '#b45309';
    ctx.fillRect(
      Math.round(x - 2.6 * px),
      Math.round(y - 11.4 * px),
      Math.round(5.2 * px),
      Math.round(1.6 * px),
    );
    if (skin === 'cyber') {
      ctx.fillRect(
        Math.round(x - 2 * px),
        Math.round(y - 12.6 * px),
        Math.round(1 * px),
        Math.round(1.4 * px),
      );
      ctx.fillRect(
        Math.round(x - 0.5 * px),
        Math.round(y - 13 * px),
        Math.round(1.2 * px),
        Math.round(1.8 * px),
      );
      ctx.fillRect(
        Math.round(x + 1.2 * px),
        Math.round(y - 12.6 * px),
        Math.round(1 * px),
        Math.round(1.4 * px),
      );
    }
  }

  if (worker.state === 'approval') {
    const hop = Math.abs(Math.sin(phase * 5)) * 2.5 * z;
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(
      Math.round(x - 1.6 * px),
      Math.round(y - 15.5 * px - hop),
      Math.round(3.2 * px),
      Math.round(3.4 * px),
    );
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(
      Math.round(x - 0.5 * px),
      Math.round(y - 14.8 * px - hop),
      Math.round(1 * px),
      Math.round(1.8 * px),
    );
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
    Math.round(x - 5 * z),
    Math.round(y - 22 * z),
    Math.round(10 * z),
    Math.round(22 * z),
  );
  const fillH = Math.round((8 + pulse * 8) * z);
  ctx.fillStyle = skin === 'cyber' ? '#c084fc' : '#f97316';
  ctx.fillRect(Math.round(x - 3.5 * z), Math.round(y - fillH - 2 * z), Math.round(7 * z), fillH);
  ctx.strokeStyle = '#e9d5ff';
  ctx.lineWidth = 1;
  ctx.strokeRect(
    Math.round(x - 5 * z) + 0.5,
    Math.round(y - 22 * z) + 0.5,
    Math.round(10 * z) - 1,
    Math.round(22 * z) - 1,
  );

  const text = `CD ${label}`;
  ctx.font = `700 ${Math.max(9, Math.round(10 * z))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const w = Math.ceil(ctx.measureText(text).width) + 8;
  const h = Math.round(15 * z);
  ctx.fillStyle = 'rgba(88, 28, 135, 0.92)';
  ctx.fillRect(Math.round(x - w * 0.5), Math.round(y - 38 * z), w, h);
  ctx.fillStyle = '#f5d0fe';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, Math.round(x), Math.round(y - 38 * z + h * 0.5));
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
    const qx = startX - i * 8 * z;
    const qy = startY + i * 4 * z;
    const hop = Math.abs(Math.sin(timeSec * 3.4 + i)) * 1.8 * z;
    ctx.fillStyle = skin === 'cyber' ? '#38bdf8' : '#fb923c';
    ctx.fillRect(
      Math.round(qx - 2.5 * z),
      Math.round(qy - 7 * z - hop),
      Math.round(5 * z),
      Math.round(7 * z),
    );
    ctx.fillStyle = '#fef3c7';
    ctx.fillRect(
      Math.round(qx - 2 * z),
      Math.round(qy - 10 * z - hop),
      Math.round(4 * z),
      Math.round(3 * z),
    );
  }
  const badge = `Q×${queuedCount}`;
  ctx.font = `700 ${Math.max(9, Math.round(9.5 * z))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const bw = Math.ceil(ctx.measureText(badge).width) + 7;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
  ctx.fillRect(Math.round(startX - bw * 0.5 - 6 * z), Math.round(startY - 23 * z), bw, 14);
  ctx.fillStyle = '#fde68a';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(badge, Math.round(startX - 6 * z), Math.round(startY - 16 * z));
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
  const bob = Math.sin(timeSec * 5.2) * 4 * z;
  const ay = y + bob;
  ctx.save();
  const ring = (timeSec * 1.8) % 1;
  ctx.strokeStyle = skin === 'cyber' ? '#fbbf24' : '#f97316';
  ctx.globalAlpha = 1 - ring;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(x, ay, (10 + ring * 12) * z, 0, Math.PI * 2);
  ctx.stroke();

  ctx.globalAlpha = 1;
  const r = 11 * z;
  ctx.fillStyle = skin === 'cyber' ? '#f59e0b' : '#ea580c';
  ctx.beginPath();
  ctx.moveTo(x, ay - r);
  ctx.lineTo(x + r, ay);
  ctx.lineTo(x, ay + r);
  ctx.lineTo(x - r, ay);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#fef3c7';
  ctx.lineWidth = 1.6;
  ctx.stroke();

  ctx.fillStyle = '#0f172a';
  ctx.font = `900 ${Math.max(11, Math.round(13 * z))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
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
): void {
  const maxChars = emphasized ? 16 : 10;
  const raw = building.title.trim();
  const title = raw.length > maxChars ? `${raw.slice(0, maxChars - 1)}…` : raw;
  const label = emphasized ? `Lv.${building.level} ${title}` : title;

  ctx.save();
  ctx.font = `700 ${Math.max(10, Math.round(11 * z))}px "Inter", "PingFang SC", system-ui, sans-serif`;
  const textW = Math.ceil(ctx.measureText(label).width);
  const padX = 7;
  const w = textW + padX * 2;
  const h = Math.max(18, Math.round(20 * z));
  const rx = Math.round(x - w * 0.5);
  const ry = Math.round(y - h * 0.5);

  ctx.fillStyle = pal.badgeBg;
  ctx.fillRect(rx, ry, w, h);
  ctx.strokeStyle = emphasized ? pal.roofTrim : pal.badgeBorder;
  ctx.lineWidth = emphasized ? 1.8 : 1;
  ctx.strokeRect(rx + 0.5, ry + 0.5, w - 1, h - 1);

  ctx.fillStyle = pal.badgeText;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, Math.round(x), Math.round(y + 0.5));
  ctx.restore();
}
