import { WORLD_GRID_SIZE } from '../model.ts';

export const ISO_TILE_W = 84;
export const ISO_TILE_H = 42;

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
  const centerY = canvasHeight * 0.5 + camera.offsetY - (WORLD_GRID_SIZE - 1) * halfH * 0.92;
  return {
    x: centerX + (gx - gy) * halfW,
    y: centerY + (gx + gy) * halfH,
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
  const centerY = canvasHeight * 0.5 + camera.offsetY - (WORLD_GRID_SIZE - 1) * halfH * 0.92;
  const dx = (sx - centerX) / halfW;
  const dy = (sy - centerY) / halfH;
  const gx = Math.floor((dx + dy) * 0.5);
  const gy = Math.floor((dy - dx) * 0.5);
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
  return Math.max(0.55, Math.min(1.85, zoom));
}

export function defaultCameraForViewport(width: number, height: number): IsoCamera {
  const boardPixelWidth = WORLD_GRID_SIZE * ISO_TILE_W + 120;
  const boardPixelHeight = WORLD_GRID_SIZE * ISO_TILE_H + 220;
  const fitW = width / boardPixelWidth;
  const fitH = height / boardPixelHeight;
  const zoom = clampZoom(Math.min(fitW, fitH, 1.18));
  return {
    offsetX: 0,
    offsetY: Math.round(height * 0.04),
    zoom,
  };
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
