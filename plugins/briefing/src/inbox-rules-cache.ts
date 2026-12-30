import { createDefaultInboxRule, type InboxFilterRule } from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';

interface CachedRuleSet {
  version: string;
  rules: InboxFilterRule[];
}

/**
 * Write-invalidated, cross-instance consistent in-memory cache for inbox filter rules.
 *
 * Correctness invariants:
 * - Every lookup validates a lightweight persisted DB rule fingerprint (`getInboxRulesVersion`),
 *   so mutations made by another Service instance sharing the same SQLite/Postgres DB are
 *   observed immediately on the next read.
 * - Every cache fill captures `(generationBefore, dbVersionBefore)` before querying and commits
 *   to cache only when `generationBefore === currentGeneration` AND
 *   `dbVersionBefore === dbVersionAfter`, preventing slow stale queries from overwriting newer
 *   writes after invalidation.
 */
export class InboxRulesCache {
  private readonly store: BriefingStoreLike;
  private readonly now: () => number;
  private generation = 0;
  private allCache: CachedRuleSet | null = null;
  private readonly ownerCache = new Map<string, CachedRuleSet>();

  constructor(store: BriefingStoreLike, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  invalidate(ownerId?: string): void {
    this.generation += 1;
    this.allCache = null;
    if (ownerId) this.ownerCache.delete(ownerId);
    else this.ownerCache.clear();
  }

  async listAll(): Promise<InboxFilterRule[]> {
    const genBefore = this.generation;
    const versionBefore = await this.store.getInboxRulesVersion();
    if (
      this.generation === genBefore &&
      this.allCache !== null &&
      this.allCache.version === versionBefore
    ) {
      return this.allCache.rules;
    }

    const rules = await this.store.listAllInboxRules();
    const versionAfter = await this.store.getInboxRulesVersion();
    if (this.generation === genBefore && versionBefore === versionAfter) {
      this.allCache = { version: versionAfter, rules };
    }
    return rules;
  }

  async ensureOwnerRules(ownerId: string): Promise<InboxFilterRule[]> {
    const genBefore = this.generation;
    const versionBefore = await this.store.getInboxRulesVersion(ownerId);
    const cached = this.ownerCache.get(ownerId);
    if (
      this.generation === genBefore &&
      cached !== undefined &&
      cached.rules.length > 0 &&
      cached.version === versionBefore
    ) {
      return [...cached.rules];
    }

    const existing = await this.store.listInboxRules(ownerId);
    if (existing.length > 0) {
      const versionAfter = await this.store.getInboxRulesVersion(ownerId);
      if (this.generation === genBefore && versionBefore === versionAfter) {
        this.ownerCache.set(ownerId, { version: versionAfter, rules: existing });
      }
      return [...existing];
    }

    const nowIso = new Date(this.now()).toISOString();
    const saved = await this.store.saveInboxRule(createDefaultInboxRule(ownerId, nowIso));
    this.invalidate(ownerId);
    return [saved];
  }
}
