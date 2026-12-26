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
  /** Normalized scope+query key that produced `matches`. */
  resultsQuery: string;
  /** True while the active eligible query differs from `resultsQuery`. */
  isStale: boolean;
  indexStatus?: SessionContentIndexStatus;
}

interface InternalSidebarSearchState {
  matches: readonly SessionContentMatch[];
  loading: boolean;
  resultsQuery: string;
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
  const cacheKey = `${agent}\0${device}\0${trimmed.toLowerCase()}`;
  const [state, setState] = useState<InternalSidebarSearchState>({
    matches: EMPTY_MATCHES,
    loading: false,
    resultsQuery: '',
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
        prev.matches.length === 0 &&
        !prev.loading &&
        prev.resultsQuery === '' &&
        prev.indexStatus === undefined
          ? prev
          : { matches: EMPTY_MATCHES, loading: false, resultsQuery: '' },
      );
      return;
    }

    const cached = cacheRef.current.get(cacheKey);
    if (cached) {
      setState({
        matches: cached.matches,
        loading: false,
        resultsQuery: cacheKey,
        indexStatus: cached.indexStatus,
      });
      return;
    }

    // Clear stale matches immediately during debounce so old-query rows cannot be clicked.
    setState((prev) =>
      prev.loading && prev.matches.length === 0 && prev.resultsQuery === ''
        ? prev
        : {
            matches: EMPTY_MATCHES,
            loading: true,
            resultsQuery: '',
            indexStatus: prev.indexStatus,
          },
    );

    const timer = setTimeout(() => {
      const controller = new AbortController();
      controllerRef.current = controller;
      const targetDeviceId = device !== 'all' ? device : undefined;
      void findFn
        .call(client, trimmed, {
          scope: 'content',
          ...(agent && { agent }),
          ...(targetDeviceId && { deviceId: targetDeviceId }),
          limit: CONTENT_SEARCH_LIMIT,
          signal: controller.signal,
        })
        .then(
          (result) => {
            if (seq !== seqRef.current || controller.signal.aborted) return;
            const matches = result.contentMatches ?? EMPTY_MATCHES;
            if (!result.contentIndex?.indexing) {
              cacheRef.current.set(cacheKey, {
                matches,
                indexStatus: result.contentIndex,
              });
            }
            setState({
              matches,
              loading: false,
              resultsQuery: cacheKey,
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
              resultsQuery: cacheKey,
            });
          },
        );
    }, CONTENT_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controllerRef.current?.abort();
      controllerRef.current = undefined;
    };
  }, [client, findFn, trimmed, eligible, agent, device, cacheKey]);

  const shouldShowResults = Boolean(findFn) && eligible;
  const isStale = shouldShowResults && state.resultsQuery !== cacheKey;
  return {
    matches: !shouldShowResults || isStale ? EMPTY_MATCHES : state.matches,
    loading: !shouldShowResults ? false : isStale ? true : state.loading,
    resultsQuery: shouldShowResults ? state.resultsQuery : '',
    isStale,
    indexStatus: shouldShowResults ? state.indexStatus : undefined,
  };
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
