import { getAchievementTitle, type WorldSkin, type WorldSnapshot } from '../model.ts';
import { getSkinCopy, getWorldPalette } from './themes.ts';

export interface RenderPosterOptions {
  snapshot: WorldSnapshot;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  sourceCanvas: HTMLCanvasElement | null;
}

/**
 * Render a crisp 1200x750 shareable "Daily Report" pixel-styled PNG poster
 * combining the live isometric world snapshot, level progress, KPI cards, and achievement badges.
 */
export function renderDailyReportPoster(opts: RenderPosterOptions): string {
  const width = 1200;
  const height = 750;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const pal = getWorldPalette(opts.skin, opts.theme);
  const copy = getSkinCopy(opts.skin, opts.isEn);
  const { snapshot } = opts;

  // 1. Background gradient
  const bgGrad = ctx.createLinearGradient(0, 0, width, height);
  bgGrad.addColorStop(0, pal.skyTop);
  bgGrad.addColorStop(1, pal.skyBottom);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // Subtle decorative pixel grid dots
  ctx.fillStyle = pal.starColor;
  for (let gx = 28; gx < width; gx += 48) {
    for (let gy = 28; gy < height; gy += 48) {
      ctx.fillRect(gx, gy, 3, 3);
    }
  }

  // Outer pixel frame
  ctx.fillStyle = pal.badgeBg;
  ctx.fillRect(28, 28, width - 56, height - 56);
  ctx.strokeStyle = pal.roofTrim;
  ctx.lineWidth = 4;
  ctx.strokeRect(28, 28, width - 56, height - 56);
  ctx.strokeStyle = pal.badgeBorder;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(36, 36, width - 72, height - 72);

  // 2. Header band
  ctx.fillStyle = pal.roofTrim;
  ctx.fillRect(56, 56, 8, 56);

  ctx.fillStyle = pal.badgeText;
  ctx.font = '800 30px "Inter", "PingFang SC", system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(copy.reportTitle, 78, 56);

  ctx.fillStyle = pal.roofAccent;
  ctx.font = '600 15px ui-monospace, SFMono-Regular, Menlo, monospace';
  const subtitle = `${copy.reportSubtitle}  ·  ${snapshot.today.dayKey}`;
  ctx.fillText(subtitle, 78, 94);

  // Right level pill
  const rankTitle = opts.isEn
    ? snapshot.level.titleEn[opts.skin]
    : snapshot.level.titleZh[opts.skin];
  const levelText = `LV.${snapshot.level.level}  ${rankTitle}`;
  ctx.font = '800 18px ui-monospace, SFMono-Regular, Menlo, monospace';
  const badgeW = Math.max(210, ctx.measureText(levelText).width + 36);
  const badgeX = width - 56 - badgeW;
  ctx.fillStyle = pal.plazaFill;
  ctx.fillRect(badgeX, 58, badgeW, 50);
  ctx.strokeStyle = pal.roofTrim;
  ctx.lineWidth = 2;
  ctx.strokeRect(badgeX, 58, badgeW, 50);
  ctx.fillStyle = opts.theme === 'dark' ? '#f8fafc' : '#0f172a';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(levelText, badgeX + badgeW * 0.5, 83);

  // 3. Left live miniature viewport capture
  const mapX = 56;
  const mapY = 136;
  const mapW = 700;
  const mapH = 440;
  ctx.fillStyle = pal.skyBottom;
  ctx.fillRect(mapX, mapY, mapW, mapH);
  if (opts.sourceCanvas && opts.sourceCanvas.width > 0 && opts.sourceCanvas.height > 0) {
    // Crop tightly around the center floating island (~76%) so buildings pop crisply in the poster
    const cropScale = 0.76;
    const baseW = opts.sourceCanvas.width * cropScale;
    const baseH = opts.sourceCanvas.height * cropScale;
    const srcRatio = baseW / baseH;
    const dstRatio = mapW / mapH;
    let sw = baseW;
    let sh = baseH;
    if (srcRatio > dstRatio) {
      sw = baseH * dstRatio;
    } else {
      sh = baseW / dstRatio;
    }
    const sx = (opts.sourceCanvas.width - sw) * 0.5;
    const sy = Math.min(
      opts.sourceCanvas.height - sh,
      Math.max(0, (opts.sourceCanvas.height - sh) * 0.56),
    );
    ctx.drawImage(opts.sourceCanvas, sx, sy, sw, sh, mapX, mapY, mapW, mapH);
  }
  ctx.strokeStyle = pal.badgeBorder;
  ctx.lineWidth = 2;
  ctx.strokeRect(mapX, mapY, mapW, mapH);

  // 4. Right KPI column
  const colX = 782;
  const colW = width - 56 - colX;
  const kpis = [
    {
      label: opts.isEn ? 'TODAY DELIVERIES' : '今日完成回合',
      value: String(snapshot.today.completedTurns),
      accent: pal.activeGlow,
    },
    {
      label: opts.isEn ? 'TODAY XP EARNED' : '今日获得经验',
      value: `+${snapshot.today.xpEarned} XP`,
      accent: pal.floaterXp,
    },
    {
      label: opts.isEn ? `TOTAL ${copy.currencyName.toUpperCase()}` : `累计${copy.currencyName}`,
      value: String(snapshot.profile.credits),
      accent: pal.floaterCredit,
    },
    {
      label: opts.isEn ? 'PEAK ACTIVE CREW' : '今日最高并发小人',
      value: `${snapshot.today.peakWorkers} / ${snapshot.totals.totalSessions}`,
      accent: pal.roofAccent,
    },
    {
      label: opts.isEn ? 'APPROVALS CLEARED' : '今日拍板处理',
      value: String(snapshot.today.resolvedApprovals),
      accent: pal.attentionGlow,
    },
  ];

  kpis.forEach((kpi, idx) => {
    const ky = mapY + idx * 88;
    ctx.save();
    ctx.globalAlpha = 0.06;
    ctx.fillStyle = pal.badgeText;
    ctx.fillRect(colX, ky, colW, 76);
    ctx.restore();
    ctx.strokeStyle = pal.badgeBorder;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(colX, ky, colW, 76);
    ctx.fillStyle = kpi.accent;
    ctx.fillRect(colX, ky, 6, 76);

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.save();
    ctx.globalAlpha = 0.78;
    ctx.fillStyle = pal.badgeText;
    ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(kpi.label, colX + 18, ky + 13);
    ctx.restore();

    ctx.fillStyle = pal.badgeText;
    ctx.font = '800 28px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(kpi.value, colX + 18, ky + 34);
  });

  // 5. Recent real deliveries recap strip (makes the poster directly usable as a daily recap!)
  const recapLines =
    snapshot.recentDeliveries.length > 0
      ? snapshot.recentDeliveries
          .slice(0, 2)
          .map((d) => `${d.buildingTitle}: ${d.workerTitle} · ${d.summary}`)
      : snapshot.buildings
          .filter((b) => b.kind !== 'overflow')
          .slice(0, 2)
          .map((b) =>
            opts.isEn
              ? `${b.title} (Lv.${b.level}) · ${b.activeCount} active / ${b.completedTurns} turns`
              : `${b.title} (Lv.${b.level}) · ${b.activeCount} 活跃 / ${b.completedTurns} 次交付`,
          );

  const footY = 594;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = pal.badgeText;
  ctx.font = '700 13px ui-monospace, SFMono-Regular, Menlo, monospace';
  const xpSummary = `XP ${snapshot.level.currentLevelXp} / ${snapshot.level.nextLevelXp}  ·  ${
    opts.isEn ? 'STREAK' : '连续活跃'
  } ${snapshot.profile.streakDays}d`;
  ctx.fillText(xpSummary, mapX, footY);

  const barY = footY + 22;
  const barW = 420;
  const barH = 14;
  ctx.save();
  ctx.globalAlpha = 0.14;
  ctx.fillStyle = pal.badgeText;
  ctx.fillRect(mapX, barY, barW, barH);
  ctx.restore();
  ctx.fillStyle = pal.roofTrim;
  ctx.fillRect(mapX, barY, Math.round(barW * snapshot.level.progress), barH);
  ctx.strokeStyle = pal.badgeBorder;
  ctx.lineWidth = 1;
  ctx.strokeRect(mapX, barY, barW, barH);

  // Recent real deliveries lines beneath XP bar
  ctx.save();
  ctx.globalAlpha = 0.88;
  ctx.font = '600 12px "Inter", "PingFang SC", system-ui, sans-serif';
  ctx.fillStyle = pal.badgeText;
  recapLines.forEach((line, idx) => {
    const clipped = line.length > 56 ? `${line.slice(0, 55)}…` : line;
    ctx.fillText(`• ${clipped}`, mapX, barY + 22 + idx * 18);
  });
  ctx.restore();

  // Unlocked badges row
  const unlocked = snapshot.achievements.filter((a) => a.unlocked).slice(0, 4);
  let chipX = mapX + barW + 24;
  ctx.font = '700 12px "Inter", "PingFang SC", system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  for (const badge of unlocked) {
    const title = getAchievementTitle(badge, opts.skin, opts.isEn);
    const label = `★ ${title}`;
    const cw = Math.ceil(ctx.measureText(label).width) + 20;
    if (chipX + cw > width - 56) break;
    ctx.save();
    ctx.globalAlpha = 0.18;
    ctx.fillStyle = pal.floaterCredit;
    ctx.fillRect(chipX, footY + 14, cw, 30);
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = pal.floaterCredit;
    ctx.strokeRect(chipX, footY + 14, cw, 30);
    ctx.restore();
    ctx.fillStyle = pal.floaterCredit;
    ctx.textAlign = 'center';
    ctx.fillText(label, chipX + cw * 0.5, footY + 29);
    chipX += cw + 10;
  }

  // Footer signature
  ctx.save();
  ctx.globalAlpha = 0.65;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = pal.badgeText;
  ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText('AI PIER · TURN ANY WORKFLOW INTO A LIVING PIXEL WORLD', mapX, height - 38);
  ctx.restore();

  return canvas.toDataURL('image/png');
}
