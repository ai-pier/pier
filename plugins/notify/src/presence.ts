import { DEFAULT_PRESENCE_TTL_MS } from './model.ts';

interface PresenceEntry {
  principalId: string;
  tabId: string;
  sessionId: string;
  expiresAt: number;
}

/**
 * In-memory active tab presence tracker keyed by (principalId, tabId).
 * A user viewing a target session in any live tab silences outbound notifications
 * for that user+session without altering Pier's Attention list.
 */
export class PresenceTracker {
  private readonly entries = new Map<string, PresenceEntry>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_PRESENCE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private key(principalId: string, tabId: string): string {
    return `${principalId}\0${tabId}`;
  }

  private prune(nowMs: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(k);
      }
    }
  }

  update(principalId: string, tabId: string, sessionId: string | null, active: boolean): void {
    const nowMs = this.now();
    this.prune(nowMs);
    const k = this.key(principalId, tabId);
    if (!active || !sessionId) {
      this.entries.delete(k);
      return;
    }
    this.entries.set(k, {
      principalId,
      tabId,
      sessionId,
      expiresAt: nowMs + this.ttlMs,
    });
  }

  isViewing(principalId: string, sessionId: string): boolean {
    const nowMs = this.now();
    this.prune(nowMs);
    for (const entry of this.entries.values()) {
      if (entry.principalId === principalId && entry.sessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  activeSessionsFor(principalId: string): string[] {
    const nowMs = this.now();
    this.prune(nowMs);
    const sessions = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.principalId === principalId) {
        sessions.add(entry.sessionId);
      }
    }
    return [...sessions];
  }

  clear(): void {
    this.entries.clear();
  }
}
