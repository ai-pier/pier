import {
  findReplyModel,
  nativeProviderId,
  type ProviderProfile,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import { PierClientError } from '@ai-pier/sdk';
import {
  formatServiceTierName,
  resolveEffortForModelChange,
  resolveServiceTierForModelChange,
  resolveValidatedForkSettings,
} from './execution-labels.ts';
import type { ExplicitModelSelection } from './create-model-settings.ts';

function rejectTargetModelSetting(message: string): never {
  throw new PierClientError('reply_settings_invalid', message, 400);
}

export function normalizeTargetModelSettings(settings?: ReplySettings): ReplySettings | undefined {
  if (!settings) return undefined;
  const model = settings.model?.trim() || undefined;
  const effort = settings.effort?.trim() || undefined;
  const serviceTier = settings.serviceTier?.trim() || undefined;
  if (!model && !effort && !serviceTier) return undefined;
  return {
    ...(model && { model }),
    ...(effort && { effort }),
    ...(serviceTier && { serviceTier }),
  };
}

/**
 * Build updated settings when clicking a reasoning effort pill without ever injecting an
 * implicit default model into `model` (only preserving an existing `modelValue.model`).
 */
export function buildEffortSelectionSettings(
  modelValue: ReplySettings | undefined,
  effort?: string,
): ReplySettings | undefined {
  return normalizeTargetModelSettings({
    model: modelValue?.model,
    effort,
    serviceTier: modelValue?.serviceTier,
  });
}

/**
 * Build updated settings when clicking a speed/service-tier pill without ever injecting an
 * implicit default model into `model` (only preserving an existing `modelValue.model`).
 */
export function buildServiceTierSelectionSettings(
  modelValue: ReplySettings | undefined,
  serviceTier?: string,
): ReplySettings | undefined {
  return normalizeTargetModelSettings({
    model: modelValue?.model,
    effort: modelValue?.effort,
    serviceTier,
  });
}

export function resolveModelChangeSettings(
  previous: ReplySettings | undefined,
  nextModel: ReplyModel,
): ReplySettings {
  const nextEffort = resolveEffortForModelChange(previous?.effort, nextModel);
  const nextServiceTier = resolveServiceTierForModelChange(previous?.serviceTier, nextModel);
  return {
    model: nextModel.id,
    ...(nextEffort && { effort: nextEffort }),
    ...(nextServiceTier && { serviceTier: nextServiceTier }),
  };
}

export function describeDroppedServiceTierNotice(input: {
  inheritedServiceTier?: string;
  explicitServiceTier?: string;
  selectedModel?: ReplyModel;
  catalogAllowsServiceTier: boolean;
  isEn: boolean;
}): string | undefined {
  const {
    inheritedServiceTier,
    explicitServiceTier,
    selectedModel,
    catalogAllowsServiceTier,
    isEn,
  } = input;
  const priorTier = explicitServiceTier ?? inheritedServiceTier;
  if (!priorTier || !selectedModel) return undefined;
  const supported =
    catalogAllowsServiceTier &&
    Boolean(selectedModel.serviceTiers?.some((entry) => entry.id === priorTier));
  if (supported) return undefined;
  const tierName = formatServiceTierName(priorTier, undefined, isEn);
  return isEn
    ? `Model "${selectedModel.name}" does not support "${tierName}" speed; inherited speed tier will be cleared.`
    : `模型「${selectedModel.name}」不支持「${tierName}」速度档位，将自动清除继承的速度设置。`;
}

export async function validateTargetModelSubmission(input: {
  settings?: ReplySettings;
  provider: Pick<ProviderProfile, 'id' | 'defaultModel'>;
  allowModelFallback?: boolean;
  explicit?: Partial<ExplicitModelSelection>;
  canListModels?: boolean;
  loadCatalog: () => Promise<Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined>;
  isEn: boolean;
}): Promise<{ model?: string; effort?: string; serviceTier?: string }> {
  const normalized = normalizeTargetModelSettings(input.settings);
  const isProxy = input.provider.id !== nativeProviderId;
  const explicitModel =
    input.explicit?.model ?? (!input.allowModelFallback && Boolean(normalized?.model));
  const explicitEffort = input.explicit?.effort ?? Boolean(normalized?.effort);
  const explicitServiceTier = input.explicit?.serviceTier ?? Boolean(normalized?.serviceTier);

  if (!isProxy && input.canListModels === false) {
    if (normalized?.model && explicitModel) {
      rejectTargetModelSetting(
        input.isEn
          ? `Model "${normalized.model}" is not supported by the selected runtime.`
          : `目标运行时不支持指定模型「${normalized.model}」。`,
      );
    }
    if (normalized?.serviceTier && explicitServiceTier) {
      rejectTargetModelSetting(
        input.isEn
          ? `Speed tier "${normalized.serviceTier}" is not supported by the selected runtime.`
          : `目标运行时不支持速度档位「${normalized.serviceTier}」。`,
      );
    }
    if (normalized?.effort && explicitEffort) {
      rejectTargetModelSetting(
        input.isEn
          ? `Reasoning effort "${normalized.effort}" is not supported by the selected runtime.`
          : `目标运行时不支持思考深度「${normalized.effort}」。`,
      );
    }
    return {};
  }

  let catalogLoaded = false;
  let cachedCatalog: Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined;
  let catalogFailed = false;
  const loadOnce = async () => {
    if (catalogLoaded) {
      if (catalogFailed) throw new Error('Model catalog unavailable');
      return cachedCatalog;
    }
    catalogLoaded = true;
    try {
      cachedCatalog = await input.loadCatalog();
      return cachedCatalog;
    } catch (error) {
      catalogFailed = true;
      throw error;
    }
  };

  const validated = await resolveValidatedForkSettings({
    model: normalized?.model,
    effort: normalized?.effort,
    serviceTier: normalized?.serviceTier,
    provider: input.provider,
    allowModelFallback: input.allowModelFallback,
    explicitModel,
    canListModels: input.canListModels,
    loadCatalog: loadOnce,
  });

  // Fail closed when a proxy uses an implicit model (no explicit user entry, even when
  // provider.defaultModel is configured) and the authoritative catalog failed to load,
  // returned empty, or does not contain the resolved implicit model.
  if (isProxy && !explicitModel) {
    if (catalogFailed || !cachedCatalog) {
      rejectTargetModelSetting(
        input.isEn
          ? 'Unable to verify the target model because the proxy model list failed to load.'
          : '模型列表加载失败，无法验证当前代理通道的目标模型。',
      );
    }
    if (
      cachedCatalog.models.length === 0 ||
      !validated.model ||
      !findReplyModel(cachedCatalog.models, validated.model)
    ) {
      rejectTargetModelSetting(
        input.isEn
          ? 'No models are currently available for this proxy channel. Enter a model ID manually.'
          : '当前代理通道未返回可用模型，请手动输入模型 ID 后重试。',
      );
    }
  }

  // Fail closed when the user explicitly selected a native model that cannot be verified
  // (catalog load failed/unavailable, runtime disables model selection, empty catalog, or unlisted).
  if (!isProxy && explicitModel && normalized?.model) {
    if (catalogFailed || !cachedCatalog) {
      rejectTargetModelSetting(
        input.isEn
          ? `Unable to verify model "${normalized.model}" because the runtime model list failed to load.`
          : `模型列表加载失败，无法验证所选模型「${normalized.model}」。`,
      );
    }
    if (cachedCatalog.controls?.model === false) {
      rejectTargetModelSetting(
        input.isEn
          ? `Model "${normalized.model}" is not supported by the selected runtime.`
          : `目标运行时不支持指定模型「${normalized.model}」。`,
      );
    }
    if (
      cachedCatalog.models.length === 0 ||
      !findReplyModel(cachedCatalog.models, normalized.model)
    ) {
      rejectTargetModelSetting(
        input.isEn
          ? `Model "${normalized.model}" is no longer available in the selected runtime.`
          : `所选模型「${normalized.model}」已不在当前运行时可用列表中。`,
      );
    }
  }

  const targetModelId =
    validated.model ??
    normalized?.model ??
    (isProxy ? input.provider.defaultModel : undefined) ??
    cachedCatalog?.current?.model ??
    cachedCatalog?.models.find((m) => m.isDefault)?.id;
  const selected = cachedCatalog ? findReplyModel(cachedCatalog.models, targetModelId) : undefined;

  // Fail closed when the user explicitly requested a service tier that is unsupported,
  // unverifiable (catalog offline/empty/unlisted), or would be silently substituted by default.
  if (
    explicitServiceTier &&
    normalized?.serviceTier &&
    validated.serviceTier !== normalized.serviceTier
  ) {
    const catalogAllows = cachedCatalog?.controls?.serviceTier !== false;
    const modelSupports = Boolean(
      selected?.serviceTiers?.some((entry) => entry.id === normalized.serviceTier),
    );
    if (catalogFailed || !cachedCatalog) {
      rejectTargetModelSetting(
        input.isEn
          ? `Unable to verify speed tier "${normalized.serviceTier}" because the model list failed to load.`
          : `模型列表加载失败，无法验证速度档位「${normalized.serviceTier}」。`,
      );
    }
    const proxyBlocked = isProxy && (!cachedCatalog || !selected || !modelSupports);
    const nativeBlocked =
      !isProxy && (!cachedCatalog || !catalogAllows || !selected || !modelSupports);
    if (proxyBlocked || nativeBlocked) {
      rejectTargetModelSetting(
        input.isEn
          ? `Speed tier "${normalized.serviceTier}" is not supported by the selected model.`
          : `所选模型不支持速度档位「${normalized.serviceTier}」。`,
      );
    }
  }

  // Fail closed when the user explicitly requested an effort level that is unsupported,
  // unverifiable (catalog offline/empty/unlisted), or would be silently substituted by default.
  if (explicitEffort && normalized?.effort && validated.effort !== normalized.effort) {
    const catalogAllowsEffort =
      cachedCatalog?.controls?.effort !== false &&
      (!isProxy || cachedCatalog?.controls?.effort === true);
    const modelSupportsEffort = Boolean(
      selected?.efforts.some((entry) => entry.id === normalized.effort),
    );
    if (catalogFailed || !cachedCatalog) {
      rejectTargetModelSetting(
        input.isEn
          ? `Unable to verify reasoning effort "${normalized.effort}" because the model list failed to load.`
          : `模型列表加载失败，无法验证思考深度「${normalized.effort}」。`,
      );
    }
    const proxyBlocked = isProxy && (!cachedCatalog || !selected || !modelSupportsEffort);
    const nativeBlocked =
      !isProxy && (!cachedCatalog || !catalogAllowsEffort || !selected || !modelSupportsEffort);
    if (proxyBlocked || nativeBlocked) {
      rejectTargetModelSetting(
        input.isEn
          ? `Reasoning effort "${normalized.effort}" is not supported by the selected model.`
          : `所选模型不支持思考深度「${normalized.effort}」。`,
      );
    }
  }

  return validated;
}
