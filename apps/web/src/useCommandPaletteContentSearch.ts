import { useEffect, useRef, useState } from 'react';
import type { SessionContentIndexStatus, SessionContentMatch } from '@ai-pier/core';
import type { SessionMatches } from '@ai-pier/core/agent-view';
import type { PierClient } from '@ai-pier/sdk';

const PALETTE_SEARCH_DEBOUNCE_MS = 220;
const PALETTE_SEARCH_LIMIT = 15;
const EMPTY_MATCHES: readonly SessionContentMatch[] = [];

export type CommandPaletteSearchClient = Pick<PierClient, 'find'> | Pick<PierClient, 'requestJson'>;

export interface CommandPaletteContentSearchState {
  matches: readonly SessionContentMatch[];
  loading: boolean;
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
      limit: PALETTE_SEARCH_LIMIT,
      signal,
    });
  }
  const params = new URLSearchParams({
    query,
    scope: 'content',
    limit: String(PALETTE_SEARCH_LIMIT),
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
  const [state, setState] = useState<CommandPaletteContentSearchState>({
    matches: EMPTY_MATCHES,
    loading: false,
  });
  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    controllerRef.current?.abort();
    controllerRef.current = undefined;
    const seq = ++seqRef.current;

    if (!isOpen || !client || !trimmed) {
      setState((prev) =>
        prev.matches.length === 0 && !prev.loading && prev.indexStatus === undefined
          ? prev
          : { matches: EMPTY_MATCHES, loading: false },
      );
      return;
    }

    setState((prev) => (prev.loading ? prev : { ...prev, loading: true }));

    const timer = setTimeout(() => {
      const controller = new AbortController();
      controllerRef.current = controller;
      void runContentSearch(client, trimmed, controller.signal).then(
        (result) => {
          if (seq !== seqRef.current || controller.signal.aborted) return;
          setState({
            matches: result.contentMatches ?? EMPTY_MATCHES,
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
    }, PALETTE_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controllerRef.current?.abort();
      controllerRef.current = undefined;
    };
  }, [client, isOpen, trimmed]);

  return state;
}
