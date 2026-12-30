import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient, WorkspacePermissionDefault } from '@ai-pier/sdk';

export const WORKSPACE_PERMISSION_CHANGED_EVENT = 'pier:workspace-permission-default-changed';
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

function isValidBroadcastMode(
  value: unknown,
): value is WorkspacePermissionDefault['defaultDispatchPermissionMode'] {
  return (
    value === null ||
    (typeof value === 'string' &&
      workspacePermissionChoices.includes(value as WorkspacePermissionChoice))
  );
}

function parseSyncedPermissionPayload(raw: string | null): WorkspacePermissionDefault | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkspacePermissionDefault>;
    if (!parsed || !isValidBroadcastMode(parsed.defaultDispatchPermissionMode)) return null;
    return { defaultDispatchPermissionMode: parsed.defaultDispatchPermissionMode };
  } catch {
    return null;
  }
}

export function broadcastWorkspacePermissionDefault(data: WorkspacePermissionDefault): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<WorkspacePermissionDefault>(WORKSPACE_PERMISSION_CHANGED_EVENT, {
      detail: data,
    }),
  );
  try {
    window.localStorage.setItem(
      WORKSPACE_PERMISSION_SYNC_KEY,
      JSON.stringify({
        defaultDispatchPermissionMode: data.defaultDispatchPermissionMode,
        at: Date.now(),
      }),
    );
  } catch {
    /* Storage may be unavailable in private browsing or restricted iframes. */
  }
}

export function useWorkspacePermissionDefault(api: PierClient, enabled = true) {
  const cache = useQueryClient();
  const lastLocalSaveAtRef = useRef(0);
  const query = useQuery({
    queryKey: ['workspace', 'permission-default'],
    queryFn: () => api.getWorkspacePermissionDefault(),
    enabled,
  });

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const apply = (data: WorkspacePermissionDefault) => {
      cache.setQueryData<WorkspacePermissionDefault>(['workspace', 'permission-default'], data);
    };
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<Partial<WorkspacePermissionDefault>>).detail;
      if (!detail || !isValidBroadcastMode(detail.defaultDispatchPermissionMode)) return;
      apply({ defaultDispatchPermissionMode: detail.defaultDispatchPermissionMode });
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== WORKSPACE_PERMISSION_SYNC_KEY) return;
      const parsed = parseSyncedPermissionPayload(event.newValue);
      if (parsed) apply(parsed);
    };
    let refetchTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      // Skip immediate echo right after this window saved a new default.
      if (Date.now() - lastLocalSaveAtRef.current < 400) return;
      if (refetchTimer !== null) return;
      refetchTimer = setTimeout(() => {
        refetchTimer = null;
        void cache.invalidateQueries({ queryKey: ['workspace', 'permission-default'] });
      }, 60);
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        scheduleRefresh();
      }
    };
    const onOnline = () => scheduleRefresh();
    // Cross-device sync: PUT /api/workspace/permission-default triggers a directory
    // SSE notification which refetches/invalidates the shared `catalog` query without
    // opening any extra EventSource connection.
    const unsubscribeQueryCache = cache.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated') return;
      const key = event.query.queryKey;
      const isCatalog =
        (Array.isArray(key) && key.includes('catalog')) ||
        (Array.isArray(key) && key[0] === 'sessions');
      if (isCatalog && (event.action.type === 'invalidate' || event.action.type === 'success')) {
        scheduleRefresh();
      }
    });

    window.addEventListener(WORKSPACE_PERMISSION_CHANGED_EVENT, onChanged);
    window.addEventListener('storage', onStorage);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (refetchTimer !== null) clearTimeout(refetchTimer);
      unsubscribeQueryCache();
      window.removeEventListener(WORKSPACE_PERMISSION_CHANGED_EVENT, onChanged);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [cache, enabled]);

  const mutation = useMutation({
    mutationFn: (mode: WorkspacePermissionChoice | 'unset') =>
      api.setWorkspacePermissionDefault(mode),
    onSuccess: (data) => {
      lastLocalSaveAtRef.current = Date.now();
      cache.setQueryData(['workspace', 'permission-default'], data);
      broadcastWorkspacePermissionDefault(data);
    },
  });
  return {
    mode: query.data?.defaultDispatchPermissionMode ?? null,
    loaded: query.isSuccess,
    saving: mutation.isPending,
    error: mutation.error instanceof Error ? mutation.error.message : undefined,
    select(mode: WorkspacePermissionChoice | '') {
      return mutation.mutateAsync(mode === '' ? 'unset' : mode);
    },
  };
}
