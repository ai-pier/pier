import type { RuntimeArchetypeId } from '../character-identity.ts';
import { drawChibiBase } from './character-art-cyber.ts';

const SEA_INK = '#162336';

function drawSailorOutfit(
  ctx: CanvasRenderingContext2D,
  topColor: string,
  bottomColor: string,
  scarfColor: string,
  isLead: boolean,
): void {
  if (isLead) {
    // Admiral gold-trimmed naval coat back
    ctx.fillStyle = '#1e3a8a';
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(19, 36);
    ctx.lineTo(13.5, 51);
    ctx.quadraticCurveTo(28, 54.5, 42.5, 51);
    ctx.lineTo(37, 36);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  const grad = ctx.createLinearGradient(19, 36, 37, 51);
  grad.addColorStop(0, topColor);
  grad.addColorStop(1, bottomColor);
  ctx.fillStyle = grad;
  ctx.strokeStyle = SEA_INK;
  ctx.lineWidth = 1.7;
  ctx.beginPath();
  ctx.moveTo(21, 35.5);
  ctx.lineTo(35, 35.5);
  ctx.quadraticCurveTo(38.5, 43, 36.5, 51.5);
  ctx.lineTo(19.5, 51.5);
  ctx.quadraticCurveTo(17.5, 43, 21, 35.5);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Life-vest / nautical neckerchief
  ctx.fillStyle = scarfColor;
  ctx.beginPath();
  ctx.moveTo(21.5, 36);
  ctx.lineTo(34.5, 36);
  ctx.lineTo(28, 42);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

function drawCrewHands(ctx: CanvasRenderingContext2D, gloveColor = '#fde2c4'): void {
  ctx.fillStyle = gloveColor;
  ctx.strokeStyle = SEA_INK;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(17.8, 44, 3, 0, Math.PI * 2);
  ctx.arc(38.2, 44, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

export function drawRaftRuntimeCharacter(
  ctx: CanvasRenderingContext2D,
  runtimeId: RuntimeArchetypeId,
  accentColor: string,
  hashVariant: number,
  isLead: boolean,
): void {
  if (runtimeId === 'agy') {
    // Ark Captain: crisp white captain cap with gold anchor + navy coat + brass spyglass
    drawSailorOutfit(ctx, '#1e3a8a', '#0f172a', '#fbbf24', isLead);
    drawChibiBase(ctx, SEA_INK, '#1e293b', '#fff2e4', '#f4cfb0');
    // Captain cap brim & white crown
    ctx.fillStyle = '#0f172a';
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.ellipse(28, 17.8, 13.5, 3.6, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.moveTo(16.5, 17);
    ctx.lineTo(18.5, 10.5);
    ctx.quadraticCurveTo(28, 8.2, 37.5, 10.5);
    ctx.lineTo(39.5, 17);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Gold anchor insignia
    ctx.fillStyle = '#fbbf24';
    ctx.beginPath();
    ctx.arc(28, 13.8, 2.5, 0, Math.PI * 2);
    ctx.fill();
    drawCrewHands(ctx);
    // Brass spyglass telescope
    ctx.fillStyle = '#f59e0b';
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.roundRect(35.5, 39.5, 11.5, 4.2, 1.5);
    ctx.fill();
    ctx.stroke();
    return;
  }

  if (runtimeId === 'claude') {
    // Purifier Engineer: splash goggles + orange life vest + glowing cyan filter flask
    drawSailorOutfit(ctx, '#f97316', '#c2410c', '#38bdf8', isLead);
    drawChibiBase(ctx, SEA_INK, '#431407', '#fff2e4', '#f4cfb0');
    // Hair tuft + waterproof teal engineer cap
    ctx.fillStyle = '#0f766e';
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(28, 20.5, 11.6, Math.PI, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Oversized cyan splash goggles
    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.roundRect(19, 14.5, 18, 5.5, 2.8);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#7dd3fc';
    ctx.beginPath();
    ctx.arc(23.5, 17.2, 2.2, 0, Math.PI * 2);
    ctx.arc(32.5, 17.2, 2.2, 0, Math.PI * 2);
    ctx.fill();
    drawCrewHands(ctx, '#ea580c');
    // Glowing cyan freshwater filter flask
    ctx.fillStyle = '#22d3ee';
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.roundRect(36.5, 39, 7.5, 9.5, 3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(38, 41, 2, 4.5);
    return;
  }

  if (runtimeId === 'codex') {
    // Hull Welder: riveted steel welder helmet + blue overalls + glowing arc torch
    drawSailorOutfit(ctx, '#0284c7', '#1e3a8a', '#f97316', isLead);
    drawChibiBase(ctx, SEA_INK, '#1e293b', '#fff2e4', '#f4cfb0');
    ctx.fillStyle = '#64748b';
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.arc(28, 21, 12.2, Math.PI, 0);
    ctx.lineTo(41, 22);
    ctx.lineTo(15, 22);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Glowing cyan visor slit
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.roundRect(21, 14.5, 14, 4.5, 2);
    ctx.fill();
    ctx.stroke();
    drawCrewHands(ctx, '#475569');
    // Rivet welding torch
    ctx.fillStyle = '#94a3b8';
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.3;
    ctx.fillRect(36.5, 41, 8, 3.8);
    ctx.strokeRect(36.5, 41, 8, 3.8);
    ctx.fillStyle = '#fde047';
    ctx.beginPath();
    ctx.arc(46, 42.8, 2.5, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  if (runtimeId === 'acp') {
    // Signal Mate: bright yellow waterproof rain slicker hood + red-white nautical signal flag
    drawSailorOutfit(ctx, '#facc15', '#ca8a04', '#ef4444', isLead);
    drawChibiBase(ctx, SEA_INK, '#0f766e', '#fff2e4', '#f4cfb0');
    // Waterproof yellow rain hood
    ctx.fillStyle = '#fde047';
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.moveTo(15.5, 29);
    ctx.quadraticCurveTo(15, 12.5, 28, 10.5);
    ctx.quadraticCurveTo(41, 12.5, 40.5, 29);
    ctx.lineTo(37.5, 23.5);
    ctx.quadraticCurveTo(28, 16, 18.5, 23.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    drawCrewHands(ctx, '#eab308');
    // Nautical red-white signal flag on pole
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(39, 49);
    ctx.lineTo(39, 34);
    ctx.stroke();
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(39.5, 34, 9.5, 6.5);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(42.5, 35.8, 3.5, 3);
    ctx.strokeRect(39.5, 34, 9.5, 6.5);
    return;
  }

  if (runtimeId === 'pi') {
    // Hook Scavenger: woven angler hat + turquoise tank + steel 3-prong grappling hook
    drawSailorOutfit(ctx, '#2dd4bf', '#0f766e', '#fde047', isLead);
    drawChibiBase(ctx, SEA_INK, '#78350f', '#fff2e4', '#f4cfb0');
    // Woven fisherman hat
    ctx.fillStyle = '#fde68a';
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.ellipse(28, 17.5, 14.5, 4, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#eab308';
    ctx.beginPath();
    ctx.arc(28, 17, 8.8, Math.PI, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    drawCrewHands(ctx);
    // Steel 3-prong grappling hook
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(39, 48);
    ctx.lineTo(42, 36);
    ctx.moveTo(37.5, 38.5);
    ctx.lineTo(42, 34.5);
    ctx.lineTo(46.5, 38.5);
    ctx.stroke();
    return;
  }

  if (runtimeId === 'zcode') {
    // Deep-Sea Diver: vintage brass porthole dive helmet + glowing cyan glass + dive suit
    drawSailorOutfit(ctx, '#ec4899', '#9d174d', '#fbbf24', isLead);
    drawChibiBase(ctx, SEA_INK, '#78350f', '#fff2e4', '#f4cfb0');
    // Vintage round brass diving helmet
    const brass = ctx.createRadialGradient(24, 18, 2, 28, 22, 14);
    brass.addColorStop(0, '#fde047');
    brass.addColorStop(1, '#b45309');
    ctx.fillStyle = brass;
    ctx.strokeStyle = SEA_INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.arc(28, 23, 12.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // Glowing circular porthole visor with crossbars
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.arc(28, 23.5, 6.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = '#92400e';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(21.5, 23.5);
    ctx.lineTo(34.5, 23.5);
    ctx.moveTo(28, 17);
    ctx.lineTo(28, 30);
    ctx.stroke();
    drawCrewHands(ctx, '#92400e');
    return;
  }

  // Custom / third-party Runtime: sailor stripes + deterministic hash hat + orange life buoy
  drawSailorOutfit(ctx, '#f8fafc', accentColor, '#f97316', isLead);
  drawChibiBase(ctx, SEA_INK, '#1e3a8a', '#fff2e4', '#f4cfb0');
  ctx.strokeStyle = SEA_INK;
  ctx.lineWidth = 1.6;
  ctx.fillStyle = accentColor;
  if (hashVariant % 2 === 0) {
    // Pirate/drifter bandana
    ctx.beginPath();
    ctx.arc(28, 20, 11.6, Math.PI, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else {
    // Sailor swab cap
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.roundRect(18, 12.5, 20, 7.5, 3.5);
    ctx.fill();
    ctx.stroke();
  }
  drawCrewHands(ctx);
  // Orange life-buoy ring
  ctx.strokeStyle = '#f97316';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(40, 44, 4.8, 0, Math.PI * 2);
  ctx.stroke();
}
