import {
  findReplyModel,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import { sanitizeModelSettingsForCatalog } from './execution-labels.ts';

/**
 * Tracks which Create model parameters were explicitly chosen by the user
 * versus inherited from remembered defaults or catalog defaults.
 */
export interface ExplicitModelSelection {
  model: boolean;
  effort: boolean;
  serviceTier: boolean;
}

export const EMPTY_EXPLICIT_MODEL_SELECTION: ExplicitModelSelection = {
  model: false,
  effort: false,
  serviceTier: false,
};

export function parseExplicitModelSelection(value: unknown): ExplicitModelSelection | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.model !== 'boolean' ||
    typeof raw.effort !== 'boolean' ||
    typeof raw.serviceTier !== 'boolean'
  ) {
    return undefined;
  }
  return {
    model: raw.model,
    effort: raw.effort,
    serviceTier: raw.serviceTier,
  };
}

export function explicitSelectionFromSettings(
  settings?: Pick<ReplySettings, 'model' | 'effort' | 'serviceTier'>,
  proxyModel?: string,
): ExplicitModelSelection {
  return {
    model: Boolean(settings?.model?.trim() || proxyModel?.trim()),
    effort: Boolean(settings?.effort?.trim()),
    serviceTier: Boolean(settings?.serviceTier?.trim()),
  };
}

export function buildCreateModelValue(input: {
  usingProxy: boolean;
  explicitOrRememberedProxyModel: string;
  modelSettings?: ReplySettings;
}): ReplySettings | undefined {
  const { usingProxy, explicitOrRememberedProxyModel, modelSettings } = input;
  if (!usingProxy) return modelSettings;
  if (!explicitOrRememberedProxyModel && !modelSettings?.effort && !modelSettings?.serviceTier) {
    return undefined;
  }
  return {
    model: explicitOrRememberedProxyModel || undefined,
    effort: modelSettings?.effort,
    serviceTier: modelSettings?.serviceTier,
  };
}

export function splitCreateModelSettings(
  usingProxy: boolean,
  settings?: ReplySettings,
): { nextProxyModel: string; nextModelSettings: ReplySettings | undefined } {
  if (!usingProxy) {
    return { nextProxyModel: '', nextModelSettings: settings };
  }
  const nextProxySettings: ReplySettings = {
    ...(settings?.effort && { effort: settings.effort }),
    ...(settings?.serviceTier && { serviceTier: settings.serviceTier }),
  };
  return {
    nextProxyModel: settings?.model ?? '',
    nextModelSettings: Object.keys(nextProxySettings).length > 0 ? nextProxySettings : undefined,
  };
}

/**
 * Compute whether a live catalog update should sanitize inherited (non-explicit)
 * model settings inside ExecutionPanel. User-explicit selections in Create or
 * Armed Fork are NEVER silently erased or downgraded on catalog refresh.
 */
export function resolveLiveCatalogSanitizedModel(input: {
  mode: 'session' | 'create';
  forkArmed: boolean;
  isProxyMode: boolean;
  catalogData: Pick<ReplyModels, 'controls' | 'models' | 'current'>;
  selectedModel?: ReplyModel;
  modelValue?: ReplySettings;
  explicitModelSelection?: Partial<ExplicitModelSelection>;
}): { shouldUpdate: boolean; next?: ReplySettings } {
  const {
    mode,
    forkArmed,
    isProxyMode,
    catalogData,
    selectedModel,
    modelValue,
    explicitModelSelection,
  } = input;
  if (!modelValue || forkArmed) return { shouldUpdate: false };
  const preserveModel = mode === 'create' ? explicitModelSelection?.model !== false : true;
  const preserveEffort = mode === 'create' && explicitModelSelection?.effort !== false;
  const preserveServiceTier = mode === 'create' && explicitModelSelection?.serviceTier !== false;

  if (
    mode === 'create' &&
    !isProxyMode &&
    !preserveModel &&
    catalogData.models.length > 0 &&
    modelValue.model &&
    !selectedModel
  ) {
    const fallbackModel = findReplyModel(
      catalogData.models,
      catalogData.current?.model ?? catalogData.models.find((m) => m.isDefault)?.id,
    );
    const next = sanitizeModelSettingsForCatalog({
      catalog: catalogData,
      isProxy: false,
      selectedModel: fallbackModel,
      preserveEffort,
      preserveServiceTier,
      value:
        modelValue.effort || modelValue.serviceTier
          ? {
              ...(modelValue.effort && { effort: modelValue.effort }),
              ...(modelValue.serviceTier && { serviceTier: modelValue.serviceTier }),
            }
          : undefined,
    });
    return { shouldUpdate: true, next };
  }

  if (preserveEffort && preserveServiceTier) return { shouldUpdate: false };
  if (!modelValue.effort && !modelValue.serviceTier) return { shouldUpdate: false };
  const sanitized = sanitizeModelSettingsForCatalog({
    catalog: catalogData,
    isProxy: isProxyMode,
    selectedModel,
    value: modelValue,
    preserveEffort,
    preserveServiceTier,
  });
  if (
    sanitized?.effort !== modelValue.effort ||
    sanitized?.serviceTier !== modelValue.serviceTier
  ) {
    return { shouldUpdate: true, next: sanitized };
  }
  return { shouldUpdate: false };
}
