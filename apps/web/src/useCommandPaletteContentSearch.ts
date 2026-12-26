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
  const eligible = meetsContentSearchThreshold(trimmed);
  const [state, setState] = useState<CommandPaletteContentSearchState>({
    matches: EMPTY_MATCHES,
    loading: false,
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
        prev.matches.length === 0 && !prev.loading && prev.indexStatus === undefined
          ? prev
          : { matches: EMPTY_MATCHES, loading: false },
      );
      return;
    }

    const cacheKey = trimmed.toLowerCase();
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
          });
        },
      );
    }, CONTENT_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controllerRef.current?.abort();
      controllerRef.current = undefined;
    };
  }, [client, isOpen, trimmed, eligible]);

  return state;
}
