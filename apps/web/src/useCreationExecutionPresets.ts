import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  executionPresetKey,
  nativeProviderId,
  type ExecutionPreset,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import type { PresetControls } from './ExecutionPresetsBar.tsx';
import {
  confirmPresetPermission,
  presetSelection,
  supportsPresetProvider,
} from './execution-preset-selection.ts';
import { useConfirm } from './ConfirmDialog.tsx';
import { useWarmModelCatalog } from './model-catalog-cache.ts';
import { useExecutionPresets } from './useExecutionPresets.ts';
import type { useNewSessionRuntime } from './useNewSessionRuntime.ts';

export function useCreationExecutionPresets({
  client,
  runtime,
  deviceId,
  cwd,
  busy,
  demo,
  isEn,
  settings,
  apply,
}: {
  client: PierClient;
  runtime: ReturnType<typeof useNewSessionRuntime>;
  deviceId?: string;
  cwd: string;
  busy: boolean;
  demo: boolean;
  isEn: boolean;
  settings?: ReplySettings;
  apply(preset: ExecutionPreset): void;
}): PresetControls & { applying: boolean } {
  const cache = useQueryClient();
  const confirm = useConfirm();
  const state = useExecutionPresets(client, !demo);
  const current = presetSelection(
    client,
    deviceId,
    { agent: runtime.agent, agentLabel: runtime.selectedRuntime?.label },
    runtime.activeProvider ?? { id: runtime.activeProviderId },
    settings,
    { cwd },
  );
  const match = state.presets.find(
    (preset) => executionPresetKey(preset) === executionPresetKey(current),
  );
  if (!current.modelLabel) current.modelLabel = match?.modelLabel;
  const [applying, setApplying] = useState(false);
  const onDevice = (preset: ExecutionPreset) =>
    runtime.runtimeOptions.find(
      ({ id }) => id === preset.agent && (!deviceId || runtime.remoteAgents?.includes(id)),
    );
  const unavailable = (preset: ExecutionPreset) => {
    if (busy) return isEn ? 'Creation in progress' : '正在创建会话';
    const target = onDevice(preset);
    if (!target) return isEn ? 'Runtime unavailable on this device' : '此设备不支持该运行时';
    if (!supportsPresetProvider(preset, target, runtime.deviceProviders))
      return isEn ? 'Provider unavailable on this device' : '此设备或运行时不支持该模型通道';
  };
  const context = useRef({ deviceId, unavailable });
  context.current = { deviceId, unavailable };
  useWarmModelCatalog(
    {
      client,
      deviceId,
      agent: runtime.agent,
      providerId: runtime.activeProviderId,
      cwd: cwd.trim(),
      proxy: runtime.usingProxy,
    },
    !demo &&
      runtime.canCreate &&
      !!(runtime.usingProxy || (cwd.trim() && runtime.selectedRuntime?.canListModels)),
  );
  const filter = (preset: ExecutionPreset) =>
    preset.pinned ||
    !preset.providerId ||
    preset.providerId === nativeProviderId ||
    runtime.deviceProviders.some(({ id }) => id === preset.providerId);
  return {
    state,
    current,
    filter,
    unavailable,
    applying,
    async apply(preset) {
      if (applying || unavailable(preset)) return false;
      setApplying(true);
      try {
        if (preset.permissionMode) {
          const modes = await cache.fetchQuery({
            queryKey: ['permission-modes', deviceId ?? '', preset.agent, undefined],
            queryFn: ({ signal }) => client.permissionModes(preset.agent, { deviceId, signal }),
            staleTime: 60_000,
            retry: false,
          });
          const mode = modes.find(({ id }) => id === preset.permissionMode);
          if (!mode)
            throw new Error(
              isEn
                ? 'Permission mode unavailable on this device'
                : '此设备的运行时不支持该权限模式',
            );
          if (
            !(await confirmPresetPermission(
              confirm,
              mode,
              preset.agent === current.agent ? current.permissionMode : undefined,
              isEn,
            ))
          )
            return false;
        }
        if (context.current.deviceId !== deviceId || context.current.unavailable(preset))
          return false;
        apply({ ...preset, providerId: preset.providerId || nativeProviderId });
        return true;
      } finally {
        setApplying(false);
      }
    },
  };
}
