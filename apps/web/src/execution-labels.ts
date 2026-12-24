import {
  findReplyModel,
  nativeProviderId,
  type ProviderProfile,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';

export const effortNamesEn: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
  auto: 'Auto',
};

export const effortNames: Record<string, string> = {
  none: '无',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
  ultra: '超高',
  persistent: '持续',
  auto: '自动',
};

export function formatEffortName(effortId: string, isEn = false): string {
  const map = isEn ? effortNamesEn : effortNames;
  return map[effortId] ?? effortId;
}

/**
 * When switching models, keep the previous effort if supported by the new model,
 * otherwise fall back to the new model's default effort, or clear it when unsupported.
 */
export function resolveEffortForModelChange(
  previousEffort: string | undefined,
  nextModel: ReplyModel | undefined,
): string | undefined {
  if (!nextModel || nextModel.efforts.length === 0) return undefined;
  if (!previousEffort) return undefined;
  if (nextModel.efforts.some((entry) => entry.id === previousEffort)) return previousEffort;
  return nextModel.defaultEffort;
}

export function resolveCatalogEffortState(input: {
  configurable: boolean;
  disabled?: boolean;
  isProxy: boolean;
  catalog?: Pick<ReplyModels, 'controls'>;
  selectedModel?: ReplyModel;
  explicitModel?: string;
  explicitEffort?: string;
  nativeEffort?: string;
  showLastUsed?: boolean;
}) {
  const {
    configurable,
    disabled = false,
    isProxy,
    catalog,
    selectedModel,
    explicitModel,
    explicitEffort,
    nativeEffort,
    showLastUsed = false,
  } = input;
  const catalogAllowsEffort =
    catalog?.controls?.effort !== false && (!isProxy || catalog?.controls?.effort === true);
  const selectedHasEfforts = Boolean(selectedModel && selectedModel.efforts.length > 0);
  const canSelectEffort =
    configurable && !disabled && catalogAllowsEffort && (!isProxy || selectedHasEfforts);
  const inheritedEffort =
    catalog?.controls?.effort === false || (selectedModel && !selectedHasEfforts)
      ? undefined
      : explicitModel
        ? selectedModel?.defaultEffort
        : (nativeEffort ?? (selectedHasEfforts ? selectedModel?.defaultEffort : undefined));
  const rawEffort = showLastUsed ? undefined : (explicitEffort ?? inheritedEffort);
  const effortValidForModel =
    !rawEffort ||
    !catalog ||
    (catalogAllowsEffort &&
      (!selectedModel ? !isProxy : selectedModel.efforts.some((entry) => entry.id === rawEffort)));
  const effort = rawEffort && effortValidForModel ? rawEffort : undefined;
  return { canSelectEffort, inheritedEffort, effort };
}

/**
 * Strip a stale/unsupported `effort` from staged settings once a fresh model catalog is known
 * (e.g. after catalog refresh, restored draft, or applied preset).
 */
export function sanitizeModelSettingsForCatalog(input: {
  catalog?: Pick<ReplyModels, 'controls' | 'models'>;
  isProxy: boolean;
  selectedModel?: ReplyModel;
  value?: ReplySettings;
}): ReplySettings | undefined {
  const { catalog, isProxy, selectedModel, value } = input;
  if (!catalog || !value?.effort) return value;
  const catalogAllowsEffort =
    catalog.controls?.effort !== false && (!isProxy || catalog.controls?.effort === true);
  const valid =
    catalogAllowsEffort &&
    (selectedModel ? selectedModel.efforts.some((entry) => entry.id === value.effort) : !isProxy);
  if (valid) return value;
  const { effort: _dropped, ...rest } = value;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/**
 * Validate a preset or staged Fork model & effort against the target provider's catalog,
 * loading it on demand when cold so stale models/efforts cannot slip through into 400/409.
 *
 * When `allowModelFallback` is true (switching channel/runtime or applying a preset) and
 * the target catalog is non-empty, an unrecognized model falls back to the target default
 * (`provider.defaultModel` for proxy, or undefined for native) instead of being sent raw.
 */
export async function resolveValidatedForkSettings(input: {
  model: string | undefined;
  effort: string | undefined;
  provider: Pick<ProviderProfile, 'id' | 'defaultModel'>;
  allowModelFallback?: boolean;
  canListModels?: boolean;
  loadCatalog: () => Promise<Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined>;
}): Promise<{ model?: string; effort?: string }> {
  const { effort, provider, allowModelFallback = false, canListModels, loadCatalog } = input;
  const trimmedModel = input.model?.trim() || undefined;
  const isProxy = provider.id !== nativeProviderId;
  if (!isProxy && canListModels === false) {
    return {};
  }
  if (!trimmedModel && !effort) return {};

  let catalog: Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined;
  try {
    catalog = await loadCatalog();
  } catch {
    return {
      ...(trimmedModel && { model: trimmedModel }),
      ...(!isProxy && effort && { effort }),
    };
  }
  if (!catalog) {
    return {
      ...(trimmedModel && { model: trimmedModel }),
      ...(!isProxy && effort && { effort }),
    };
  }

  let effectiveModel = trimmedModel;
  if (
    allowModelFallback &&
    effectiveModel &&
    catalog.models.length > 0 &&
    !findReplyModel(catalog.models, effectiveModel)
  ) {
    effectiveModel = isProxy ? provider.defaultModel?.trim() || undefined : undefined;
  }

  const lookupModelId =
    effectiveModel ||
    (isProxy ? provider.defaultModel : undefined) ||
    catalog.current?.model ||
    catalog.models.find((m) => m.isDefault)?.id;
  const selectedModel = findReplyModel(catalog.models, lookupModelId);
  let effectiveEffort: string | undefined;
  if (effort) {
    const sanitized = sanitizeModelSettingsForCatalog({
      catalog,
      isProxy,
      selectedModel,
      value: { ...(effectiveModel && { model: effectiveModel }), effort },
    });
    if (sanitized?.effort) {
      effectiveEffort = sanitized.effort;
    } else {
      const catalogAllowsEffort =
        catalog.controls?.effort !== false && (!isProxy || catalog.controls?.effort === true);
      if (catalogAllowsEffort && selectedModel?.defaultEffort) {
        effectiveEffort = selectedModel.defaultEffort;
      }
    }
  }
  return {
    ...(effectiveModel && { model: effectiveModel }),
    ...(effectiveEffort && { effort: effectiveEffort }),
  };
}

/**
 * Validate a preset or staged Fork effort against the target provider's catalog,
 * loading it on demand when cold so stale efforts cannot slip through before the picker opens.
 */
export async function resolveValidatedForkEffort(input: {
  effort: string | undefined;
  model: string | undefined;
  provider: Pick<ProviderProfile, 'id' | 'defaultModel'>;
  loadCatalog: () => Promise<Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined>;
}): Promise<string | undefined> {
  const { effort, model, provider, loadCatalog } = input;
  if (!effort) return undefined;
  const isProxy = provider.id !== nativeProviderId;
  let catalog: Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined;
  try {
    catalog = await loadCatalog();
  } catch {
    return isProxy ? undefined : effort;
  }
  if (!catalog) return isProxy ? undefined : effort;
  const effectiveModelId =
    model?.trim() ||
    provider.defaultModel ||
    catalog.current?.model ||
    catalog.models.find((m) => m.isDefault)?.id;
  const selectedModel = findReplyModel(catalog.models, effectiveModelId);
  return sanitizeModelSettingsForCatalog({
    catalog,
    isProxy,
    selectedModel,
    value: { ...(model?.trim() && { model: model.trim() }), effort },
  })?.effort;
}
