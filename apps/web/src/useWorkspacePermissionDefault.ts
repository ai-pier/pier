import { useEffect, useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  isNonNegativeSafeInt,
  isValidWorkspacePermissionDefaultMode,
  type WorkspacePermissionDefaultChangedEvent,
} from '@ai-pier/core';
import type {
  PierClient,
  SharedEventStream,
  SharedEventStreamState,
  WorkspacePermissionDefault,
  WorkspacePermissionDefaultSnapshot,
} from '@ai-pier/sdk';

export const WORKSPACE_PERMISSION_CHANGED_EVENT = 'pier:workspace-permission-default-changed';
export const WORKSPACE_PERMISSION_SYNC_CHANNEL = 'ai-pier.workspace.permission-default.v1';
export const WORKSPACE_PERMISSION_SYNC_KEY = 'ai-pier.workspace.permission-default.sync.v1';

export type WorkspacePermissionChoice = NonNullable<
  WorkspacePermissionDefault['defaultDispatchPermissionMode']
>;

export const workspacePermissionChoices: readonly WorkspacePermissionChoice[] = [
  'full-access',
  'auto',
  'ask',
  'read-only',
];

export interface UseWorkspacePermissionDefaultOptions {
  eventStream?: Pick<SharedEventStream, 'subscribe'>;
  workspaceKey?: string;
  principalKey?: string;
}

interface ScopedPermissionBroadcastMessage {
  workspaceKey: string;
  principalKey: string;
  defaultDispatchPermissionMode: WorkspacePermissionDefault['defaultDispatchPermissionMode'];
  revision: number;
}

function normalizeScopeKey(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

function parseScopedBroadcastMessage(
  raw: unknown,
  expectedWorkspaceKey: string,
  expectedPrincipalKey: string,
): WorkspacePermissionDefaultSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!isValidWorkspacePermissionDefaultMode(rec.defaultDispatchPermissionMode)) return null;
  if (rec.workspaceKey !== undefined && rec.workspaceKey !== expectedWorkspaceKey) return null;
  if (rec.principalKey !== undefined && rec.principalKey !== expectedPrincipalKey) return null;
  if (!isNonNegativeSafeInt(rec.revision)) return null;
  return {
    defaultDispatchPermissionMode: rec.defaultDispatchPermissionMode,
    revision: rec.revision,
  };
}

export function broadcastWorkspacePermissionDefault(
  data: WorkspacePermissionDefault & { revision?: number },
  scope?: { workspaceKey?: string; principalKey?: string },
): void {
  if (typeof window === 'undefined') return;
  const workspaceKey = normalizeScopeKey(scope?.workspaceKey, 'default');
  const principalKey = normalizeScopeKey(scope?.principalKey, 'admin');
  const revision = isNonNegativeSafeInt(data.revision) ? data.revision : undefined;
  window.dispatchEvent(
    new CustomEvent<WorkspacePermissionDefault & { revision?: number }>(
      WORKSPACE_PERMISSION_CHANGED_EVENT,
      {
        detail: {
          defaultDispatchPermissionMode: data.defaultDispatchPermissionMode,
          ...(revision !== undefined ? { revision } : {}),
        },
      },
    ),
  );
  if (revision === undefined) return;
  const message: ScopedPermissionBroadcastMessage = {
    workspaceKey,
    principalKey,
    defaultDispatchPermissionMode: data.defaultDispatchPermissionMode,
    revision,
  };
  if (typeof BroadcastChannel === 'function') {
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel(WORKSPACE_PERMISSION_SYNC_CHANNEL);
      channel.postMessage(message);
    } catch (error) {
      console.debug('[ai-pier] BroadcastChannel permission broadcast unavailable:', error);
    } finally {
      channel?.close();
    }
    return;
  }
  try {
    window.localStorage.setItem(WORKSPACE_PERMISSION_SYNC_KEY, JSON.stringify(message));
  } catch (error) {
    console.debug('[ai-pier] localStorage permission broadcast unavailable:', error);
  }
}

export function workspacePermissionDefaultQueryKey(workspaceKey: string, principalKey: string) {
  return ['workspace', 'permission-default', workspaceKey, principalKey] as const;
}

