export const CONTENT_SEARCH_DEBOUNCE_MS = 250;
export const CONTENT_SEARCH_CACHE_MAX_ENTRIES = 32;
export const CONTENT_SEARCH_CACHE_TTL_MS = 15_000;

const NON_ASCII_RE = /[^\x00-\x7f]/;

/**
 * Trigger remote content search only when the query contains at least one
 * non-ASCII/CJK character OR at least two non-whitespace ASCII characters.
 * Prevents noisy single-letter ASCII queries like `"a"` while allowing `"信"`, `"26"`, `"hi"`.
 */
export function meetsContentSearchThreshold(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (NON_ASCII_RE.test(trimmed)) return true;
  let nonSpaceAscii = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) > 32) {
      nonSpaceAscii += 1;
      if (nonSpaceAscii >= 2) return true;
    }
  }
  return false;
}

export interface ContentSearchLruCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  clear(): void;
}

export function createContentSearchLruCache<T>(
  maxEntries = CONTENT_SEARCH_CACHE_MAX_ENTRIES,
  ttlMs = CONTENT_SEARCH_CACHE_TTL_MS,
  now: () => number = Date.now,
): ContentSearchLruCache<T> {
  const entries = new Map<string, { value: T; expiresAt: number }>();

  return {
    get(key: string): T | undefined {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      // Refresh LRU recency order.
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key: string, value: T): void {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, { value, expiresAt: now() + ttlMs });
      if (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
    },
    clear(): void {
      entries.clear();
    },
  };
}
