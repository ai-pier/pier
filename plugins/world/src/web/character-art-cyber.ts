import type { RuntimeArchetypeId } from '../character-identity.ts';

const INK = '#151c2c';

export function drawChibiBase(
  ctx: CanvasRenderingContext2D,
  inkColor: string,
  bootColor: string,
  skinTop: string,
  skinBottom: string,
): void {
  // Stubby cute boots
  ctx.lineWidth = 1.7;
  ctx.strokeStyle = inkColor;
  ctx.fillStyle = bootColor;
  for (const bx of [23.5, 32.5]) {
    ctx.beginPath();
    ctx.ellipse(bx, 54, 4.2, 2.9, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  // Head shadow on neck
  ctx.fillStyle = skinBottom;
  ctx.beginPath();
  ctx.roundRect(24.5, 32.5, 7, 4.5, 2);
  ctx.fill();

  // Plump chibi head
  const grad = ctx.createRadialGradient(25, 20, 2, 28, 24, 13);
  grad.addColorStop(0, skinTop);
  grad.addColorStop(1, skinBottom);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.ellipse(28, 24.5, 11.2, 10.2, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Rosy cheeks
  ctx.fillStyle = 'rgba(244, 114, 182, 0.34)';
  ctx.beginPath();
  ctx.ellipse(21.2, 26.8, 2.3, 1.35, 0, 0, Math.PI * 2);
  ctx.ellipse(34.8, 26.8, 2.3, 1.35, 0, 0, Math.PI * 2);
  ctx.fill();

  // Cute expressive eyes with specular catchlight
  ctx.fillStyle = '#1e1b2e';
  for (const ex of [24.2, 31.8]) {
    ctx.beginPath();
    ctx.ellipse(ex, 24.6, 1.55, 2.05, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(ex - 0.5, 23.8, 0.65, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#1e1b2e';
  }

  // Warm tiny smile
  ctx.strokeStyle = '#7c4a3a';
  ctx.lineWidth = 1.1;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(28, 26.7, 2.1, 0.2 * Math.PI, 0.8 * Math.PI);
  ctx.stroke();
}

function drawTorso(
  ctx: CanvasRenderingContext2D,
  topColor: string,
  bottomColor: string,
  trimColor: string,
  isLead: boolean,
): void {
  if (isLead) {
    // Flowing commander back cape
    ctx.fillStyle = '#b45309';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(19, 36);
    ctx.lineTo(13.5, 51.5);
    ctx.quadraticCurveTo(28, 55, 42.5, 51.5);
    ctx.lineTo(37, 36);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  const grad = ctx.createLinearGradient(19, 36, 37, 51);
  grad.addColorStop(0, topColor);
  grad.addColorStop(1, bottomColor);
  ctx.fillStyle = grad;
  ctx.strokeStyle = INK;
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

  // Chest tech stripe / trim
  ctx.strokeStyle = trimColor;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(22.5, 41);
  ctx.lineTo(33.5, 41);
  ctx.stroke();

  // Tiny center core dot
  ctx.fillStyle = isLead ? '#fbbf24' : trimColor;
  ctx.beginPath();
  ctx.arc(28, 41, 2.1, 0, Math.PI * 2);
  ctx.fill();
}

function drawHands(ctx: CanvasRenderingContext2D, gloveColor: string): void {
  ctx.fillStyle = gloveColor;
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(17.8, 44, 3.1, 0, Math.PI * 2);
  ctx.arc(38.2, 44, 3.1, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

export function drawCyberRuntimeCharacter(
  ctx: CanvasRenderingContext2D,
  runtimeId: RuntimeArchetypeId,
  accentColor: string,
  hashVariant: number,
  isLead: boolean,
): void {
  if (runtimeId === 'agy') {
    // Starport Navigator: sleek indigo-white spacesuit + glowing violet panoramic helmet + holo star tablet
    drawTorso(ctx, '#eef2ff', '#6366f1', '#c4b5fd', isLead);
    drawChibiBase(ctx, INK, '#312e81', '#fff1e6', '#f2cdb0');
    // Helmet dome
    const helm = ctx.createLinearGradient(16, 11, 40, 26);
    helm.addColorStop(0, '#f8fafc');
    helm.addColorStop(1, '#c7d2fe');
    ctx.fillStyle = helm;
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.arc(28, 22, 12.6, Math.PI * 1.05, Math.PI * 1.95);
    ctx.lineTo(39.8, 24.5);
    ctx.quadraticCurveTo(28, 21.5, 16.2, 24.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Panoramic violet visor
    const visor = ctx.createLinearGradient(18, 17, 38, 24);
    visor.addColorStop(0, '#7c3aed');
    visor.addColorStop(0.5, '#a78bfa');
    visor.addColorStop(1, '#38bdf8');
    ctx.fillStyle = visor;
    ctx.beginPath();
    ctx.roundRect(18.5, 17.5, 19, 6.2, 3.1);
    ctx.fill();
    ctx.stroke();
    // Visor sheen + golden crest fin
    ctx.fillStyle = 'rgba(255,255,255,0.65)';
    ctx.fillRect(21, 18.8, 6, 1.5);
    ctx.fillStyle = '#fbbf24';
    ctx.beginPath();
    ctx.moveTo(28, 8.2);
    ctx.lineTo(30.5, 13.2);
    ctx.lineTo(25.5, 13.2);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    drawHands(ctx, '#4338ca');
    // Held glowing holo star-tablet
    ctx.fillStyle = '#2e1065';
    ctx.strokeStyle = '#c4b5fd';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.roundRect(35.5, 38.5, 9.5, 8, 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#e879f9';
    ctx.beginPath();
    ctx.arc(40.2, 42.5, 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  if (runtimeId === 'claude') {
    // Systems Archivist: terracotta hooded tech cloak + round amber spectacles + floating orange logic cube
    drawTorso(ctx, '#ea580c', '#9a3412', '#fde68a', isLead);
    drawChibiBase(ctx, INK, '#431407', '#fff1e6', '#f2cdb0');
    // Pointed tech hood
    ctx.fillStyle = '#c2410c';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.moveTo(15.5, 29);
    ctx.quadraticCurveTo(14.5, 13, 28, 10.5);
    ctx.quadraticCurveTo(41.5, 13, 40.5, 29);
    ctx.lineTo(37.5, 24);
    ctx.quadraticCurveTo(28, 16, 18.5, 24);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Glowing amber circuit trim on hood
    ctx.strokeStyle = '#fdba74';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(28, 22, 10.8, Math.PI * 1.15, Math.PI * 1.85);
    ctx.stroke();
    // Round scholar glasses
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 1.35;
    ctx.beginPath();
    ctx.arc(24.2, 24.6, 3.1, 0, Math.PI * 2);
    ctx.moveTo(27.3, 24.6);
    ctx.lineTo(28.7, 24.6);
    ctx.arc(31.8, 24.6, 3.1, 0, Math.PI * 2);
    ctx.stroke();
    drawHands(ctx, '#7c2d12');
    // Floating glowing orange geometric cube
    ctx.save();
    ctx.translate(41, 40);
    ctx.fillStyle = '#fb923c';
    ctx.strokeStyle = '#fef3c7';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(0, -5);
    ctx.lineTo(4.6, -2.3);
    ctx.lineTo(4.6, 2.8);
    ctx.lineTo(0, 5.4);
    ctx.lineTo(-4.6, 2.8);
    ctx.lineTo(-4.6, -2.3);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (runtimeId === 'codex') {
    // Mech Fabricator: sky-blue hard-hat + flipped-up cyan welding goggles + arc-welder tool
    drawTorso(ctx, '#0284c7', '#1e3a8a', '#7dd3fc', isLead);
    drawChibiBase(ctx, INK, '#0f172a', '#fff1e6', '#f2cdb0');
    // Industrial sky-blue hard-hat
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.arc(28, 21.5, 12.2, Math.PI, 0);
    ctx.lineTo(41.5, 22.5);
    ctx.lineTo(14.5, 22.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Flipped-up cyan welding goggles
    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.roundRect(19, 14.2, 18, 6, 3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#22d3ee';
    ctx.beginPath();
    ctx.arc(23.5, 17.2, 2.4, 0, Math.PI * 2);
    ctx.arc(32.5, 17.2, 2.4, 0, Math.PI * 2);
    ctx.fill();
    drawHands(ctx, '#0369a1');
    // Arc-welder tool with bright cyan spark tip
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.4;
    ctx.fillStyle = '#64748b';
    ctx.beginPath();
    ctx.roundRect(36, 40, 8.5, 4.2, 1.5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#67e8f9';
    ctx.beginPath();
    ctx.arc(45.5, 42.1, 2.6, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  if (runtimeId === 'acp') {
    // Protocol Courier: emerald twin-antenna headset + relay signal case
    drawTorso(ctx, '#14b8a6', '#0f766e', '#99f6e4', isLead);
    drawChibiBase(ctx, INK, '#134e4a', '#fff1e6', '#f2cdb0');
    // Sleek dark hair tuft + dual comms antennas
    ctx.fillStyle = '#1e293b';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(28, 20.5, 11.4, Math.PI * 1.05, Math.PI * 1.95);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Glowing emerald headset earcups + twin antennas
    ctx.strokeStyle = '#2dd4bf';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(17, 21);
    ctx.lineTo(14.5, 10.5);
    ctx.moveTo(39, 21);
    ctx.lineTo(41.5, 10.5);
    ctx.stroke();
    ctx.fillStyle = '#5eead4';
    ctx.beginPath();
    ctx.arc(14.5, 10.5, 2.2, 0, Math.PI * 2);
    ctx.arc(41.5, 10.5, 2.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#0d9488';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(14.2, 20.5, 4, 7.5, 2);
    ctx.roundRect(37.8, 20.5, 4, 7.5, 2);
    ctx.fill();
    ctx.stroke();
    drawHands(ctx, '#0f766e');
    // Glowing fiber relay briefcase
    ctx.fillStyle = '#042f2e';
    ctx.strokeStyle = '#5eead4';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.roundRect(36, 42, 9.5, 7.5, 2);
    ctx.fill();
    ctx.stroke();
    return;
  }

  if (runtimeId === 'pi') {
    // Micro-Core Tinker: yellow headlamp cap + denim overalls + chrome wrench
    drawTorso(ctx, '#3b82f6', '#1d4ed8', '#fde047', isLead);
    drawChibiBase(ctx, INK, '#78350f', '#fff1e6', '#f2cdb0');
    // Bright yellow engineer cap
    ctx.fillStyle = '#facc15';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.arc(28, 21, 11.8, Math.PI, 0);
    ctx.lineTo(41, 21.8);
    ctx.lineTo(16, 21.8);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Circular glowing headlamp
    ctx.fillStyle = '#fef9c3';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(28, 16.5, 3.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    drawHands(ctx, '#ca8a04');
    // Oversized chrome wrench
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.4;
    ctx.fillStyle = '#e2e8f0';
    ctx.beginPath();
    ctx.roundRect(37.5, 35, 3.4, 13, 1.4);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(39.2, 34.5, 3.6, 0.25 * Math.PI, 1.75 * Math.PI);
    ctx.fill();
    ctx.stroke();
    return;
  }

  if (runtimeId === 'zcode') {
    // Quantum Hacker: dark cyberpunk hoodie with neon magenta ear-fins + floating holo keyboard
    drawTorso(ctx, '#334155', '#0f172a', '#f472b6', isLead);
    drawChibiBase(ctx, INK, '#1e1b4b', '#fff1e6', '#f2cdb0');
    // Neon magenta cyber-hood with twin ear fins
    ctx.fillStyle = '#1e293b';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.arc(28, 21.5, 12.2, Math.PI * 0.95, Math.PI * 2.05);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#ec4899';
    ctx.beginPath();
    ctx.moveTo(18, 16);
    ctx.lineTo(15.5, 9.5);
    ctx.lineTo(22.5, 13.5);
    ctx.closePath();
    ctx.moveTo(38, 16);
    ctx.lineTo(40.5, 9.5);
    ctx.lineTo(33.5, 13.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Sleek neon visor bar
    ctx.fillStyle = '#f472b6';
    ctx.beginPath();
    ctx.roundRect(20, 22, 16, 4.2, 2);
    ctx.fill();
    ctx.stroke();
    drawHands(ctx, '#be185d');
    // Floating translucent holo-keyboard
    ctx.fillStyle = 'rgba(236, 72, 153, 0.78)';
    ctx.strokeStyle = '#fbcfe8';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.roundRect(21, 44.5, 15, 5, 1.5);
    ctx.fill();
    ctx.stroke();
    return;
  }

  // Custom / third-party Runtime: deterministic hash color + 6 distinct silhouettes
  drawTorso(ctx, accentColor, '#1e293b', '#f8fafc', isLead);
  drawChibiBase(ctx, INK, '#1e293b', '#fff1e6', '#f2cdb0');
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1.6;
  ctx.fillStyle = accentColor;
  if (hashVariant % 3 === 0) {
    // Antenna beret
    ctx.beginPath();
    ctx.ellipse(28, 15.5, 12, 5.2, -0.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(28, 10.5);
    ctx.lineTo(28, 6.8);
    ctx.stroke();
    ctx.fillStyle = '#fef08a';
    ctx.beginPath();
    ctx.arc(28, 6.5, 2, 0, Math.PI * 2);
    ctx.fill();
  } else if (hashVariant % 3 === 1) {
    // Tactical headband + mono-visor
    ctx.beginPath();
    ctx.roundRect(16.5, 15.5, 23, 5, 2.5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.roundRect(29, 21.5, 8.5, 4.5, 1.5);
    ctx.fill();
    ctx.stroke();
  } else {
    // Sleek scout helmet
    ctx.beginPath();
    ctx.arc(28, 20.5, 12, Math.PI, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.arc(28, 15.5, 2.6, 0, Math.PI * 2);
    ctx.fill();
  }
  drawHands(ctx, '#334155');
}
