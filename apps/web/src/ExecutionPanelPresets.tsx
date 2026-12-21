import {
  nativeProviderId,
  type ExecutionPreset,
  type ExecutionPresetSelection,
  type PermissionMode,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { ExecutionPresetsBar } from './ExecutionPresetsBar.tsx';
import { confirmPresetPermission, presetModelSettings } from './execution-preset-selection.ts';
import { useConfirm } from './ConfirmDialog.tsx';
import { useExecutionPresets } from './useExecutionPresets.ts';
import { useLocale } from './i18n.tsx';

export function ExecutionPanelPresets({
  client,
  current,
  configurable,
  canModel,
  canEffort,
  modes,
  changeModel,
  changePermission,
  close,
}: {
  client: PierClient;
  current: ExecutionPresetSelection;
  configurable: boolean;
  canModel: boolean;
  canEffort: boolean;
  modes?: readonly PermissionMode[];
  changeModel?(settings?: ReplySettings): void;
  changePermission?(mode?: string): void;
  close(): void;
}) {
  const state = useExecutionPresets(client);
  const confirm = useConfirm();
  const { isEn } = useLocale();
  function unavailable(preset: ExecutionPreset) {
    if ((preset.providerId || nativeProviderId) !== current.providerId)
      return isEn ? 'Changing provider requires a fork' : '切换模型通道需要 Fork';
    if (!configurable || (preset.model && !canModel) || (preset.effort && !canEffort))
      return isEn ? 'The runtime manages these settings' : '当前会话无法应用该模型设置';
    if (
      preset.permissionMode &&
      (!changePermission || !modes?.some((mode) => mode.id === preset.permissionMode))
    )
      return isEn ? 'Permission mode unavailable in this session' : '当前会话不支持该权限模式';
  }
  return (
    <ExecutionPresetsBar
      state={state}
      current={current}
      filter={(preset) => preset.agent === current.agent}
      unavailable={unavailable}
      canPin={configurable}
      apply={async (preset) => {
        const mode = modes?.find((item) => item.id === preset.permissionMode);
        if (!(await confirmPresetPermission(confirm, mode, current.permissionMode, isEn)))
          return false;
        changeModel?.(presetModelSettings(preset));
        changePermission?.(preset.permissionMode);
        close();
        return true;
      }}
    />
  );
}
