import type { ReplyModel, ReplyModels } from '@ai-pier/core';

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
