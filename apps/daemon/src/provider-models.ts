import { statSync } from 'node:fs';
import {
  findReplyModel,
  normalizeEffortKinds,
  normalizeReplyEffortId,
  normalizeReplyEfforts,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import type { ProviderCatalogModel } from '@ai-pier/core/runtime';

export function stripEffortSetting(settings: ReplySettings | undefined): ReplySettings | undefined {
  if (!settings?.effort) return settings;
  const { effort: _dropped, ...rest } = settings;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export function resolveValidProviderEffort(
  catalog: ReplyModels,
  modelId: string | undefined,
  effort: string | undefined,
): string | undefined {
  if (catalog.controls?.effort !== true || catalog.models.length === 0) return undefined;
  const normalized = normalizeReplyEffortId(effort);
  if (!normalized) return undefined;
  const active =
    findReplyModel(
      catalog.models,
      modelId ?? catalog.current?.model ?? catalog.models.find((m) => m.isDefault)?.id,
    ) ?? undefined;
  if (!active || !active.efforts.some((entry) => entry.id === normalized)) return undefined;
  return normalized;
}

export function sanitizeProxyReplySettings(
  catalog: ReplyModels,
  settings: ReplySettings | undefined,
  fallbackModel?: string,
): ReplySettings | undefined {
  if (!settings?.effort) return settings;
  const validEffort = resolveValidProviderEffort(
    catalog,
    settings.model ?? fallbackModel,
    settings.effort,
  );
  if (validEffort === settings.effort) return settings;
  const base = stripEffortSetting(settings);
  if (!validEffort) return base;
  return { ...base, effort: validEffort };
}

export function assembleProviderModels(
  provider: { defaultModel?: string; models?: readonly string[] },
  upstream: readonly ProviderCatalogModel[],
  currentModel?: string,
  currentEffort?: string,
): ReplyModels {
  const merged = new Map<string, ReplyModel>();
  const add = (input: ProviderCatalogModel) => {
    const id = input.id.trim();
    if (!id || merged.has(id)) return;
    const name = input.name?.trim() || id;
    const efforts = normalizeReplyEfforts(input.efforts);
    const rawDefault = normalizeReplyEffortId(input.defaultEffort);
    const defaultEffort =
      rawDefault && efforts.some((entry) => entry.id === rawDefault) ? rawDefault : undefined;
    const effortKinds = normalizeEffortKinds(input.effortKinds, efforts);
    merged.set(id, {
      id,
      name,
      efforts,
      ...(defaultEffort && { defaultEffort }),
      ...(effortKinds && { effortKinds }),
      acceptsImages: input.acceptsImages ?? true,
      ...(provider.defaultModel === id && { isDefault: true }),
    });
  };
  for (const model of upstream) add(model);
  if (provider.defaultModel) add({ id: provider.defaultModel });
  for (const model of provider.models ?? []) add({ id: model });
  if (currentModel) add({ id: currentModel });
  const models = [...merged.values()];
  if (models.length && !models.some((model) => model.isDefault)) models[0].isDefault = true;
  const hasEffort = models.some((model) => model.efforts.length > 0);
  const active = currentModel ?? provider.defaultModel;
  const catalog: ReplyModels = {
    models,
    controls: { model: true, effort: hasEffort },
  };
  const validCurrentEffort = resolveValidProviderEffort(catalog, active, currentEffort);
  return {
    ...catalog,
    ...(active && {
      current: {
        model: active,
        ...(validCurrentEffort && { effort: validCurrentEffort }),
      },
    }),
  };
}

export function providerCatalogScope(
  source: { wireApi: string; baseUrl: string; defaultModel?: string; models?: string[] },
  file: string,
  extensionId?: string,
) {
  const revision = extensionId ?? statSync(file, { bigint: true }).mtimeNs.toString();
  return [
    'v2',
    revision,
    source.wireApi,
    source.baseUrl,
    source.defaultModel ?? '',
    JSON.stringify(source.models ?? []),
  ];
}
