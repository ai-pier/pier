import {
  findReplyModel,
  nativeProviderId,
  resolveCreationProxyModel,
  type ModelServiceTier,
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

export const serviceTierNamesEn: Record<string, string> = {
  default: 'Standard',
  standard: 'Standard',
  fast: 'Fast',
  ultrafast: 'Ultra Fast',
  priority: 'Priority',
  flex: 'Flex',
};

export const serviceTierNames: Record<string, string> = {
  default: '标准',
  standard: '标准',
  fast: '快速',
  ultrafast: '极速',
  priority: '优先',
  flex: '弹性',
};

export const serviceTierShortNamesEn: Record<string, string> = {
  default: 'Std',
  standard: 'Std',
  fast: 'Fast',
  ultrafast: 'Ultra',
  priority: 'Priority',
  flex: 'Flex',
};

export const serviceTierShortNames: Record<string, string> = {
  default: '标准',
  standard: '标准',
  fast: '快速',
  ultrafast: '极速',
  priority: '优先',
  flex: '弹性',
};

function knownServiceTierKey(tierId: string): string {
  const normalized = tierId.trim().toLowerCase();
  if (normalized === 'ultra_fast' || normalized === 'ultra-fast') return 'ultrafast';
  return normalized;
}

export function formatServiceTierName(
  tierId: string,
  tiers?: readonly ModelServiceTier[],
  isEn = false,
): string {
  const map = isEn ? serviceTierNamesEn : serviceTierNames;
  const known = map[knownServiceTierKey(tierId)];
  if (known) return known;
  const matched = tiers?.find((entry) => entry.id === tierId);
  if (matched?.name?.trim()) return matched.name.trim();
  return tierId;
}

export function formatServiceTierShortName(
  tierId: string,
  tiers?: readonly ModelServiceTier[],
  isEn = false,
): string {
  const map = isEn ? serviceTierShortNamesEn : serviceTierShortNames;
  const known = map[knownServiceTierKey(tierId)];
  if (known) return known;
  return formatServiceTierName(tierId, tiers, isEn);
}

/**
 * When switching models, keep the previous service tier if supported by the new model,
 * otherwise fall back to the new model's default tier, or clear it when unsupported.
 */
export function resolveServiceTierForModelChange(
  previousTier: string | undefined,
  nextModel: ReplyModel | undefined,
): string | undefined {
  if (!nextModel || !nextModel.serviceTiers?.length) return undefined;
  if (!previousTier) return undefined;
  if (nextModel.serviceTiers.some((entry) => entry.id === previousTier)) return previousTier;
  return nextModel.defaultServiceTier;
}

export function resolveCatalogServiceTierState(input: {
  configurable: boolean;
  disabled?: boolean;
  isProxy: boolean;
  catalog?: Pick<ReplyModels, 'controls'>;
  selectedModel?: ReplyModel;
  explicitModel?: string;
  explicitServiceTier?: string;
  nativeServiceTier?: string;
  showLastUsed?: boolean;
}) {
  const {
    configurable,
    disabled = false,
    isProxy,
    catalog,
    selectedModel,
    explicitModel,
    explicitServiceTier,
    nativeServiceTier,
    showLastUsed = false,
  } = input;
  const catalogAllowsServiceTier = catalog?.controls?.serviceTier !== false;
  const selectedHasServiceTiers = Boolean(
    selectedModel && (selectedModel.serviceTiers?.length ?? 0) > 0,
  );
  const canSelectServiceTier =
    configurable && !disabled && catalogAllowsServiceTier && selectedHasServiceTiers;
  const inheritedServiceTier =
    !catalogAllowsServiceTier || (selectedModel && !selectedHasServiceTiers)
      ? undefined
      : configurable && !disabled && explicitModel
        ? selectedModel?.defaultServiceTier
        : (nativeServiceTier ??
          (selectedHasServiceTiers ? selectedModel?.defaultServiceTier : undefined));
  const rawServiceTier = showLastUsed
    ? undefined
    : ((configurable && !disabled ? explicitServiceTier : undefined) ?? inheritedServiceTier);
  const tierValidForModel =
    !rawServiceTier ||
    !catalog ||
    (catalogAllowsServiceTier &&
      (!selectedModel
        ? !isProxy
        : Boolean(selectedModel.serviceTiers?.some((entry) => entry.id === rawServiceTier))));
  const serviceTier = rawServiceTier && tierValidForModel ? rawServiceTier : undefined;
  return { canSelectServiceTier, inheritedServiceTier, serviceTier };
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
      : configurable && !disabled && explicitModel
        ? selectedModel?.defaultEffort
        : (nativeEffort ?? (selectedHasEfforts ? selectedModel?.defaultEffort : undefined));
  const rawEffort = showLastUsed
    ? undefined
    : ((configurable && !disabled ? explicitEffort : undefined) ?? inheritedEffort);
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
  preserveEffort?: boolean;
  preserveServiceTier?: boolean;
}): ReplySettings | undefined {
  const {
    catalog,
    isProxy,
    selectedModel,
    value,
    preserveEffort = false,
    preserveServiceTier = false,
  } = input;
  if (!catalog || (!value?.effort && !value?.serviceTier)) return value;
  let next: ReplySettings | undefined = value;
  if (next?.effort && !preserveEffort) {
    const catalogAllowsEffort =
      catalog.controls?.effort !== false && (!isProxy || catalog.controls?.effort === true);
    const validEffort =
      catalogAllowsEffort &&
      (selectedModel
        ? selectedModel.efforts.some((entry) => entry.id === next!.effort)
        : !isProxy && catalog.models.length > 0);
    if (!validEffort) {
      const { effort: _dropped, ...rest } = next;
      next = Object.keys(rest).length > 0 ? rest : undefined;
    }
  }
  if (next?.serviceTier && !preserveServiceTier) {
    const catalogAllowsServiceTier = catalog.controls?.serviceTier !== false;
    const validTier =
      catalogAllowsServiceTier &&
      (selectedModel
        ? Boolean(selectedModel.serviceTiers?.some((entry) => entry.id === next!.serviceTier))
        : !isProxy && catalog.models.length > 0);
    if (!validTier) {
      const { serviceTier: _dropped, ...rest } = next;
      next = Object.keys(rest).length > 0 ? rest : undefined;
    }
  }
  return next;
}

