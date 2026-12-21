import { statSync } from 'node:fs';
import type { ReplyModel, ReplyModels } from '@ai-pier/core';

export function assembleProviderModels(
  provider: { defaultModel?: string; models?: readonly string[] },
  upstream: readonly { id: string; name: string }[],
  currentModel?: string,
): ReplyModels {
  const merged = new Map<string, ReplyModel>();
  const add = (id: string, name = id) => {
    if (merged.has(id)) return;
    merged.set(id, {
      id,
      name,
      efforts: [],
      acceptsImages: true,
      ...(provider.defaultModel === id && { isDefault: true }),
    });
  };
  for (const model of upstream) add(model.id, model.name);
  if (provider.defaultModel) add(provider.defaultModel);
  for (const model of provider.models ?? []) add(model);
  if (currentModel) add(currentModel);
  const models = [...merged.values()];
  if (models.length && !models.some((model) => model.isDefault)) models[0].isDefault = true;
  const active = currentModel ?? provider.defaultModel;
  return {
    models,
    controls: { model: true, effort: false },
    ...(active && { current: { model: active } }),
  };
}

export function providerCatalogScope(
  source: { wireApi: string; baseUrl: string; defaultModel?: string; models?: string[] },
  file: string,
  extensionId?: string,
) {
  const revision = extensionId ?? statSync(file, { bigint: true }).mtimeNs.toString();
  return [
    revision,
    source.wireApi,
    source.baseUrl,
    source.defaultModel ?? '',
    JSON.stringify(source.models ?? []),
  ];
}
