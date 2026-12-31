import type { PierEvent } from '@ai-pier/core';

export function matchesEventSessionFilter(
  event: PierEvent,
  sessions: ReadonlySet<string>,
): boolean {
  if (event.type === 'session.read_cursors.updated') {
    const raw =
      event.payload && typeof event.payload === 'object' ? event.payload.cursors : undefined;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const id of Object.keys(raw)) {
        if (sessions.has(id)) return true;
      }
      return false;
    }
  }
  if (event.type === 'attention.changed') {
    const ids =
      event.payload && typeof event.payload === 'object' ? event.payload.sessionIds : undefined;
    if (Array.isArray(ids) && ids.length > 0) {
      return ids.some((id) => typeof id === 'string' && sessions.has(id));
    }
    return true;
  }
  return sessions.has(event.sessionId);
}

export function defaultShouldReconnect(status?: number): boolean {
  return status !== 401 && status !== 403;
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function computeBackoffDelay(
  attempt: number,
  initialMs: number,
  maxMs: number,
  factor: number,
  jitterRatio: number,
  random: () => number,
): number {
  const base = Math.min(maxMs, initialMs * Math.pow(factor, Math.max(0, attempt - 1)));
  if (jitterRatio <= 0) return Math.max(0, Math.round(base));
  const sample = clampNumber(random(), 0, 1);
  const multiplier = 1 + (sample * 2 - 1) * jitterRatio;
  return Math.max(0, Math.min(maxMs, Math.round(base * multiplier)));
}
