import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  executionPresetKey,
  recordExecutionPresetUse,
  recordExecutionPresetSchema,
  sortExecutionPresets,
  type ExecutionPreset,
  type PatchExecutionPreset,
  type RecordExecutionPreset,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';

type Change =
  | { type: 'record'; input: RecordExecutionPreset; optimisticId: string; at: number }
  | { type: 'patch'; id: string; patch: PatchExecutionPreset }
  | { type: 'delete'; id: string };

export function useExecutionPresets(client: PierClient, enabled = true) {
  const cache = useQueryClient();
  const key = ['execution-presets', client.baseUrl];
  const mutationKey = [...key, 'change'];
  const { data } = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => client.executionPresets({ signal }),
    staleTime: 60_000,
    enabled,
    retry: false,
  });
  const mutation = useMutation({
    mutationKey,
    scope: { id: JSON.stringify(key) },
    mutationFn: async (change: Change) => {
      await cache.cancelQueries({ queryKey: key, exact: true });
      const data = await (change.type === 'record'
        ? client.recordExecutionPreset(change.input)
        : change.type === 'patch'
          ? client.patchExecutionPreset(change.id, change.patch)
          : client.deleteExecutionPreset(change.id));
      cache.setQueryData(key, data);
    },
  });
  const pending = useMutationState({
    filters: { mutationKey, exact: true, status: 'pending' },
    select: (entry) => entry.state.variables as Change,
  });
  const confirmed = data?.presets ?? [];
  let presets = confirmed;
  for (const change of pending) {
    if (change.type === 'record') {
      presets = recordExecutionPresetUse(presets, change.input, change.optimisticId, change.at);
    } else if (change.type === 'patch') {
      presets = presets.map((preset) =>
        preset.id === change.id
          ? {
              ...preset,
              ...change.patch,
              label: change.patch.label === null ? undefined : (change.patch.label ?? preset.label),
            }
          : preset,
      );
    } else {
      presets = presets.filter((preset) => preset.id !== change.id);
    }
  }
  function record(input: RecordExecutionPreset) {
    const parsed = recordExecutionPresetSchema.safeParse(input);
    if (enabled && parsed.success)
      mutation.mutate({
        type: 'record',
        input: parsed.data,
        optimisticId: crypto.randomUUID(),
        at: Date.now(),
      });
  }
  return {
    presets: sortExecutionPresets(presets),
    confirmed: new Set(confirmed.map(({ id }) => id)),
    error: mutation.error,
    record,
    pin: (preset: ExecutionPreset) =>
      mutation.mutate({ type: 'patch', id: preset.id, patch: { pinned: !preset.pinned } }),
    remove: (id: string) => mutation.mutate({ type: 'delete', id }),
    pinCurrent(input: RecordExecutionPreset) {
      const preset = confirmed.find(
        (item) => executionPresetKey(item) === executionPresetKey(input),
      );
      if (preset) mutation.mutate({ type: 'patch', id: preset.id, patch: { pinned: true } });
      else record({ ...input, pin: true });
    },
  };
}
export type ExecutionPresetState = ReturnType<typeof useExecutionPresets>;
