import {
  findReplyModel,
  nativeProviderId,
  type ProviderProfile,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import {
  formatServiceTierName,
  resolveEffortForModelChange,
  resolveServiceTierForModelChange,
  resolveValidatedForkSettings,
} from './execution-labels.ts';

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
  canListModels?: boolean;
  loadCatalog: () => Promise<Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined>;
  isEn: boolean;
}): Promise<{ model?: string; effort?: string; serviceTier?: string }> {
  const normalized = normalizeTargetModelSettings(input.settings);
  const isProxy = input.provider.id !== nativeProviderId;
  const validated = await resolveValidatedForkSettings({
    model: normalized?.model,
    effort: normalized?.effort,
    serviceTier: normalized?.serviceTier,
    provider: input.provider,
    allowModelFallback: input.allowModelFallback,
    canListModels: input.canListModels,
    loadCatalog: input.loadCatalog,
  });
  // Fail closed when the user explicitly requested a service tier that is unsupported
  // or would otherwise be silently substituted by a different default tier.
  if (normalized?.serviceTier && validated.serviceTier !== normalized.serviceTier) {
    let catalog: Pick<ReplyModels, 'controls' | 'models' | 'current'> | undefined;
    try {
      catalog = await input.loadCatalog();
    } catch {
      catalog = undefined;
    }
    const targetModelId =
      validated.model ??
      normalized.model ??
      (isProxy ? input.provider.defaultModel : undefined) ??
      catalog?.current?.model ??
      catalog?.models.find((m) => m.isDefault)?.id;
    const selected = catalog ? findReplyModel(catalog.models, targetModelId) : undefined;
    const catalogAllows = catalog?.controls?.serviceTier !== false;
    const modelSupports = Boolean(
      selected?.serviceTiers?.some((entry) => entry.id === normalized.serviceTier),
    );
    if ((isProxy && !catalog) || (catalog && (!catalogAllows || (selected && !modelSupports)))) {
      throw new Error(
        input.isEn
          ? `Speed tier "${normalized.serviceTier}" is not supported by the selected model.`
          : `所选模型不支持速度档位「${normalized.serviceTier}」。`,
      );
    }
  }
  return validated;
}
