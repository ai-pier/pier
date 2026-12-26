import { useEffect, useRef, useState } from 'react';
import type { SessionContentIndexStatus, SessionContentMatch } from '@ai-pier/core';
import type { SessionMatches } from '@ai-pier/core/agent-view';
import {
  CONTENT_SEARCH_DEBOUNCE_MS,
  createContentSearchLruCache,
  meetsContentSearchThreshold,
} from '@ai-pier/react/shell';
import type { PierClient } from '@ai-pier/sdk';

export const PALETTE_CONTENT_SEARCH_LIMIT = 20;
const EMPTY_MATCHES: readonly SessionContentMatch[] = [];

export type CommandPaletteSearchClient = Pick<PierClient, 'find'> | Pick<PierClient, 'requestJson'>;

export interface CommandPaletteContentSearchState {
  matches: readonly SessionContentMatch[];
  loading: boolean;
  /** Normalized query string (`trimmed.toLowerCase()`) that produced `matches`. */
  resultsQuery: string;
  /** True while the active query is eligible and differs from `resultsQuery`. */
  isStale: boolean;
  indexStatus?: SessionContentIndexStatus;
}

interface InternalSearchState {
  matches: readonly SessionContentMatch[];
  loading: boolean;
  resultsQuery: string;
  indexStatus?: SessionContentIndexStatus;
}

interface CachedPaletteSearchResult {
  matches: readonly SessionContentMatch[];
  indexStatus?: SessionContentIndexStatus;
}

function runContentSearch(
  client: CommandPaletteSearchClient,
  query: string,
  signal: AbortSignal,
): Promise<SessionMatches> {
  if ('find' in client && typeof client.find === 'function') {
    return client.find(query, {
      scope: 'content',
      limit: PALETTE_CONTENT_SEARCH_LIMIT,
      signal,
    });
  }
  const params = new URLSearchParams({
    query,
    scope: 'content',
    limit: String(PALETTE_CONTENT_SEARCH_LIMIT),
  });
  return (client as Pick<PierClient, 'requestJson'>).requestJson<SessionMatches>(
    '/api/sessions/search?' + params,
    { signal },
  );
}

export function useCommandPaletteContentSearch(options: {
  client?: CommandPaletteSearchClient;
  isOpen: boolean;
  query: string;
}): CommandPaletteContentSearchState {
  const { client, isOpen, query } = options;
  const trimmed = query.trim();
  const normalizedQuery = trimmed.toLowerCase();
  const eligible = meetsContentSearchThreshold(trimmed);
  const [state, setState] = useState<InternalSearchState>({
    matches: EMPTY_MATCHES,
    loading: false,
    resultsQuery: '',
  });
  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | undefined>(undefined);
  const cacheRef = useRef(createContentSearchLruCache<CachedPaletteSearchResult>());
  const cacheClientRef = useRef(client);
  if (cacheClientRef.current !== client) {
    cacheClientRef.current = client;
    cacheRef.current.clear();
  }

  useEffect(() => {
    controllerRef.current?.abort();
    controllerRef.current = undefined;
    const seq = ++seqRef.current;

    if (!isOpen || !client || !eligible) {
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

    const cacheKey = normalizedQuery;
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

    // Immediately drop stale results from an earlier query so debounce never exposes old hits.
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
      void runContentSearch(client, trimmed, controller.signal).then(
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
          if (
            seq !== seqRef.current ||
            controller.signal.aborted ||
            (error instanceof Error && error.name === 'AbortError')
          ) {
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
  }, [client, isOpen, trimmed, normalizedQuery, eligible]);

  const shouldShowResults = isOpen && Boolean(client) && eligible;
  const isStale = shouldShowResults && state.resultsQuery !== normalizedQuery;
  return {
    matches: !shouldShowResults || isStale ? EMPTY_MATCHES : state.matches,
    loading: !shouldShowResults ? false : isStale ? true : state.loading,
    resultsQuery: shouldShowResults ? state.resultsQuery : '',
    isStale,
    indexStatus: shouldShowResults ? state.indexStatus : undefined,
  };
}
