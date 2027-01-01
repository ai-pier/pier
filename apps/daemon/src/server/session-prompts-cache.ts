import type { SessionPromptsResponse } from '@ai-pier/core';
import type { EventStorage } from '../storage/event-types.ts';

interface CachedPromptsEntry {
  readonly data: SessionPromptsResponse;
  readonly expiresAtMs: number;
  readonly version: number;
}

const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_TTL_MS = 30_000;

const INVALIDATING_EVENT_TYPES = new Set<string>([
  'transcript.changed',
  'message.added',
  'message.updated',
  'session.updated',
  'turn.started',
  'turn.completed',
  'turn.failed',
  'turn.interrupted',
]);

/**
 * Bounded LRU + single-flight cache for `GET /api/sessions/:id/prompts`.
 * Entries are proactively invalidated whenever the daemon event bus observes
 * transcript or turn changes for the session, keeping repeat drawer opens instant
 * while preventing redundant history scans.
 */
export class SessionPromptsCache {
  private readonly entries = new Map<string, CachedPromptsEntry>();
  private readonly inFlight = new Map<string, Promise<SessionPromptsResponse>>();
  private readonly versions = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly unsubscribe: () => void;

  constructor(events: EventStorage, options: { maxEntries?: number; ttlMs?: number } = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.unsubscribe = events.subscribe((row) => {
      const sid = row.event.sessionId;
      if (!sid) return;
      if (!INVALIDATING_EVENT_TYPES.has(row.event.type)) return;
      this.invalidate(sid);
    });
  }

  invalidate(sessionId: string): void {
    this.entries.delete(sessionId);
    const nextVersion = (this.versions.get(sessionId) ?? 0) + 1;
    this.versions.set(sessionId, nextVersion);
    if (this.versions.size > this.maxEntries * 4) {
      for (const key of this.versions.keys()) {
        if (!this.entries.has(key) && !this.inFlight.has(key)) {
          this.versions.delete(key);
        }
        if (this.versions.size <= this.maxEntries * 2) break;
      }
    }
  }

  async getOrLoad(
    sessionId: string,
    load: () => Promise<SessionPromptsResponse>,
  ): Promise<{ data: SessionPromptsResponse; cached: boolean }> {
    const now = Date.now();
    const existing = this.entries.get(sessionId);
    const currentVersion = this.versions.get(sessionId) ?? 0;
    if (existing && existing.version === currentVersion && existing.expiresAtMs > now) {
      // Refresh LRU recency.
      this.entries.delete(sessionId);
      this.entries.set(sessionId, existing);
      return { data: existing.data, cached: true };
    }
    if (existing) this.entries.delete(sessionId);

    const active = this.inFlight.get(sessionId);
    if (active) {
      return { data: await active, cached: false };
    }

    const startVersion = currentVersion;
    const promise = (async () => {
      const data = await load();
      const latestVersion = this.versions.get(sessionId) ?? 0;
      if (latestVersion === startVersion) {
        this.entries.set(sessionId, {
          data,
          expiresAtMs: Date.now() + this.ttlMs,
          version: startVersion,
        });
        while (this.entries.size > this.maxEntries) {
          const oldestKey = this.entries.keys().next().value;
          if (oldestKey === undefined) break;
          this.entries.delete(oldestKey);
        }
      }
      return data;
    })();

    this.inFlight.set(sessionId, promise);
    try {
      const data = await promise;
      return { data, cached: false };
    } finally {
      if (this.inFlight.get(sessionId) === promise) {
        this.inFlight.delete(sessionId);
      }
    }
  }

  close(): void {
    this.unsubscribe();
    this.entries.clear();
    this.inFlight.clear();
    this.versions.clear();
  }
}
