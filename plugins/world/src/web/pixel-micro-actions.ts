import type { WorldSkin } from '../model.ts';
import type { WorldWorkPhase } from '../work-phase.ts';

/**
 * Draws compact, high-readability 2.5D micro-action props right beside a working character
 * so users can distinguish Research / Build / Verify at a single glance across all 3 skins.
 */
export function drawWorkerMicroAction(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  z: number,
  phaseType: WorldWorkPhase,
  skin: WorldSkin,
  animPhase: number,
  isLead: boolean,
): void {
  const sideX = x + (isLead ? 17 : 13.5) * z;
  const midY = y - (isLead ? 24 : 18) * z;

  ctx.save();
  if (phaseType === 'research') {
    if (skin === 'raft') {
      // Sweeping spyglass scout beam over the ocean
      const sweep = Math.sin(animPhase * 2.8) * 0.25;
      ctx.translate(sideX, midY);
      ctx.rotate(sweep);
      ctx.fillStyle = 'rgba(125, 211, 252, 0.32)';
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(18 * z, -7 * z);
      ctx.lineTo(18 * z, 7 * z);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#f59e0b';
      ctx.strokeStyle = '#162336';
      ctx.lineWidth = 1.1;
      ctx.fillRect(-2 * z, -2 * z, 9 * z, 4 * z);
      ctx.strokeRect(-2 * z, -2 * z, 9 * z, 4 * z);
    } else {
      // Floating open blueprint / recipe book with gentle page-turn bob
      const bob = Math.sin(animPhase * 4.2) * 1.8 * z;
      const bx = sideX;
      const by = midY + bob;
      ctx.fillStyle = skin === 'cyber' ? '#0f172a' : '#fffbeb';
      ctx.strokeStyle = skin === 'cyber' ? '#38bdf8' : '#b45309';
      ctx.lineWidth = 1.3;
      // Left & right open pages
      ctx.beginPath();
      ctx.moveTo(bx, by - 4 * z);
      ctx.lineTo(bx - 7.5 * z, by - 5.5 * z);
      ctx.lineTo(bx - 7.5 * z, by + 3.5 * z);
      ctx.lineTo(bx, by + 5 * z);
      ctx.lineTo(bx + 7.5 * z, by + 3.5 * z);
      ctx.lineTo(bx + 7.5 * z, by - 5.5 * z);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // Center spine + animated scan/reading bar
      ctx.beginPath();
      ctx.moveTo(bx, by - 4 * z);
      ctx.lineTo(bx, by + 5 * z);
      ctx.stroke();
      const scanY = by - 3 * z + ((animPhase * 1.4) % 1) * 5.5 * z;
      ctx.fillStyle = skin === 'cyber' ? '#38bdf8' : '#d97706';
      ctx.fillRect(bx + 1.5 * z, scanY, 4.5 * z, 1.3 * z);
    }
    ctx.restore();
    return;
  }

  if (phaseType === 'verify') {
    // Crisp live gauge / checklist card with sweeping scanline and green check dot
    const bob = Math.sin(animPhase * 3.2) * 1.4 * z;
    const vx = sideX;
    const vy = midY + bob;
    const cw = 13 * z;
    const ch = 12 * z;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
    ctx.strokeStyle = '#34d399';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.roundRect(vx - cw * 0.5, vy - ch * 0.5, cw, ch, 2.5);
    ctx.fill();
    ctx.stroke();

    // Animated horizontal verification bar + pulsing green check pip
    const fillW = (3 + ((animPhase * 1.8) % 1) * 6.5) * z;
    ctx.fillStyle = '#34d399';
    ctx.fillRect(vx - cw * 0.5 + 2.2 * z, vy - 2.5 * z, fillW, 2 * z);
    ctx.fillStyle = '#6ee7b7';
    ctx.fillRect(vx - cw * 0.5 + 2.2 * z, vy + 1.2 * z, 5.5 * z, 1.6 * z);
    ctx.beginPath();
    ctx.arc(vx + cw * 0.5 - 3 * z, vy + 2 * z, 1.6 * z, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  // phaseType === 'build': skin-tailored crafting micro-animation
  if (skin === 'cyber') {
    // Alternating golden-cyan arc-welding sparks
    for (let i = 0; i < 3; i += 1) {
      const t = (animPhase * 3.4 + i * 0.33) % 1;
      const angle = -0.9 + i * 0.75;
      const sx = sideX + Math.cos(angle) * (4 + t * 8) * z;
      const sy = midY + Math.sin(angle) * (4 + t * 8) * z - t * 3 * z;
      ctx.globalAlpha = 1 - t;
      ctx.fillStyle = i % 2 === 0 ? '#fde047' : '#22d3ee';
      ctx.fillRect(sx - 1.5 * z, sy - 1.5 * z, 3 * z, 3 * z);
    }
  } else if (skin === 'farm') {
    // Warm latte-art / bakery aroma steam curls rising softly
    ctx.strokeStyle = 'rgba(255, 251, 235, 0.9)';
    ctx.lineWidth = Math.max(1.2, 1.5 * z);
    for (let i = 0; i < 2; i += 1) {
      const t = (animPhase * 1.4 + i * 0.5) % 1;
      const sx = sideX + (i === 0 ? -2 : 2.5) * z + Math.sin(animPhase * 4 + i) * 2 * z;
      const sy = midY + 4 * z - t * 13 * z;
      ctx.globalAlpha = 1 - t;
      ctx.beginPath();
      ctx.arc(sx, sy, (2 + t * 1.4) * z, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else {
    // Ocean Raft: crisp turquoise purifier water droplets & valve turn pulse
    for (let i = 0; i < 3; i += 1) {
      const t = (animPhase * 2.6 + i * 0.33) % 1;
      const sx = sideX + (i - 1) * 4.5 * z;
      const sy = midY + 3 * z - Math.sin(t * Math.PI) * 10 * z;
      ctx.globalAlpha = 1 - t * 0.8;
      ctx.fillStyle = i === 1 ? '#ffffff' : '#38bdf8';
      ctx.beginPath();
      ctx.arc(sx, sy, 2 * z, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}
