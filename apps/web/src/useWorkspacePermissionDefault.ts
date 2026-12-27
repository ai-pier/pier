import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient, WorkspacePermissionDefault } from '@ai-pier/sdk';

export const WORKSPACE_PERMISSION_CHANGED_EVENT = 'pier:workspace-permission-default-changed';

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

export function broadcastWorkspacePermissionDefault(data: WorkspacePermissionDefault): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<WorkspacePermissionDefault>(WORKSPACE_PERMISSION_CHANGED_EVENT, {
      detail: data,
    }),
  );
}

export function useWorkspacePermissionDefault(api: PierClient, enabled = true) {
  const cache = useQueryClient();
  const query = useQuery({
    queryKey: ['workspace', 'permission-default'],
    queryFn: () => api.getWorkspacePermissionDefault(),
    enabled,
  });

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<Partial<WorkspacePermissionDefault>>).detail;
      if (!detail || !isValidBroadcastMode(detail.defaultDispatchPermissionMode)) return;
      cache.setQueryData<WorkspacePermissionDefault>(['workspace', 'permission-default'], {
        defaultDispatchPermissionMode: detail.defaultDispatchPermissionMode,
      });
    };
    window.addEventListener(WORKSPACE_PERMISSION_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(WORKSPACE_PERMISSION_CHANGED_EVENT, onChanged);
  }, [cache, enabled]);

  const mutation = useMutation({
    mutationFn: (mode: WorkspacePermissionChoice | 'unset') =>
      api.setWorkspacePermissionDefault(mode),
    onSuccess: (data) => {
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
