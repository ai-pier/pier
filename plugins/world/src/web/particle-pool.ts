export const MAX_PARTICLES = 96;
export const MAX_FLOATERS = 24;

export type ParticleKind = 'spark' | 'steam' | 'coin' | 'ambient' | 'bubble' | 'splash';

interface ParticleSlot {
  active: boolean;
  kind: ParticleKind;
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
}

interface FloaterSlot {
  active: boolean;
  x: number;
  y: number;
  vy: number;
  life: number;
  maxLife: number;
  text: string;
  color: string;
  bg: string;
}

export class WorldEffectsPool {
  private readonly particles: ParticleSlot[];
  private readonly floaters: FloaterSlot[];
  private activeParticleCount = 0;
  private activeFloaterCount = 0;

  constructor() {
    this.particles = Array.from({ length: MAX_PARTICLES }, () => ({
      active: false,
      kind: 'spark',
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      life: 0,
      maxLife: 1,
      size: 2,
      color: '#ffffff',
    }));
    this.floaters = Array.from({ length: MAX_FLOATERS }, () => ({
      active: false,
      x: 0,
      y: 0,
      vy: -24,
      life: 0,
      maxLife: 1.8,
      text: '',
      color: '#ffffff',
      bg: 'rgba(15,23,42,0.85)',
    }));
  }

  get particleCount(): number {
    return this.activeParticleCount;
  }

  get floaterCount(): number {
    return this.activeFloaterCount;
  }

  hasActiveEffects(): boolean {
    return this.activeParticleCount > 0 || this.activeFloaterCount > 0;
  }

  spawnParticle(input: {
    kind: ParticleKind;
    x: number;
    y: number;
    vx: number;
    vy: number;
    maxLife: number;
    size: number;
    color: string;
  }): void {
    for (let i = 0; i < MAX_PARTICLES; i += 1) {
      const slot = this.particles[i]!;
      if (!slot.active) {
        slot.active = true;
        slot.kind = input.kind;
        slot.x = input.x;
        slot.y = input.y;
        slot.vx = input.vx;
        slot.vy = input.vy;
        slot.life = 0;
        slot.maxLife = Math.max(0.2, input.maxLife);
        slot.size = input.size;
        slot.color = input.color;
        this.activeParticleCount += 1;
        return;
      }
    }
  }

  spawnFloater(input: {
    x: number;
    y: number;
    text: string;
    color: string;
    bg: string;
    maxLife?: number;
  }): void {
    for (let i = 0; i < MAX_FLOATERS; i += 1) {
      const slot = this.floaters[i]!;
      if (!slot.active) {
        slot.active = true;
        slot.x = input.x;
        slot.y = input.y;
        slot.vy = -26;
        slot.life = 0;
        slot.maxLife = input.maxLife ?? 2.0;
        slot.text = input.text;
        slot.color = input.color;
        slot.bg = input.bg;
        this.activeFloaterCount += 1;
        return;
      }
    }
  }

  clear(): void {
    for (const p of this.particles) p.active = false;
    for (const f of this.floaters) f.active = false;
    this.activeParticleCount = 0;
    this.activeFloaterCount = 0;
  }

  update(dtSeconds: number): void {
    const dt = Math.min(0.1, Math.max(0, dtSeconds));
    let pCount = 0;
    for (let i = 0; i < MAX_PARTICLES; i += 1) {
      const p = this.particles[i]!;
      if (!p.active) continue;
      p.life += dt;
      if (p.life >= p.maxLife) {
        p.active = false;
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.kind === 'spark' || p.kind === 'splash') p.vy += 45 * dt;
      else if (p.kind === 'steam' || p.kind === 'bubble') p.vx += Math.sin(p.life * 6) * 5 * dt;
      pCount += 1;
    }
    this.activeParticleCount = pCount;

    let fCount = 0;
    for (let i = 0; i < MAX_FLOATERS; i += 1) {
      const f = this.floaters[i]!;
      if (!f.active) continue;
      f.life += dt;
      if (f.life >= f.maxLife) {
        f.active = false;
        continue;
      }
      f.y += f.vy * dt;
      fCount += 1;
    }
    this.activeFloaterCount = fCount;
  }

  render(ctx: CanvasRenderingContext2D, showFloaters: boolean): void {
    for (let i = 0; i < MAX_PARTICLES; i += 1) {
      const p = this.particles[i]!;
      if (!p.active) continue;
      const ratio = 1 - p.life / p.maxLife;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, ratio));
      ctx.fillStyle = p.color;
      const s = Math.max(1.5, Math.round(p.size));
      if (p.kind === 'bubble') {
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(p.x, p.y, s * 0.65, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
        ctx.beginPath();
        ctx.arc(p.x - s * 0.2, p.y - s * 0.2, Math.max(0.8, s * 0.22), 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'splash') {
        ctx.beginPath();
        ctx.arc(p.x, p.y, s * 0.55, 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'coin') {
        ctx.fillRect(Math.round(p.x - s * 0.5), Math.round(p.y - s * 0.5), s, s);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(
          Math.round(p.x - s * 0.25),
          Math.round(p.y - s * 0.25),
          Math.max(1, s * 0.4),
          Math.max(1, s * 0.4),
        );
      } else {
        ctx.fillRect(Math.round(p.x), Math.round(p.y), s, s);
      }
      ctx.restore();
    }

    if (!showFloaters) return;

    ctx.save();
    ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < MAX_FLOATERS; i += 1) {
      const f = this.floaters[i]!;
      if (!f.active) continue;
      const progress = f.life / f.maxLife;
      const alpha = progress < 0.72 ? 1 : Math.max(0, 1 - (progress - 0.72) / 0.28);
      ctx.globalAlpha = alpha;
      const padX = 7;
      const w = Math.ceil(ctx.measureText(f.text).width) + padX * 2;
      const h = 19;
      const rx = Math.round(f.x - w * 0.5);
      const ry = Math.round(f.y - h * 0.5);
      ctx.fillStyle = f.bg;
      ctx.fillRect(rx, ry, w, h);
      ctx.strokeStyle = f.color;
      ctx.lineWidth = 1;
      ctx.strokeRect(rx + 0.5, ry + 0.5, w - 1, h - 1);
      ctx.fillStyle = f.color;
      ctx.fillText(f.text, Math.round(f.x), Math.round(f.y + 0.5));
    }
    ctx.restore();
  }
}
