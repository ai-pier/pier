import {
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  resolvePermissionModeForCeiling,
  type Detail,
  type PermissionMode,
  type SessionVisibility,
} from '@ai-pier/core';
import type { ForkSessionOptions } from '@ai-pier/sdk';
import { compactReplySettings } from '../composer/headless.ts';

export type PierForkMode = 'normal' | 'read-only';

export interface ResolvedForkState {
  sourceMaxPermissionMode?: string;
  sourceLockedReadOnly: boolean;
  isReadOnlyLocked: boolean;
  effectiveForkMode: PierForkMode;
  resolvedReadOnlyMode: string;
  resolvedReadOnlyOption?: PermissionMode;
  selectablePermissionModes: PermissionMode[];
  effectiveMaxPermissionMode?: string;
}

export function resolveForkState(input: {
  detail: Detail | null;
  permissionModes: readonly PermissionMode[];
  selectedForkMode: PierForkMode;
  readOnlyOnly: boolean;
}): ResolvedForkState {
  const sourceMaxPermissionMode = input.detail?.session.maxPermissionMode?.trim() || undefined;
  const sourceLockedReadOnly = Boolean(
    sourceMaxPermissionMode && isReadOnlyPermissionMode(sourceMaxPermissionMode),
  );
  const isReadOnlyLocked = input.readOnlyOnly || sourceLockedReadOnly;
  const effectiveForkMode: PierForkMode = isReadOnlyLocked ? 'read-only' : input.selectedForkMode;

  const readOnlyCeiling =
    sourceLockedReadOnly && sourceMaxPermissionMode ? sourceMaxPermissionMode : 'read-only';
  const resolvedReadOnlyMode =
    resolvePermissionModeForCeiling(readOnlyCeiling, input.permissionModes) ?? readOnlyCeiling;
  const resolvedReadOnlyOption = input.permissionModes.find(
    (mode) => mode.id === resolvedReadOnlyMode,
  );

  let selectablePermissionModes: PermissionMode[];
  if (effectiveForkMode === 'read-only') {
    selectablePermissionModes = resolvedReadOnlyOption
      ? [resolvedReadOnlyOption]
      : [
          {
            id: resolvedReadOnlyMode,
            label: resolvedReadOnlyMode === 'plan' ? '规划只读' : '只读',
            description: '仅允许读取与分析，禁止文件写入或命令修改',
          },
        ];
  } else if (sourceMaxPermissionMode) {
    selectablePermissionModes = input.permissionModes.filter((mode) =>
      isPermissionModeWithinCeiling(mode.id, sourceMaxPermissionMode),
    );
  } else {
    selectablePermissionModes = [...input.permissionModes];
  }

  const effectiveMaxPermissionMode =
    effectiveForkMode === 'read-only' ? resolvedReadOnlyMode : sourceMaxPermissionMode;

  return {
    sourceMaxPermissionMode,
    sourceLockedReadOnly,
    isReadOnlyLocked,
    effectiveForkMode,
    resolvedReadOnlyMode,
    resolvedReadOnlyOption,
    selectablePermissionModes,
    effectiveMaxPermissionMode,
  };
}

export function buildForkRequestOptions(input: {
  targetProviderId: string;
  isTargetProxy: boolean;
  model: string;
  effort: string;
  permissionMode?: string;
  text: string;
  forkState: ResolvedForkState;
  visibility?: SessionVisibility;
  ephemeral?: boolean;
  delegatedOwnerId?: string;
}): ForkSessionOptions {
  const isReadOnly = input.forkState.effectiveForkMode === 'read-only';
  const effectivePermission = isReadOnly
    ? input.forkState.resolvedReadOnlyMode
    : input.permissionMode &&
        (!input.forkState.sourceMaxPermissionMode ||
          isPermissionModeWithinCeiling(
            input.permissionMode,
            input.forkState.sourceMaxPermissionMode,
          ))
      ? input.permissionMode
      : undefined;

  const settings = compactReplySettings({
    provider: input.targetProviderId,
    ...(input.model.trim() && { model: input.model.trim() }),
    ...(!input.isTargetProxy && input.effort && { effort: input.effort }),
    ...(effectivePermission && { permissionMode: effectivePermission }),
  });

  const trimmedText = input.text.trim();
  const trimmedDelegated = input.delegatedOwnerId?.trim() || undefined;
  return {
    ...(trimmedText && { text: trimmedText }),
    ...(settings && { settings }),
    ...(isReadOnly && { maxPermissionMode: input.forkState.resolvedReadOnlyMode }),
    ...(input.visibility !== undefined && { visibility: input.visibility }),
    ...(input.ephemeral !== undefined && { ephemeral: input.ephemeral }),
    ...(trimmedDelegated && { delegatedOwnerId: trimmedDelegated }),
  };
}
