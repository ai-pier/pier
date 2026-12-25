// Crisp 2.5D isometric sprite atlas manifest (12 sprites, 1224x784, 198 KB WebP)
import atlasUrl from './world-atlas.webp';

export interface SpriteRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type WorldSpriteId =
  | 'cyber_lv1'
  | 'cyber_lv2'
  | 'cyber_lv3'
  | 'cyber_lv4'
  | 'farm_lv1'
  | 'farm_lv2'
  | 'farm_lv3'
  | 'farm_lv4'
  | 'char_cyber_lead'
  | 'char_cyber_worker'
  | 'char_farm_lead'
  | 'char_farm_worker';

export const WORLD_ATLAS_SPRITES: Readonly<Record<WorldSpriteId, SpriteRect>> = {
  cyber_lv1: {
    x: 8,
    y: 8,
    w: 260,
    h: 204,
  },
  cyber_lv2: {
    x: 284,
    y: 8,
    w: 280,
    h: 263,
  },
  cyber_lv3: {
    x: 580,
    y: 8,
    w: 285,
    h: 300,
  },
  cyber_lv4: {
    x: 896,
    y: 8,
    w: 320,
    h: 272,
  },
  farm_lv1: {
    x: 8,
    y: 324,
    w: 260,
    h: 237,
  },
  farm_lv2: {
    x: 284,
    y: 324,
    w: 280,
    h: 271,
  },
  farm_lv3: {
    x: 580,
    y: 324,
    w: 300,
    h: 282,
  },
  farm_lv4: {
    x: 896,
    y: 324,
    w: 320,
    h: 308,
  },
  char_cyber_lead: {
    x: 8,
    y: 648,
    w: 92,
    h: 128,
  },
  char_cyber_worker: {
    x: 284,
    y: 648,
    w: 88,
    h: 128,
  },
  char_farm_lead: {
    x: 580,
    y: 648,
    w: 78,
    h: 128,
  },
  char_farm_worker: {
    x: 896,
    y: 648,
    w: 82,
    h: 128,
  },
} as const;

export const WORLD_ATLAS_DATA_URL: string = atlasUrl;
