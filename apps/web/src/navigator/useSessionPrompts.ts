import { useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  extractSessionPrompts,
  type Detail,
  type SessionPromptEntry,
  type SessionPromptsResponse,
} from '@ai-pier/core';
import type { BubblePresentation } from '@ai-pier/core/plugin';
import type { WorkspaceLifecycle } from '../session-thread-pane-types.ts';

export interface SessionPromptsState {
  prompts: SessionPromptEntry[];
  total: number;
  humanCount: number;
  syntheticCount: number;
  loading: boolean;
  truncated: boolean;
  loadedMessageIds: ReadonlySet<string>;
}

function applyPresentationTransform(
  entries: readonly SessionPromptEntry[],
  transform?: (text: string) => BubblePresentation,
): SessionPromptEntry[] {
  if (!transform) return [...entries];
  return entries.map((entry) => {
    const transformed = transform(entry.preview);
    const cleaned = transformed.text.trim() || transformed.pills?.[0]?.label || entry.preview;
    return cleaned === entry.preview ? entry : { ...entry, preview: cleaned.slice(0, 140) };
  });
}

function mergeLocalTailPrompts(
  remote: SessionPromptsResponse,
  local: SessionPromptsResponse,
): SessionPromptsResponse {
  if (!local.prompts.length) return remote;
  const known = new Set(remote.prompts.map((item) => item.id));
  const extra = local.prompts.filter((item) => !known.has(item.id));
  if (!extra.length) return remote;
  const merged: SessionPromptEntry[] = [
    ...remote.prompts,
    ...extra.map((item, index) => ({
      ...item,
      seq: remote.prompts.length + index + 1,
    })),
  ];
  let humanCount = 0;
  let syntheticCount = 0;
  for (const item of merged) {
    if (item.isSynthetic) syntheticCount += 1;
    else humanCount += 1;
  }
  return {
    sessionId: remote.sessionId,
    total: merged.length,
    humanCount,
    syntheticCount,
    prompts: merged,
    ...(remote.truncated && { truncated: true }),
  };
}

export function useSessionPrompts(options: {
  sessionId: string;
  lifecycle: Pick<WorkspaceLifecycle, 'keys' | 'promptsOptions'>;
  messages: Detail['messages'] | undefined;
  hasEarlierHistory: boolean;
  readyForRemote: boolean;
  paneVisible: boolean;
  offline: boolean;
  demo?: boolean;
  transform?: (text: string) => BubblePresentation;
}): SessionPromptsState {
  const {
    sessionId,
    lifecycle,
    messages,
    hasEarlierHistory,
    readyForRemote,
    paneVisible,
    offline,
    demo,
    transform,
  } = options;
  const cache = useQueryClient();

  // Short single-page sessions already have 100% of their prompts in `head.messages` => 0 extra requests.
  const canQueryRemote = Boolean(
    sessionId && paneVisible && !offline && !demo && hasEarlierHistory && readyForRemote,
  );
  const queryConfig = useMemo(() => {
    if (!canQueryRemote) return undefined;
    try {
      return lifecycle.promptsOptions(sessionId);
    } catch {
      return undefined;
    }
  }, [canQueryRemote, lifecycle, sessionId]);

  const query = useQuery({
    queryKey: queryConfig?.queryKey ?? ['pier', 'prompts-disabled', sessionId],
    queryFn: queryConfig?.queryFn ?? (async () => undefined as unknown as SessionPromptsResponse),
    retry: false,
    staleTime: 15_000,
    enabled: Boolean(queryConfig),
  });

  const localFallback = useMemo(
    () => (messages?.length ? extractSessionPrompts(sessionId, messages) : undefined),
    [sessionId, messages],
  );

  const loadedMessageIds = useMemo(() => {
    const set = new Set<string>();
    if (messages) {
      for (const msg of messages) {
        if (msg.role === 'user') set.add(msg.id);
      }
    }
    return set;
  }, [messages]);

  const remoteData = query.data && query.data.sessionId === sessionId ? query.data : undefined;

  // When a newly sent prompt appears in the live tail before the server index cache invalidates,
  // refresh the lightweight prompt index once without polling churn.
  const lastInvalidatedTailIdRef = useRef<string | undefined>(undefined);
  const latestLocalId = localFallback?.prompts.at(-1)?.id;
  useEffect(() => {
    if (!canQueryRemote || !remoteData || !latestLocalId) return;
    if (remoteData.prompts.some((item) => item.id === latestLocalId)) return;
    const key = `${sessionId}:${latestLocalId}`;
    if (lastInvalidatedTailIdRef.current === key) return;
    lastInvalidatedTailIdRef.current = key;
    void cache.invalidateQueries({ queryKey: lifecycle.keys.prompts(sessionId) });
  }, [canQueryRemote, remoteData, latestLocalId, sessionId, cache, lifecycle.keys]);

  return useMemo(() => {
    const base =
      remoteData && localFallback
        ? mergeLocalTailPrompts(remoteData, localFallback)
        : (remoteData ?? localFallback);
    if (!base) {
      return {
        prompts: [],
        total: 0,
        humanCount: 0,
        syntheticCount: 0,
        loading: query.isPending && Boolean(queryConfig),
        truncated: false,
        loadedMessageIds,
      };
    }
    const prompts = applyPresentationTransform(base.prompts, transform);
    return {
      prompts,
      total: base.total,
      humanCount: base.humanCount,
      syntheticCount: base.syntheticCount,
      loading: query.isFetching && !remoteData,
      truncated: Boolean(base.truncated),
      loadedMessageIds,
    };
  }, [
    remoteData,
    localFallback,
    query.isPending,
    query.isFetching,
    queryConfig,
    loadedMessageIds,
    transform,
  ]);
}
