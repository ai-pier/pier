import type { WorldSkin } from '../model.ts';

export type WorldSoundKind = 'approval' | 'complete' | 'levelUp' | 'harvest';

/**
 * Zero-asset, default-muted Web Audio API pixel synthesizer.
 * Never allocates an AudioContext while muted or when the page is hidden.
 */
class WorldSoundSynth {
  private ctx: AudioContext | null = null;
  private lastPlayedAt = new Map<WorldSoundKind, number>();

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return null;
    if (!this.ctx) {
      const AudioCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return null;
      try {
        this.ctx = new AudioCtor();
      } catch (err) {
        console.debug('[pier-world] Web AudioContext initialization skipped', err);
        return null;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch((err) => {
        console.debug('[pier-world] Web AudioContext resume deferred', err);
      });
    }
    return this.ctx;
  }

  private playTone(
    ctx: AudioContext,
    freq: number,
    startOffset: number,
    duration: number,
    type: OscillatorType,
    peakGain: number,
  ): void {
    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(peakGain, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  play(kind: WorldSoundKind, skin: WorldSkin, enabled: boolean, isViewActive = true): void {
    if (!enabled || !isViewActive) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

    const nowMs = Date.now();
    const prev = this.lastPlayedAt.get(kind) ?? 0;
    if (nowMs - prev < 800) return;
    this.lastPlayedAt.set(kind, nowMs);

    const ctx = this.ensureContext();
    if (!ctx) return;

    const wave: OscillatorType =
      skin === 'cyber' ? 'triangle' : skin === 'farm' ? 'sine' : 'triangle';

    if (kind === 'approval') {
      // Gentle two-note alert chime (E5 -> A5) to catch attention on a side monitor
      this.playTone(ctx, 659.25, 0, 0.11, 'triangle', 0.055);
      this.playTone(ctx, 880, 0.1, 0.16, 'triangle', 0.06);
      return;
    }

    if (kind === 'complete') {
      // Crisp three-note delivery chord tailored per skin
      const notes =
        skin === 'cyber'
          ? [523.25, 659.25, 783.99]
          : skin === 'farm'
            ? [440, 554.37, 659.25]
            : [587.33, 739.99, 880];
      notes.forEach((f, idx) => this.playTone(ctx, f, idx * 0.065, 0.14, wave, 0.048));
      return;
    }

    if (kind === 'levelUp') {
      // Joyful four-note arpeggio (C5 -> E5 -> G5 -> C6)
      [523.25, 659.25, 783.99, 1046.5].forEach((f, idx) =>
        this.playTone(ctx, f, idx * 0.075, 0.18, wave, 0.055),
      );
      return;
    }

    // harvest / water drop confirmation blip
    this.playTone(ctx, skin === 'raft' ? 740 : 698.46, 0, 0.07, 'sine', 0.045);
    this.playTone(ctx, skin === 'raft' ? 987.77 : 932.33, 0.055, 0.09, 'sine', 0.04);
  }
}

export const worldSound = new WorldSoundSynth();