function resolveAuthoritativeProxyImplicitModel(
  providerDefaultModel: string | undefined,
  catalog: Pick<ReplyModels, 'models'> | undefined,
): string | undefined {
  if (!catalog || catalog.models.length === 0) return undefined;
  const configuredDefault = providerDefaultModel?.trim();
  if (configuredDefault && findReplyModel(catalog.models, configuredDefault)) {
    return configuredDefault;
  }
  return resolveCreationProxyModel({ catalog }).model;
}

/**
 * Validate a preset or staged Fork model & effort against the target provider's catalog,
 * loading it on demand when cold so stale models/efforts cannot slip through into 400/409.
 *
 * When `allowModelFallback` is true (switching channel/runtime or applying a preset) and
 * the target catalog is non-empty, an unrecognized model falls back to the target default
 * (validated `provider.defaultModel` / authoritative catalog default for proxy, or undefined
 * for native) instead of being sent raw.
 */
export async function resolveValidatedForkSettings(input: {
  model: string | undefined;
  effort: string | undefined;
  serviceTier?: string;
  provider: Pick<ProviderProfile, 'id' | 'defaultModel'>;
  allowModelFallback?: boolean;
  explicitModel?: boolean;
  canListModels?: boolean;
  loadCatalog: () => Promise<Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined>;
}): Promise<{ model?: string; effort?: string; serviceTier?: string }> {
  const {
    effort,
    serviceTier,
    provider,
    allowModelFallback = false,
    explicitModel,
    canListModels,
    loadCatalog,
  } = input;
  const trimmedModel = input.model?.trim() || undefined;
  const trimmedTier = serviceTier?.trim() || undefined;
  const isProxy = provider.id !== nativeProviderId;
  if (!isProxy && canListModels === false) {
    return {};
  }
  if (!trimmedModel && !effort && !trimmedTier) {
    if (!isProxy) return {};
    try {
      const proxyCatalog = await loadCatalog();
      const resolved = resolveAuthoritativeProxyImplicitModel(provider.defaultModel, proxyCatalog);
      return resolved ? { model: resolved } : {};
    } catch {
      return {};
    }
  }

  let catalog: Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined;
  try {
    catalog = await loadCatalog();
  } catch {
    if (!isProxy) return {};
    return {
      ...(trimmedModel && { model: trimmedModel }),
    };
  }
  if (!catalog) {
    if (!isProxy) return {};
    return {
      ...(trimmedModel && { model: trimmedModel }),
    };
  }

  let effectiveModel =
    trimmedModel ??
    (isProxy ? resolveAuthoritativeProxyImplicitModel(provider.defaultModel, catalog) : undefined);
  if (
    !isProxy &&
    effectiveModel &&
    (catalog.controls?.model === false ||
      catalog.models.length === 0 ||
      !findReplyModel(catalog.models, effectiveModel))
  ) {
    effectiveModel = undefined;
  } else if (
    isProxy &&
    allowModelFallback &&
    effectiveModel &&
    (catalog.models.length > 0 || explicitModel === false) &&
    !findReplyModel(catalog.models, effectiveModel)
  ) {
    effectiveModel = resolveAuthoritativeProxyImplicitModel(provider.defaultModel, catalog);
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
  let effectiveServiceTier: string | undefined;
  if (trimmedTier) {
    const sanitized = sanitizeModelSettingsForCatalog({
      catalog,
      isProxy,
      selectedModel,
      value: { ...(effectiveModel && { model: effectiveModel }), serviceTier: trimmedTier },
    });
    if (sanitized?.serviceTier) {
      effectiveServiceTier = sanitized.serviceTier;
    } else if (catalog.controls?.serviceTier !== false && selectedModel?.defaultServiceTier) {
      effectiveServiceTier = selectedModel.defaultServiceTier;
    }
  }
  return {
    ...(effectiveModel && { model: effectiveModel }),
    ...(effectiveEffort && { effort: effectiveEffort }),
    ...(effectiveServiceTier && { serviceTier: effectiveServiceTier }),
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
    return undefined;
  }
  if (!catalog) return undefined;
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
