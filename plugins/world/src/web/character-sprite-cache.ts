import type {
  CharacterIdentity,
  ModelEmblemShape,
  ModelVisualProfile,
} from '../character-identity.ts';
import type { WorldSkin } from '../model.ts';
import { drawCyberRuntimeCharacter } from './character-art-cyber.ts';
import { drawFarmRuntimeCharacter } from './character-art-farm.ts';
import { drawRaftRuntimeCharacter } from './character-art-raft.ts';

export const CHAR_SPRITE_LOGICAL_W = 56;
export const CHAR_SPRITE_LOGICAL_H = 64;
const CHAR_SPRITE_SCALE = 2;
const MAX_CACHED_SPRITES = 96;

const spriteCache = new Map<string, HTMLCanvasElement>();

function drawModelEmblemIcon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  shape: ModelEmblemShape,
  fill: string,
): void {
  ctx.fillStyle = fill;
  ctx.beginPath();
  if (shape === 'star') {
    for (let i = 0; i < 8; i += 1) {
      const rad = i % 2 === 0 ? r : r * 0.42;
      const a = (i * Math.PI) / 4 - Math.PI / 2;
      const x = cx + Math.cos(a) * rad;
      const y = cy + Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  } else if (shape === 'hex') {
    for (let i = 0; i < 6; i += 1) {
      const a = (i * Math.PI) / 3 - Math.PI / 6;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  } else if (shape === 'diamond') {
    ctx.moveTo(cx, cy - r);
    ctx.lineTo(cx + r * 0.85, cy);
    ctx.lineTo(cx, cy + r);
    ctx.lineTo(cx - r * 0.85, cy);
    ctx.closePath();
  } else if (shape === 'prism') {
    ctx.moveTo(cx, cy - r);
    ctx.lineTo(cx + r * 0.92, cy + r * 0.78);
    ctx.lineTo(cx - r * 0.92, cy + r * 0.78);
    ctx.closePath();
  } else if (shape === 'shield') {
    ctx.moveTo(cx, cy - r);
    ctx.lineTo(cx + r * 0.85, cy - r * 0.45);
    ctx.lineTo(cx + r * 0.65, cy + r * 0.55);
    ctx.lineTo(cx, cy + r);
    ctx.lineTo(cx - r * 0.65, cy + r * 0.55);
    ctx.lineTo(cx - r * 0.85, cy - r * 0.45);
    ctx.closePath();
  } else if (shape === 'wave') {
    ctx.arc(cx, cy, r * 0.85, 0, Math.PI * 2);
  } else {
    ctx.arc(cx, cy, r * 0.72, 0, Math.PI * 2);
  }
  ctx.fill();
}

function drawModelTierAura(
  ctx: CanvasRenderingContext2D,
  model: ModelVisualProfile,
  skin: WorldSkin,
): void {
  if (model.family === 'default' && model.tier === 'standard') return;

  // Soft behind-character aura for flagship / balanced models
  if (model.tier === 'flagship') {
    const aura = ctx.createRadialGradient(28, 30, 4, 28, 30, 24);
    aura.addColorStop(0, `${model.accentColor}44`);
    aura.addColorStop(1, `${model.accentColor}00`);
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(28, 30, 24, 0, Math.PI * 2);
    ctx.fill();
  }

  // Fast tier: crisp speed winglet behind left shoulder
  if (model.tier === 'fast') {
    ctx.save();
    ctx.fillStyle = model.accentColor;
    ctx.strokeStyle = skin === 'cyber' ? '#0f172a' : '#432818';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(19, 36);
    ctx.lineTo(8.5, 31);
    ctx.lineTo(13, 38.5);
    ctx.lineTo(9.5, 42);
    ctx.lineTo(18.5, 42.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

function drawModelOverlayAccessories(
  ctx: CanvasRenderingContext2D,
  model: ModelVisualProfile,
  skin: WorldSkin,
): void {
  const ink = skin === 'cyber' ? '#0f172a' : '#432818';

  // Flagship tier: gleaming miniature golden crown hovering above headgear
  if (model.tier === 'flagship') {
    ctx.save();
    ctx.fillStyle = '#fbbf24';
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(21.5, 7.6);
    ctx.lineTo(22.5, 2.6);
    ctx.lineTo(25.4, 5.2);
    ctx.lineTo(28, 1.8);
    ctx.lineTo(30.6, 5.2);
    ctx.lineTo(33.5, 2.6);
    ctx.lineTo(34.5, 7.6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = model.accentColor;
    ctx.beginPath();
    ctx.arc(28, 5.6, 1.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  } else if (model.tier === 'balanced') {
    // Balanced tier: twin silver orbital sparks above crown
    ctx.save();
    ctx.fillStyle = model.glowColor;
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1;
    for (const [sx, sy] of [
      [23.5, 5.5],
      [32.5, 5.5],
    ] as const) {
      ctx.beginPath();
      ctx.arc(sx, sy, 2.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  // Model Family Floating Crest Medallion at top-right shoulder (clear visual differentiation)
  if (model.family !== 'default') {
    const bx = 46;
    const by = 23;
    ctx.save();
    ctx.fillStyle = skin === 'cyber' ? 'rgba(15, 23, 42, 0.92)' : 'rgba(67, 40, 24, 0.9)';
    ctx.strokeStyle = model.accentColor;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(bx, by, 7.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    drawModelEmblemIcon(ctx, bx, by, 4.4, model.emblemShape, model.glowColor);
    ctx.restore();
  }
}

export function getCompositedCharacterSprite(
  identity: CharacterIdentity,
  role: 'lead' | 'child' | 'member',
  skin: WorldSkin,
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const cached = spriteCache.get(identity.spriteCacheKey);
  if (cached) {
    // Touch LRU
    spriteCache.delete(identity.spriteCacheKey);
    spriteCache.set(identity.spriteCacheKey, cached);
    return cached;
  }

  const canvas = document.createElement('canvas');
  canvas.width = CHAR_SPRITE_LOGICAL_W * CHAR_SPRITE_SCALE;
  canvas.height = CHAR_SPRITE_LOGICAL_H * CHAR_SPRITE_SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.save();
  ctx.scale(CHAR_SPRITE_SCALE, CHAR_SPRITE_SCALE);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const isLead = role === 'lead';
  drawModelTierAura(ctx, identity.model, skin);
  if (skin === 'cyber') {
    drawCyberRuntimeCharacter(
      ctx,
      identity.runtimeId,
      identity.runtimeColor,
      identity.runtimeHashVariant,
      isLead,
    );
  } else if (skin === 'farm') {
    drawFarmRuntimeCharacter(
      ctx,
      identity.runtimeId,
      identity.runtimeColor,
      identity.runtimeHashVariant,
      isLead,
    );
  } else {
    drawRaftRuntimeCharacter(
      ctx,
      identity.runtimeId,
      identity.runtimeColor,
      identity.runtimeHashVariant,
      isLead,
    );
  }
  drawModelOverlayAccessories(ctx, identity.model, skin);
  ctx.restore();

  if (spriteCache.size >= MAX_CACHED_SPRITES) {
    const oldest = spriteCache.keys().next().value;
    if (oldest) spriteCache.delete(oldest);
  }
  spriteCache.set(identity.spriteCacheKey, canvas);
  return canvas;
}

export function clearCharacterSpriteCache(): void {
  spriteCache.clear();
}
