import type { ReplyModel, ReplyModels, ReplySettings } from '@ai-pier/core';

export const effortNamesEn: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
  ultra: 'Ultra',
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
};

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
