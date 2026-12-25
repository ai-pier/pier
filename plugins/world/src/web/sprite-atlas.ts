import {
  WORLD_ATLAS_DATA_URL,
  WORLD_ATLAS_SPRITES,
  type SpriteRect,
  type WorldSpriteId,
} from './assets/world-atlas.ts';

let atlasImage: HTMLImageElement | null = null;
let atlasReady = false;
const listeners = new Set<() => void>();

export function getWorldAtlasImage(onReady?: () => void): HTMLImageElement | null {
  if (atlasReady && atlasImage) return atlasImage;
  if (onReady) listeners.add(onReady);
  if (!atlasImage && typeof Image !== 'undefined') {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      atlasReady = true;
      for (const cb of listeners) cb();
      listeners.clear();
    };
    img.src = WORLD_ATLAS_DATA_URL;
    atlasImage = img;
    if (img.complete && img.naturalWidth > 0) {
      atlasReady = true;
    }
  }
  return atlasReady ? atlasImage : null;
}

export function getSpriteRect(id: WorldSpriteId): SpriteRect {
  return WORLD_ATLAS_SPRITES[id];
}

export function drawAtlasSprite(
  ctx: CanvasRenderingContext2D,
  atlas: HTMLImageElement,
  id: WorldSpriteId,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
): void {
  const rect = WORLD_ATLAS_SPRITES[id];
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(atlas, rect.x, rect.y, rect.w, rect.h, dx, dy, dw, dh);
  ctx.restore();
}

export function buildingSpriteId(
  skin: 'cyber' | 'farm' | 'raft',
  level: 1 | 2 | 3 | 4,
): WorldSpriteId {
  const base = skin === 'farm' ? 'farm' : 'cyber';
  return `${base}_lv${level}` as WorldSpriteId;
}

export function characterSpriteId(
  skin: 'cyber' | 'farm',
  role: 'lead' | 'child' | 'member',
): WorldSpriteId {
  const isLead = role === 'lead';
  if (skin === 'cyber') return isLead ? 'char_cyber_lead' : 'char_cyber_worker';
  return isLead ? 'char_farm_lead' : 'char_farm_worker';
}
