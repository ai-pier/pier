import { LRUCache } from 'lru-cache';

export const DEFAULT_PROVIDER_MODEL_CACHE_MAX_ENTRIES = 256;

export interface FencedProviderModelsEntry<T> {
  fingerprint: string;
  fetchedAt: number;
  models: readonly T[];
  generation: number;
}

/**
 * Bounded per-provider (and per-principal) in-memory model catalog cache with
 * monotonic generation fencing.
 * - Uses `LRUCache` so long-lived multi-tenant Hubs never grow unboundedly.
 * - Ensures a slow earlier fetch can never overwrite a newer refresh or extend its TTL.
 * - `evict(id)` removes every cached entry and generation fence for `id` (including all
 *   `${id}\0principal:*` partitions) while fencing any in-flight fetches started earlier.
 */
export class FencedProviderModelCache<T> {
  private readonly entries: LRUCache<string, FencedProviderModelsEntry<T>>;
  private readonly generations: LRUCache<string, number>;
  private readonly evictedFloors: LRUCache<string, number>;
  private generationSeq = 0;

  constructor(maxEntries: number = DEFAULT_PROVIDER_MODEL_CACHE_MAX_ENTRIES) {
    const cap = Math.max(1, Math.floor(maxEntries));
    this.entries = new LRUCache<string, FencedProviderModelsEntry<T>>({ max: cap });
    this.generations = new LRUCache<string, number>({ max: cap * 2 });
    this.evictedFloors = new LRUCache<string, number>({ max: cap });
  }

  get size(): number {
    return this.entries.size;
  }

  get generationSize(): number {
    return this.generations.size;
  }

  private baseProviderId(key: string): string {
    const sep = key.indexOf('\0');
    return sep >= 0 ? key.slice(0, sep) : key;
  }

  begin(id: string): number {
    const next = ++this.generationSeq;
    this.generations.set(id, next);
    return next;
  }

  invalidate(id: string): void {
    this.begin(id);
    this.entries.delete(id);
    const prefix = `${id}\0`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.begin(key);
        this.entries.delete(key);
      }
    }
    for (const key of [...this.generations.keys()]) {
      if (key.startsWith(prefix)) {
        this.begin(key);
      }
    }
  }

  /**
   * Immediately drop all cache entries and per-principal generation records for `id`
   * (used on plugin unregister / provider removal) while fencing any in-flight fetches.
   */
  evict(id: string): void {
    const floor = ++this.generationSeq;
    this.evictedFloors.set(id, floor);
    this.entries.delete(id);
    this.generations.delete(id);
    const prefix = `${id}\0`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
    for (const key of [...this.generations.keys()]) {
      if (key.startsWith(prefix)) this.generations.delete(key);
    }
  }

  getFresh(
    id: string,
    fingerprint: string,
    ttlMs: number,
    now: number = Date.now(),
  ): readonly T[] | undefined {
    const cached = this.entries.get(id);
    if (!cached || cached.fingerprint !== fingerprint) return undefined;
    if (now - cached.fetchedAt >= ttlMs) return undefined;
    return cached.models;
  }

  commit(
    id: string,
    generation: number,
    fingerprint: string,
    models: readonly T[],
    now: number = Date.now(),
  ): { committed: boolean; models: readonly T[] } {
    const floor = this.evictedFloors.get(this.baseProviderId(id)) ?? 0;
    const latest = this.generations.get(id) ?? 0;
    if (generation < floor || generation < latest) {
      const current = this.entries.get(id);
      if (current && current.fingerprint === fingerprint && current.generation > generation) {
        return { committed: false, models: current.models };
      }
      return { committed: false, models };
    }
    this.entries.set(id, { fingerprint, fetchedAt: now, models, generation });
    return { committed: true, models };
  }
}
