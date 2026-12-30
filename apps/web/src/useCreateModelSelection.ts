import { useCallback, useMemo, useState } from 'react';
import {
  nativeProviderId,
  type Agent,
  type ExecutionPresetSelection,
  type ReplySettings,
} from '@ai-pier/core';
import { presetModelSettings } from './execution-preset-selection.ts';
import { saveLastUsedModel } from './new-session-remembered.ts';
import {
  buildCreateModelValue,
  EMPTY_EXPLICIT_MODEL_SELECTION,
  explicitSelectionFromSettings,
  splitCreateModelSettings,
  type ExplicitModelSelection,
} from './create-model-settings.ts';

export function useCreateModelSelectionState(initial?: {
  modelSettings?: ReplySettings;
  proxyModel?: string;
  explicitModelSelection?: ExplicitModelSelection;
}) {
  const [modelSettings, setModelSettings] = useState<ReplySettings | undefined>(
    initial?.modelSettings,
  );
  const [proxyModel, setProxyModel] = useState(initial?.proxyModel ?? '');
  const [modelTouched, setModelTouched] = useState(
    Boolean(initial?.modelSettings || initial?.proxyModel),
  );
  const [explicitModelSelection, setExplicitModelSelection] = useState<ExplicitModelSelection>(
    () =>
      initial?.explicitModelSelection ??
      explicitSelectionFromSettings(initial?.modelSettings, initial?.proxyModel),
  );
  const setModelTouchedWithExplicit = useCallback((touched: boolean) => {
    setModelTouched(touched);
    if (!touched) setExplicitModelSelection(EMPTY_EXPLICIT_MODEL_SELECTION);
  }, []);
  const resetModelSelection = useCallback(() => {
    setModelSettings(undefined);
    setProxyModel('');
    setModelTouchedWithExplicit(false);
  }, [setModelTouchedWithExplicit]);
  const applyPresetModelSelection = useCallback(
    (nextSettings: ReplySettings | undefined, nextProxy: string) => {
      setModelSettings(nextSettings);
      setProxyModel(nextProxy);
      setModelTouched(true);
      setExplicitModelSelection(explicitSelectionFromSettings(nextSettings, nextProxy));
    },
    [],
  );
  return {
    modelSettings,
    setModelSettings,
    proxyModel,
    setProxyModel,
    modelTouched,
    setModelTouched,
    explicitModelSelection,
    setExplicitModelSelection,
    setModelTouchedWithExplicit,
    resetModelSelection,
    applyPresetModelSelection,
  };
}

export function useCreateModelSelectionActions(input: {
  usingProxy: boolean;
  explicitOrRememberedProxyModel: string;
  effectiveModelSettings?: ReplySettings;
  demo: boolean;
  agent: Agent;
  activeProviderId: string;
  changed: () => void;
  state: ReturnType<typeof useCreateModelSelectionState>;
}) {
  const {
    usingProxy,
    explicitOrRememberedProxyModel,
    effectiveModelSettings,
    demo,
    agent,
    activeProviderId,
    changed,
    state,
  } = input;
  const { setModelTouched, setProxyModel, setModelSettings, setExplicitModelSelection } = state;
  const currentModelValue = useMemo(
    () =>
      buildCreateModelValue({
        usingProxy,
        explicitOrRememberedProxyModel,
        modelSettings: effectiveModelSettings,
      }),
    [usingProxy, explicitOrRememberedProxyModel, effectiveModelSettings],
  );
  const handleChangeModel = useCallback(
    (settings?: ReplySettings) => {
      const { nextProxyModel, nextModelSettings } = splitCreateModelSettings(usingProxy, settings);
      const prevModel = currentModelValue?.model?.trim() || undefined;
      const nextModel = settings?.model?.trim() || undefined;
      setModelTouched(true);
      setProxyModel(nextProxyModel);
      setModelSettings(nextModelSettings);
      setExplicitModelSelection((prev) => ({
        model: !nextModel ? false : nextModel !== prevModel ? true : prev.model,
        effort: Boolean(settings?.effort?.trim()),
        serviceTier: Boolean(settings?.serviceTier?.trim()),
      }));
      if (!demo && agent) saveLastUsedModel(agent, settings, activeProviderId);
      changed();
    },
    [
      usingProxy,
      currentModelValue?.model,
      demo,
      agent,
      activeProviderId,
      changed,
      setModelTouched,
      setProxyModel,
      setModelSettings,
      setExplicitModelSelection,
    ],
  );
  const handleSanitizeInheritedModel = useCallback(
    (settings?: ReplySettings) => {
      const { nextProxyModel, nextModelSettings } = splitCreateModelSettings(usingProxy, settings);
      setModelTouched(true);
      setProxyModel(nextProxyModel);
      setModelSettings(nextModelSettings);
      if (!demo && agent) saveLastUsedModel(agent, settings, activeProviderId);
    },
    [usingProxy, demo, agent, activeProviderId, setModelTouched, setProxyModel, setModelSettings],
  );
  return { currentModelValue, handleChangeModel, handleSanitizeInheritedModel };
}

export function buildCreatePresetSnapshot(input: {
  usingProxy: boolean;
  effectiveProxyModel: string;
  effectiveModelSettings?: ReplySettings;
  effectivePermissionMode?: string;
}): ReplySettings {
  const { usingProxy, effectiveProxyModel, effectiveModelSettings, effectivePermissionMode } =
    input;
  return {
    ...(usingProxy
      ? {
          model: effectiveProxyModel.trim() || undefined,
          effort: effectiveModelSettings?.effort,
          serviceTier: effectiveModelSettings?.serviceTier,
        }
      : effectiveModelSettings),
    permissionMode: effectivePermissionMode,
  };
}

export function resolveCreatePresetModelUpdate(preset: ExecutionPresetSelection): {
  nextSettings: ReplySettings | undefined;
  nextProxy: string;
} {
  const proxy = preset.providerId !== nativeProviderId;
  return {
    nextSettings: proxy
      ? preset.effort
        ? { effort: preset.effort }
        : undefined
      : presetModelSettings(preset),
    nextProxy: proxy ? (preset.model ?? '') : '',
  };
}

export function canExecuteNewSessionSubmit(input: {
  submitting: boolean;
  voiceActive: boolean;
  busy: boolean;
  presetsApplying: boolean;
  canCreate: boolean;
  missingProxyModel: boolean;
  pendingFiles: boolean;
  attachmentsUploading: boolean;
  attachmentsHasError: boolean;
  submitCwd: string;
  text: string;
  photosCount: number;
  readyAttachmentsCount: number;
  deviceId: string;
  agent: Agent;
  remoteAgents?: readonly Agent[];
}): boolean {
  if (
    input.submitting ||
    input.voiceActive ||
    input.busy ||
    input.presetsApplying ||
    !input.canCreate ||
    input.missingProxyModel ||
    input.pendingFiles ||
    input.attachmentsUploading ||
    input.attachmentsHasError ||
    !input.submitCwd ||
    (!input.text.trim() && !input.photosCount && !input.readyAttachmentsCount)
  ) {
    return false;
  }
  return !(
    input.deviceId &&
    ((!input.text.trim() && !input.readyAttachmentsCount) ||
      !input.remoteAgents?.includes(input.agent))
  );
}
