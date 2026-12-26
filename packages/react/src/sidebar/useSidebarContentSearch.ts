import { useEffect, useRef, useState } from 'react';
import type { Agent, SessionContentIndexStatus, SessionContentMatch } from '@ai-pier/core';
import { isAbortError } from '../primitives/shared.ts';
import {
  CONTENT_SEARCH_DEBOUNCE_MS,
  createContentSearchLruCache,
  meetsContentSearchThreshold,
} from './content-search-cache.ts';
import type { PierSessionSidebarClient } from './types.ts';

const CONTENT_SEARCH_LIMIT = 20;

export interface SidebarContentSearchState {
  matches: readonly SessionContentMatch[];
  loading: boolean;
  indexStatus?: SessionContentIndexStatus;
}

interface CachedSidebarSearchResult {
  matches: readonly SessionContentMatch[];
  indexStatus?: SessionContentIndexStatus;
}

const EMPTY_MATCHES: readonly SessionContentMatch[] = [];

export function useSidebarContentSearch(options: {
  client: PierSessionSidebarClient;
  query: string;
  agent: Agent;
  device: string;
}): SidebarContentSearchState {
  const { client, query, agent, device } = options;
  const trimmed = query.trim();
  const eligible = meetsContentSearchThreshold(trimmed);
  const findFn = client.find;
  const [state, setState] = useState<SidebarContentSearchState>({
    matches: EMPTY_MATCHES,
    loading: false,
  });
  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | undefined>(undefined);
  const cacheRef = useRef(createContentSearchLruCache<CachedSidebarSearchResult>());
  const cacheClientRef = useRef(client);
  if (cacheClientRef.current !== client) {
    cacheClientRef.current = client;
    cacheRef.current.clear();
  }

  useEffect(() => {
    controllerRef.current?.abort();
    controllerRef.current = undefined;
    const seq = ++seqRef.current;

    if (!findFn || !eligible) {
      setState((prev) =>
        prev.matches.length === 0 && !prev.loading && prev.indexStatus === undefined
          ? prev
          : { matches: EMPTY_MATCHES, loading: false },
      );
      return;
    }

    const cacheKey = `${agent}\0${device}\0${trimmed.toLowerCase()}`;
    const cached = cacheRef.current.get(cacheKey);
    if (cached) {
      setState({
        matches: cached.matches,
        loading: false,
        indexStatus: cached.indexStatus,
      });
      return;
    }

    setState((prev) => (prev.loading ? prev : { ...prev, loading: true }));

    const timer = setTimeout(() => {
      const controller = new AbortController();
      controllerRef.current = controller;
      const remoteDeviceId = device !== 'all' && device !== 'center' ? device : undefined;
      void findFn
        .call(client, trimmed, {
          scope: 'content',
          ...(agent && { agent }),
          ...(remoteDeviceId && { deviceId: remoteDeviceId }),
          limit: CONTENT_SEARCH_LIMIT,
          signal: controller.signal,
        })
        .then(
          (result) => {
            if (seq !== seqRef.current || controller.signal.aborted) return;
            const rawMatches = result.contentMatches ?? EMPTY_MATCHES;
            const filteredMatches =
              device === 'center' ? rawMatches.filter((m) => !m.device) : rawMatches;
            cacheRef.current.set(cacheKey, {
              matches: filteredMatches,
              indexStatus: result.contentIndex,
            });
            setState({
              matches: filteredMatches,
              loading: false,
              indexStatus: result.contentIndex,
            });
          },
          (error: unknown) => {
            if (seq !== seqRef.current || controller.signal.aborted || isAbortError(error)) {
              return;
            }
            setState({
              matches: EMPTY_MATCHES,
              loading: false,
            });
          },
        );
    }, CONTENT_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controllerRef.current?.abort();
      controllerRef.current = undefined;
    };
  }, [client, findFn, trimmed, eligible, agent, device]);

  return state;
}

const STANDALONE_COLLAPSED_KEY = 'ai-pier.sidebar.standalone-collapsed.v1';

export function readStandaloneCollapsed(): boolean {
  try {
    return window.localStorage.getItem(STANDALONE_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeStandaloneCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) window.localStorage.setItem(STANDALONE_COLLAPSED_KEY, '1');
    else window.localStorage.removeItem(STANDALONE_COLLAPSED_KEY);
  } catch {
    /* Ignore restricted storage environments. */
  }
}
