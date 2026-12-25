export interface FencedProviderModelsEntry<T> {
  fingerprint: string;
  fetchedAt: number;
  models: readonly T[];
  generation: number;
}

/**
 * Per-provider in-memory model catalog cache with monotonic generation fencing.
 * Ensures a slow earlier fetch can never overwrite a newer refresh or extend its TTL,
 * and invalidations (upsert/remove) fence any in-flight fetches started before the mutation.
 */
export class FencedProviderModelCache<T> {
  private readonly entries = new Map<string, FencedProviderModelsEntry<T>>();
  private readonly generations = new Map<string, number>();

  begin(id: string): number {
    const next = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, next);
    return next;
  }

  invalidate(id: string): void {
    this.begin(id);
    this.entries.delete(id);
    const prefix = `${id}\0`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.begin(key);
        this.entries.delete(key);
      }
    }
    for (const key of this.generations.keys()) {
      if (key.startsWith(prefix)) {
        this.begin(key);
      }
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
    const latest = this.generations.get(id) ?? 0;
    if (generation < latest) {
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