export function useWorkspacePermissionDefault(
  api: PierClient,
  enabled = true,
  options?: UseWorkspacePermissionDefaultOptions,
) {
  const cache = useQueryClient();
  const workspaceKey = normalizeScopeKey(
    options?.workspaceKey ?? (api as { baseUrl?: string }).baseUrl,
    'default',
  );
  const principalKey = normalizeScopeKey(options?.principalKey, 'admin');
  const queryKey = useMemo(
    () => workspacePermissionDefaultQueryKey(workspaceKey, principalKey),
    [workspaceKey, principalKey],
  );
  const eventStream = options?.eventStream;

  const query = useQuery<WorkspacePermissionDefaultSnapshot>({
    queryKey,
    queryFn: async ({ signal }) => {
      if (typeof api.getWorkspacePermissionDefaultSnapshot === 'function') {
        return api.getWorkspacePermissionDefaultSnapshot({ signal });
      }
      const legacy = await api.getWorkspacePermissionDefault({ signal });
      return {
        defaultDispatchPermissionMode: legacy.defaultDispatchPermissionMode,
        revision: 0,
      };
    },
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    retry: false,
  });

  useEffect(() => {
    if (!enabled) return;

    const applyMonotonic = (incoming: WorkspacePermissionDefaultSnapshot): boolean => {
      let applied = false;
      cache.setQueryData<WorkspacePermissionDefaultSnapshot>(queryKey, (prev) => {
        if (prev && incoming.revision < prev.revision) {
          return prev;
        }
        if (
          prev &&
          incoming.revision === prev.revision &&
          incoming.defaultDispatchPermissionMode === prev.defaultDispatchPermissionMode
        ) {
          return prev;
        }
        applied = true;
        return incoming;
      });
      return applied;
    };

    // Same-window CustomEvent listener (preserves compatibility with plugin callouts).
    const onChanged = (event: Event) => {
      const detail = (
        event as CustomEvent<Partial<WorkspacePermissionDefault & { revision?: unknown }>>
      ).detail;
      if (!detail || !isValidWorkspacePermissionDefaultMode(detail.defaultDispatchPermissionMode)) {
        return;
      }
      if (isNonNegativeSafeInt(detail.revision)) {
        applyMonotonic({
          defaultDispatchPermissionMode: detail.defaultDispatchPermissionMode,
          revision: detail.revision,
        });
      } else {
        cache.setQueryData<WorkspacePermissionDefaultSnapshot>(queryKey, (prev) => ({
          defaultDispatchPermissionMode: detail.defaultDispatchPermissionMode!,
          revision: prev?.revision ?? 0,
        }));
      }
    };

    // Cross-tab BroadcastChannel sync (higher-revision wins, zero extra HTTP requests).
    let channel: BroadcastChannel | undefined;
    if (typeof BroadcastChannel === 'function') {
      try {
        channel = new BroadcastChannel(WORKSPACE_PERMISSION_SYNC_CHANNEL);
        channel.onmessage = (event: MessageEvent) => {
          const parsed = parseScopedBroadcastMessage(event.data, workspaceKey, principalKey);
          if (parsed) applyMonotonic(parsed);
        };
      } catch (error) {
        console.debug('[ai-pier] BroadcastChannel permission listener unavailable:', error);
        channel = undefined;
      }
    }

    // Fallback storage listener only when BroadcastChannel is unavailable.
    const onStorage = (event: StorageEvent) => {
      if (event.key !== WORKSPACE_PERMISSION_SYNC_KEY || !event.newValue) return;
      try {
        const parsed = parseScopedBroadcastMessage(
          JSON.parse(event.newValue),
          workspaceKey,
          principalKey,
        );
        if (parsed) applyMonotonic(parsed);
      } catch (error) {
        console.debug('[ai-pier] Ignored malformed permission sync payload:', error);
      }
    };

    const hasWindow = typeof window !== 'undefined';
    if (hasWindow) {
      window.addEventListener(WORKSPACE_PERMISSION_CHANGED_EVENT, onChanged);
      if (!channel) {
        window.addEventListener('storage', onStorage);
      }
    }

    // Admin-only real versioned SSE subscription + version-gap recovery on reconnect.
    let sawDisconnect = false;
    const unsubscribeStream = eventStream?.subscribe(() => {}, {
      onPermissionDefaultChanged: (ev: WorkspacePermissionDefaultChangedEvent) => {
        const applied = applyMonotonic({
          defaultDispatchPermissionMode: ev.defaultDispatchPermissionMode,
          revision: ev.revision,
        });
        if (applied) {
          broadcastWorkspacePermissionDefault(ev, { workspaceKey, principalKey });
        }
      },
      onReady: (_cursor, reset, meta) => {
        const readyRev = meta?.permissionDefaultRevision;
        const cached = cache.getQueryData<WorkspacePermissionDefaultSnapshot>(queryKey);
        const needGapRefetch =
          readyRev !== undefined
            ? cached !== undefined && readyRev > cached.revision
            : (reset || sawDisconnect) && cached !== undefined;
        sawDisconnect = false;
        if (needGapRefetch) {
          void cache.invalidateQueries({ queryKey, exact: true });
        }
      },
      onStateChange: (state: SharedEventStreamState) => {
        if (state === 'reconnecting' || state === 'closed') {
          sawDisconnect = true;
        }
      },
    });

    return () => {
      unsubscribeStream?.();
      channel?.close();
      if (hasWindow) {
        window.removeEventListener(WORKSPACE_PERMISSION_CHANGED_EVENT, onChanged);
        if (!channel) {
          window.removeEventListener('storage', onStorage);
        }
      }
    };
  }, [cache, enabled, eventStream, principalKey, queryKey, workspaceKey]);

  const mutation = useMutation<
    WorkspacePermissionDefaultSnapshot,
    Error,
    WorkspacePermissionChoice | 'unset'
  >({
    mutationFn: async (mode) => {
      if (typeof api.setWorkspacePermissionDefaultSnapshot === 'function') {
        return api.setWorkspacePermissionDefaultSnapshot(mode);
      }
      const legacy = await api.setWorkspacePermissionDefault(mode);
      const prev = cache.getQueryData<WorkspacePermissionDefaultSnapshot>(queryKey);
      return {
        defaultDispatchPermissionMode: legacy.defaultDispatchPermissionMode,
        revision: (prev?.revision ?? 0) + 1,
      };
    },
    onSuccess: (data) => {
      cache.setQueryData<WorkspacePermissionDefaultSnapshot>(queryKey, (prev) =>
        prev && data.revision < prev.revision ? prev : data,
      );
      broadcastWorkspacePermissionDefault(data, { workspaceKey, principalKey });
    },
  });
  return {
    mode: query.data?.defaultDispatchPermissionMode ?? null,
    revision: query.data?.revision,
    loaded: query.isSuccess,
    saving: mutation.isPending,
    error: mutation.error instanceof Error ? mutation.error.message : undefined,
    select(mode: WorkspacePermissionChoice | '') {
      return mutation.mutateAsync(mode === '' ? 'unset' : mode);
    },
  };
}
