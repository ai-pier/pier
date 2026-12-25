import { useEffect, useRef } from 'react';
import type { CharacterIdentity } from '../character-identity.ts';
import type { WorldSkin } from '../model.ts';
import {
  CHAR_SPRITE_LOGICAL_H,
  CHAR_SPRITE_LOGICAL_W,
  getCompositedCharacterSprite,
} from './character-sprite-cache.ts';

interface WorldCharacterAvatarProps {
  identity: CharacterIdentity;
  role: 'lead' | 'child' | 'member';
  skin: WorldSkin;
  size?: number;
  className?: string;
}

/**
 * Renders the exact same offscreen-cached 2.5D Runtime x Model figurine used on the world canvas
 * inside tooltips, building drawers, session headers, and the Crew Codex modal.
 */
export function WorldCharacterAvatar({
  identity,
  role,
  skin,
  size = 44,
  className,
}: WorldCharacterAvatarProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const sprite = getCompositedCharacterSprite(identity, role, skin);
    if (!sprite) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.round(size);
    const height = Math.round((size * CHAR_SPRITE_LOGICAL_H) / CHAR_SPRITE_LOGICAL_W);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sprite, 0, 0, width, height);
  }, [identity, role, skin, size]);

  const height = Math.round((size * CHAR_SPRITE_LOGICAL_H) / CHAR_SPRITE_LOGICAL_W);

  return (
    <canvas
      ref={canvasRef}
      className={className ? `pw-char-avatar ${className}` : 'pw-char-avatar'}
      style={{ width: `${size}px`, height: `${height}px` }}
      aria-hidden="true"
    />
  );
}
