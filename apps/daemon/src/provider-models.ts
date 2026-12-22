import { statSync } from 'node:fs';
import {
  findReplyModel,
  normalizeEffortKinds,
  normalizeReplyEffortId,
  normalizeReplyEfforts,
  type EffortKind,
  type ReplyEffort,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import type { ProviderCatalogModel } from '@ai-pier/core/runtime';

export interface DiscoveredProviderModel extends ProviderCatalogModel {
  id: string;
  name: string;
}

function classifyDiscoveredEffortKinds(
  efforts: readonly ReplyEffort[],
): Record<string, EffortKind> | undefined {
  if (efforts.length === 0) return undefined;
  const kinds: Record<string, EffortKind> = {};
  for (const { id } of efforts) {
    if (id === 'ultra' || id === 'persistent') kinds[id] = 'persistent';
    else if (id === 'auto') kinds[id] = 'auto-delegate';
    else kinds[id] = 'standard';
  }
  return kinds;
}

function parseDiscoveredReasoning(record: Record<string, unknown>): {
  efforts?: ReplyEffort[];
  defaultEffort?: string;
  effortKinds?: Record<string, EffortKind>;
} {
  const capabilities =
    record.capabilities && typeof record.capabilities === 'object'
      ? (record.capabilities as Record<string, unknown>)
      : undefined;
  const hasReasoningCapability =
    capabilities !== undefined &&
    Object.hasOwn(capabilities, 'reasoning') &&
    capabilities.reasoning !== undefined &&
    capabilities.reasoning !== null;
  if (hasReasoningCapability) {
    const reasoning =
      typeof capabilities.reasoning === 'object'
        ? (capabilities.reasoning as Record<string, unknown>)
        : undefined;
    // Strict tri-state contract: only explicit "supported" enables efforts.
    if (!reasoning || reasoning.support !== 'supported') return {};
    const rawEfforts = Array.isArray(reasoning.efforts) ? reasoning.efforts : [];
    const seen = new Set<string>();
    const efforts: ReplyEffort[] = [];
    for (const item of rawEfforts) {
      const id = normalizeReplyEffortId(item);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      efforts.push({ id, description: '' });
    }
    if (efforts.length === 0) return {};
    const candidateDefault = normalizeReplyEffortId(reasoning.default_effort);
    const defaultEffort =
      candidateDefault && efforts.some((entry) => entry.id === candidateDefault)
        ? candidateDefault
        : undefined;
    const effortKinds = classifyDiscoveredEffortKinds(efforts);
    return {
      efforts,
      ...(defaultEffort && { defaultEffort }),
      ...(effortKinds && { effortKinds }),
    };
  }
  if (Array.isArray(record.supported_reasoning_levels)) {
    const seen = new Set<string>();
    const efforts: ReplyEffort[] = [];
    for (const entry of record.supported_reasoning_levels) {
      if (!entry || typeof entry !== 'object') continue;
      const level = entry as { effort?: unknown; description?: unknown };
      const id = normalizeReplyEffortId(level.effort);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const description = typeof level.description === 'string' ? level.description.trim() : '';
      efforts.push({ id, description });
    }
    if (efforts.length > 0) {
      const candidateDefault = normalizeReplyEffortId(record.default_reasoning_level);
      const defaultEffort =
        candidateDefault && efforts.some((entry) => entry.id === candidateDefault)
          ? candidateDefault
          : undefined;
      const effortKinds = classifyDiscoveredEffortKinds(efforts);
      return {
        efforts,
        ...(defaultEffort && { defaultEffort }),
        ...(effortKinds && { effortKinds }),
      };
    }
  }
  return {};
}

export function parseDiscoveredProviderModels(payload: unknown): DiscoveredProviderModel[] {
  const seen = new Map<string, DiscoveredProviderModel>();
  const add = (item: unknown) => {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim();
      if (!seen.has(id)) seen.set(id, { id, name: id });
      return;
    }
    if (!item || typeof item !== 'object') return;
    const record = item as Record<string, unknown>;
    const id =
      typeof record.id === 'string' && record.id.trim()
        ? record.id.trim()
        : typeof record.name === 'string' && record.name.trim()
          ? record.name.trim()
          : undefined;
    if (!id || seen.has(id)) return;
    const label =
      typeof record.display_name === 'string' && record.display_name.trim()
        ? record.display_name.trim()
        : typeof record.name === 'string' && record.name.trim()
          ? record.name.trim()
          : id;
    const reasoning = parseDiscoveredReasoning(record);
    seen.set(id, {
      id,
      name: label,
      ...(reasoning.efforts && { efforts: reasoning.efforts }),
      ...(reasoning.defaultEffort && { defaultEffort: reasoning.defaultEffort }),
      ...(reasoning.effortKinds && { effortKinds: reasoning.effortKinds }),
    });
  };
  if (Array.isArray(payload)) {
    for (const entry of payload) add(entry);
  } else if (payload && typeof payload === 'object') {
    const obj = payload as { data?: unknown; models?: unknown };
    if (Array.isArray(obj.data)) for (const entry of obj.data) add(entry);
    if (Array.isArray(obj.models)) for (const entry of obj.models) add(entry);
  }
  return [...seen.values()].slice(0, 200);
}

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
