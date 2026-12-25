export const SCOPE_STORAGE_KEY = 'pier.matters.sidebar.scope.v1';
export const DRILL_STORAGE_KEY = 'pier.matters.sidebar.drill.v1';
export const COORD_READ_STORAGE_KEY = 'pier.matters.coordReadAt.v1';
export const LAST_SESSION_BY_SCOPE_KEY = 'pier.matters.lastSessionByScope.v1';
export const PARALLEL_TREE_STORAGE_KEY = 'pier.matters.sidebar.parallelTree.v1';
export const PINNED_MATTERS_STORAGE_KEY = 'pier.matters.sidebar.pinned.v1';
export const TREE_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.treeExpanded.v1';
export const TREE_CHILDREN_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.treeChildrenExpanded.v1';
export const TREE_COLD_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.treeColdExpanded.v1';
export const TREE_STANDALONE_HOT_EXPANDED_STORAGE_KEY =
  'pier.matters.sidebar.standaloneHotExpanded.v1';

const parallelTreeListeners = new Set<() => void>();

export function readStorageString(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

export function writeStorageString(key: string, value: string) {
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function readParallelTreeEnabled(): boolean {
  return readStorageString(PARALLEL_TREE_STORAGE_KEY) === '1';
}

export function writeParallelTreeEnabled(enabled: boolean) {
  writeStorageString(PARALLEL_TREE_STORAGE_KEY, enabled ? '1' : '');
  for (const listener of parallelTreeListeners) {
    listener();
  }
}

export function subscribeParallelTreeEnabled(listener: () => void): () => void {
  parallelTreeListeners.add(listener);
  if (typeof window === 'undefined') {
    return () => {
      parallelTreeListeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PARALLEL_TREE_STORAGE_KEY) {
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    parallelTreeListeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function readStorageMap(key: string): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, boolean>)
      : {};
  } catch {
    return {};
  }
}

export function writeStorageMap(key: string, value: Record<string, boolean>) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function readStorageStringList(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function subscribeStorageKey(key: string, listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key) {
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('storage', onStorage);
  };
}

export function writeStorageStringList(key: string, value: readonly string[]) {
  try {
    if (value.length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function readStorageStringMap(key: string): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeStorageStringMap(key: string, value: Record<string, string>) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}
