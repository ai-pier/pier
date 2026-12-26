import { WORLD_GRID_SIZE } from '../model.ts';

export const ISO_TILE_W = 106;
export const ISO_TILE_H = 53;
export const WORLD_CENTER_TILE = (WORLD_GRID_SIZE - 1) * 0.5;

export interface IsoCamera {
  offsetX: number;
  offsetY: number;
  zoom: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface GridCoord {
  gx: number;
  gy: number;
}

export function isoToScreen(
  gx: number,
  gy: number,
  camera: IsoCamera,
  canvasWidth: number,
  canvasHeight: number,
): ScreenPoint {
  const halfW = ISO_TILE_W * 0.5 * camera.zoom;
  const halfH = ISO_TILE_H * 0.5 * camera.zoom;
  const centerX = canvasWidth * 0.5 + camera.offsetX;
  const centerY = canvasHeight * 0.52 + camera.offsetY;
  const relX = gx - WORLD_CENTER_TILE;
  const relY = gy - WORLD_CENTER_TILE;
  return {
    x: centerX + (relX - relY) * halfW,
    y: centerY + (relX + relY) * halfH,
  };
}

export function screenToIso(
  sx: number,
  sy: number,
  camera: IsoCamera,
  canvasWidth: number,
  canvasHeight: number,
): GridCoord {
  const halfW = ISO_TILE_W * 0.5 * camera.zoom;
  const halfH = ISO_TILE_H * 0.5 * camera.zoom;
  const centerX = canvasWidth * 0.5 + camera.offsetX;
  const centerY = canvasHeight * 0.52 + camera.offsetY;
  const dx = (sx - centerX) / halfW;
  const dy = (sy - centerY) / halfH;
  const gx = Math.floor((dx + dy) * 0.5 + WORLD_CENTER_TILE);
  const gy = Math.floor((dy - dx) * 0.5 + WORLD_CENTER_TILE);
  return { gx, gy };
}

export function clampGrid(coord: GridCoord): GridCoord {
  return {
    gx: Math.max(0, Math.min(WORLD_GRID_SIZE - 1, coord.gx)),
    gy: Math.max(0, Math.min(WORLD_GRID_SIZE - 1, coord.gy)),
  };
}

export function isInsideGrid(coord: GridCoord): boolean {
  return coord.gx >= 0 && coord.gx < WORLD_GRID_SIZE && coord.gy >= 0 && coord.gy < WORLD_GRID_SIZE;
}

export function clampZoom(zoom: number): number {
  return Math.max(0.38, Math.min(1.9, zoom));
}

/**
 * Comfortable walkable neighborhood zoom framing the central district clearly
 * instead of cramming the entire 24x24 island into a tiny postage stamp on mobile.
 */
export function defaultCameraForViewport(width: number, height: number): IsoCamera {
  const isNarrow = width < 640;
  const zoom = clampZoom(isNarrow ? 0.72 : Math.min(0.96, Math.max(0.76, width / 1320)));
  return {
    offsetX: 0,
    offsetY: Math.round(height * 0.02),
    zoom,
  };
}

export function overviewCameraForViewport(width: number, height: number): IsoCamera {
  const boardPixelWidth = WORLD_GRID_SIZE * ISO_TILE_W + 120;
  const boardPixelHeight = WORLD_GRID_SIZE * ISO_TILE_H + 180;
  const zoom = clampZoom(Math.min(width / boardPixelWidth, height / boardPixelHeight, 0.72));
  return { offsetX: 0, offsetY: 0, zoom };
}

export function formatCooldownRemaining(resetsAtIso: string | undefined, nowMs: number): string {
  if (!resetsAtIso) return 'CD';
  const target = Date.parse(resetsAtIso);
  if (!Number.isFinite(target)) return 'CD';
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec === 0) return 'READY';
  const hours = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (hours > 0) return `${hours}h${String(mins).padStart(2, '0')}m`;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
