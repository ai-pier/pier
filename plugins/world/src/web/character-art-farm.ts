import type { RuntimeArchetypeId } from '../character-identity.ts';
import { drawChibiBase } from './character-art-cyber.ts';

const FARM_INK = '#432818';

function drawFarmOutfit(
  ctx: CanvasRenderingContext2D,
  shirtColor: string,
  apronColor: string,
  ribbonColor: string,
  isLead: boolean,
): void {
  if (isLead) {
    // Warm golden shawl behind lead curator
    ctx.fillStyle = '#f59e0b';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(19, 36);
    ctx.lineTo(14.5, 49.5);
    ctx.quadraticCurveTo(28, 53.5, 41.5, 49.5);
    ctx.lineTo(37, 36);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // Cozy tunic
  ctx.fillStyle = shirtColor;
  ctx.strokeStyle = FARM_INK;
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

  // Apron / pinafore panel
  ctx.fillStyle = apronColor;
  ctx.beginPath();
  ctx.roundRect(22.5, 39.5, 11, 11.2, 2.5);
  ctx.fill();
  ctx.stroke();

  // Cozy collar neckerchief
  ctx.fillStyle = ribbonColor;
  ctx.beginPath();
  ctx.moveTo(22, 36);
  ctx.lineTo(34, 36);
  ctx.lineTo(28, 41.5);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

function drawWarmHands(ctx: CanvasRenderingContext2D): void {
  ctx.fillStyle = '#fde2c4';
  ctx.strokeStyle = FARM_INK;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(17.8, 44, 3, 0, Math.PI * 2);
  ctx.arc(38.2, 44, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

export function drawFarmRuntimeCharacter(
  ctx: CanvasRenderingContext2D,
  runtimeId: RuntimeArchetypeId,
  accentColor: string,
  hashVariant: number,
  isLead: boolean,
): void {
  if (runtimeId === 'agy') {
    // Estate Curator: wide sunflower straw hat + red ribbon + flower basket
    drawFarmOutfit(ctx, '#fef3c7', '#84cc16', '#ef4444', isLead);
    drawChibiBase(ctx, FARM_INK, '#78350f', '#fff3e6', '#f5d2b3');
    // Wide woven straw hat brim
    ctx.fillStyle = '#fde047';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.ellipse(28, 17.5, 15.5, 4.6, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // Hat crown
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.arc(28, 17, 8.8, Math.PI, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Red ribbon + sunflower
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(19.5, 14.8, 17, 2.4);
    ctx.fillStyle = '#f97316';
    ctx.beginPath();
    ctx.arc(35, 15.5, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#78350f';
    ctx.beginPath();
    ctx.arc(35, 15.5, 1.3, 0, Math.PI * 2);
    ctx.fill();
    drawWarmHands(ctx);
    // Flower basket
    ctx.fillStyle = '#d97706';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.roundRect(35.5, 43, 9.5, 6.5, 2.5);
    ctx.fill();
    ctx.stroke();
    for (const [fx, fy, fc] of [
      [38, 42, '#f472b6'],
      [41.5, 41.5, '#fde047'],
      [43.2, 43, '#a78bfa'],
    ] as const) {
      ctx.fillStyle = fc;
      ctx.beginPath();
      ctx.arc(fx, fy, 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }

  if (runtimeId === 'claude') {
    // Pour-Over Barista: brown beret + caramel leather apron + copper pour-over kettle
    drawFarmOutfit(ctx, '#fffbeb', '#92400e', '#d97706', isLead);
    drawChibiBase(ctx, FARM_INK, '#451a03', '#fff3e6', '#f5d2b3');
    // Cozy barista beret
    ctx.fillStyle = '#78350f';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.ellipse(27.5, 14.5, 12.2, 5.8, -0.14, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(27, 8.8);
    ctx.lineTo(28.5, 6.5);
    ctx.stroke();
    drawWarmHands(ctx);
    // Gleaming copper pour-over kettle
    ctx.fillStyle = '#ea580c';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.roundRect(36, 41, 7.5, 7, 2.5);
    ctx.fill();
    ctx.stroke();
    // Gooseneck spout + steam curl
    ctx.strokeStyle = '#fdba74';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(43.5, 45);
    ctx.quadraticCurveTo(46.5, 42, 45.5, 38.5);
    ctx.stroke();
    return;
  }

  if (runtimeId === 'codex') {
    // Artisan Baker: tall fluffy snow-white chef toque + golden croissant tray
    drawFarmOutfit(ctx, '#ffffff', '#e2e8f0', '#38bdf8', isLead);
    drawChibiBase(ctx, FARM_INK, '#78350f', '#fff3e6', '#f5d2b3');
    // Fluffy chef toque
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(22.5, 12.5, 4.8, 0, Math.PI * 2);
    ctx.arc(28, 10.5, 5.4, 0, Math.PI * 2);
    ctx.arc(33.5, 12.5, 4.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.roundRect(18.5, 14.2, 19, 5.2, 2);
    ctx.fill();
    ctx.stroke();
    drawWarmHands(ctx);
    // Golden croissant on wooden tray
    ctx.fillStyle = '#b45309';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.ellipse(40.5, 46, 6.2, 2.4, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.ellipse(40.5, 43.8, 4.5, 2.6, -0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    return;
  }

  if (runtimeId === 'acp') {
    // Blossom Postman: sky-blue newsboy cap + satchel + white daisy bouquet
    drawFarmOutfit(ctx, '#bae6fd', '#0284c7', '#fbbf24', isLead);
    drawChibiBase(ctx, FARM_INK, '#78350f', '#fff3e6', '#f5d2b3');
    // Diagonal satchel strap
    ctx.strokeStyle = '#92400e';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(22, 36.5);
    ctx.lineTo(35, 49.5);
    ctx.stroke();
    // Vintage sky-blue newsboy cap
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(27.5, 19, 11.4, Math.PI, 0);
    ctx.lineTo(41, 19.5);
    ctx.lineTo(16, 19.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    drawWarmHands(ctx);
    // Daisy flower bouquet
    ctx.fillStyle = '#22c55e';
    ctx.fillRect(39.2, 41, 2, 7.5);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1;
    for (const [dx, dy] of [
      [38.5, 39.5],
      [42, 39.2],
      [40.2, 37.5],
    ] as const) {
      ctx.beginPath();
      ctx.arc(dx, dy, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.arc(40.2, 39, 1.3, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  if (runtimeId === 'pi') {
    // Meadow Beekeeper: sunny yellow bucket sunhat + overalls + glowing honey jar
    drawFarmOutfit(ctx, '#fef08a', '#3b82f6', '#f59e0b', isLead);
    drawChibiBase(ctx, FARM_INK, '#92400e', '#fff3e6', '#f5d2b3');
    // Bucket sunhat
    ctx.fillStyle = '#fde047';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(15.5, 19.5);
    ctx.quadraticCurveTo(28, 15.5, 40.5, 19.5);
    ctx.lineTo(36, 12.2);
    ctx.quadraticCurveTo(28, 9.5, 20, 12.2);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    drawWarmHands(ctx);
    // Glowing amber honey jar
    ctx.fillStyle = '#f59e0b';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.roundRect(36.5, 40.5, 7.5, 8.2, 3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#fef3c7';
    ctx.fillRect(37.5, 39, 5.5, 2.2);
    return;
  }

  if (runtimeId === 'zcode') {
    // Greenhouse Botanist: forest-green apron + twin-leaf sprout hair clip + brass watering can
    drawFarmOutfit(ctx, '#dcfce7', '#15803d', '#f472b6', isLead);
    drawChibiBase(ctx, FARM_INK, '#166534', '#fff3e6', '#f5d2b3');
    // Cozy warm hair bob + cute sprouting twin leaves
    ctx.fillStyle = '#5c3a21';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(28, 21, 11.4, Math.PI * 1.02, Math.PI * 1.98);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#4ade80';
    ctx.beginPath();
    ctx.ellipse(24.5, 10.5, 4.2, 2.1, -0.5, 0, Math.PI * 2);
    ctx.ellipse(31.5, 10.5, 4.2, 2.1, 0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    drawWarmHands(ctx);
    // Brass watering can
    ctx.fillStyle = '#eab308';
    ctx.strokeStyle = FARM_INK;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.roundRect(36.5, 42, 7.5, 6.5, 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(44, 45.5);
    ctx.lineTo(48, 41.5);
    ctx.stroke();
    return;
  }

  // Custom / third-party Runtime: deterministic woven scarf + 6 cozy hat variants
  drawFarmOutfit(ctx, '#fffbeb', accentColor, '#f43f5e', isLead);
  drawChibiBase(ctx, FARM_INK, '#78350f', '#fff3e6', '#f5d2b3');
  ctx.strokeStyle = FARM_INK;
  ctx.lineWidth = 1.6;
  ctx.fillStyle = accentColor;
  if (hashVariant % 3 === 0) {
    // Knit beanie with pom-pom
    ctx.beginPath();
    ctx.arc(28, 19.5, 11.4, Math.PI, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#fef3c7';
    ctx.beginPath();
    ctx.arc(28, 8.2, 2.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (hashVariant % 3 === 1) {
    // Cozy flower crown
    for (const [cx, cy, color] of [
      [20, 15.5, '#f472b6'],
      [25, 13.5, '#fde047'],
      [31, 13.5, '#60a5fa'],
      [36, 15.5, '#fb923c'],
    ] as const) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(cx, cy, 2.9, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  } else {
    // Cute ribbon boater hat
    ctx.fillStyle = '#fde68a';
    ctx.beginPath();
    ctx.ellipse(28, 17, 13.5, 3.8, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = accentColor;
    ctx.beginPath();
    ctx.roundRect(20, 11.5, 16, 5.2, 2);
    ctx.fill();
    ctx.stroke();
  }
  drawWarmHands(ctx);
}
