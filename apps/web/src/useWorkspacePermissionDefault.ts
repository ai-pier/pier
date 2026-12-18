import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient, WorkspacePermissionDefault } from '@ai-pier/sdk';

export type WorkspacePermissionChoice = NonNullable<
  WorkspacePermissionDefault['defaultDispatchPermissionMode']
>;

export const workspacePermissionChoices: readonly WorkspacePermissionChoice[] = [
  'full-access',
  'auto',
  'ask',
  'read-only',
];

export function useWorkspacePermissionDefault(api: PierClient) {
  const cache = useQueryClient();
  const query = useQuery({
    queryKey: ['workspace', 'permission-default'],
    queryFn: () => api.getWorkspacePermissionDefault(),
  });
  const mutation = useMutation({
    mutationFn: (mode: WorkspacePermissionChoice | 'unset') =>
      api.setWorkspacePermissionDefault(mode),
    onSuccess: (data) => cache.setQueryData(['workspace', 'permission-default'], data),
  });
  return {
    mode: query.data?.defaultDispatchPermissionMode ?? null,
    saving: mutation.isPending,
    error: mutation.error instanceof Error ? mutation.error.message : undefined,
    select(mode: WorkspacePermissionChoice | '') {
      void mutation.mutateAsync(mode === '' ? 'unset' : mode);
    },
  };
}
