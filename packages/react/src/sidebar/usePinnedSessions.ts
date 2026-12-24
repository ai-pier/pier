import { useCallback, useEffect, useMemo, useState } from 'react';

export const PINNED_SESSIONS_STORAGE_KEY = 'ai-pier.sidebar.pinned-sessions.v1';

const pinnedListeners = new Set<() => void>();

export function normalizePinnedSessionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function readPinnedSessions(): string[] {
  try {
    if (typeof window === 'undefined') return [];
    const raw = window.localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY);
    if (!raw) return [];
    return normalizePinnedSessionIds(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writePinnedSessions(ids: readonly string[]) {
  try {
    if (typeof window === 'undefined') return;
    if (ids.length === 0) window.localStorage.removeItem(PINNED_SESSIONS_STORAGE_KEY);
    else window.localStorage.setItem(PINNED_SESSIONS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    /* Ignore storage quota or restricted storage environments. */
  }
  for (const listener of pinnedListeners) {
    listener();
  }
}

export function togglePinnedSessionId(current: readonly string[], sessionId: string): string[] {
  if (!sessionId) return [...current];
  return current.includes(sessionId)
    ? current.filter((id) => id !== sessionId)
    : [sessionId, ...current];
}

export function usePinnedSessions() {
  const [pinnedIds, setPinnedIds] = useState<string[]>(readPinnedSessions);

  useEffect(() => {
    const sync = () => setPinnedIds(readPinnedSessions());
    pinnedListeners.add(sync);
    if (typeof window === 'undefined') {
      return () => {
        pinnedListeners.delete(sync);
      };
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === PINNED_SESSIONS_STORAGE_KEY) {
        sync();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      pinnedListeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const togglePin = useCallback((sessionId: string) => {
    const latest = readPinnedSessions();
    const next = togglePinnedSessionId(latest, sessionId);
    writePinnedSessions(next);
    setPinnedIds(next);
  }, []);

  const pinnedSet = useMemo<ReadonlySet<string>>(() => new Set(pinnedIds), [pinnedIds]);

  return { pinnedIds, pinnedSet, togglePin };
}
