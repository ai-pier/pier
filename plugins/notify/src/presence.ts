import { DEFAULT_PRESENCE_TTL_MS } from './model.ts';

interface PresenceEntry {
  principalId: string;
  tabId: string;
  expiresAt: number;
}

/**
 * In-memory active tab presence tracker keyed by (principalId, tabId).
 * Any focused Pier tab silences outbound notifications for its owner.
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

  update(principalId: string, tabId: string, active: boolean): void {
    const nowMs = this.now();
    this.prune(nowMs);
    const k = this.key(principalId, tabId);
    if (!active) {
      this.entries.delete(k);
      return;
    }
    this.entries.set(k, {
      principalId,
      tabId,
      expiresAt: nowMs + this.ttlMs,
    });
  }

  isActive(principalId: string): boolean {
    this.prune(this.now());
    for (const entry of this.entries.values()) {
      if (entry.principalId === principalId) return true;
    }
    return false;
  }

  activeTabsFor(principalId: string): string[] {
    this.prune(this.now());
    const tabs: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.principalId === principalId) tabs.push(entry.tabId);
    }
    return tabs;
  }

  clear(): void {
    this.entries.clear();
  }
}
