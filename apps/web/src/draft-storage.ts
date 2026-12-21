import { discardImages, type DraftImage } from './draft-images.ts';

export const PROBE_KEY = 'ai-pier.draft.__probe__';

export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function browserLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function browserSessionStorage(): StorageLike | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function browserShareScope(): string {
  if (typeof location === 'undefined') return '';
  return new URLSearchParams(location.hash.slice(1)).get('share') || '';
}

export function defaultDiscardImages(images: readonly DraftImage[]): void {
  if (!images.length || typeof indexedDB === 'undefined') return;
  void discardImages(images).catch((error: unknown) => {
    console.warn('[ai-pier] Failed to discard evicted draft images:', error);
  });
}

export function resolveStorage(
  source: StorageLike | null | (() => StorageLike | null) | undefined,
  fallback: () => StorageLike | null,
): StorageLike | null {
  if (source === undefined) return fallback();
  if (typeof source === 'function') {
    try {
      return source();
    } catch {
      return null;
    }
  }
  return source;
}

export function listStorageKeys(storage: StorageLike): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

export function canWriteProbe(storage: StorageLike, value = '1'): boolean {
  try {
    storage.setItem(PROBE_KEY, value);
    storage.removeItem(PROBE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function createMapStorage(map: Map<string, string>): StorageLike {
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      let current = 0;
      for (const k of map.keys()) {
        if (current === index) return k;
        current++;
      }
      return null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}
