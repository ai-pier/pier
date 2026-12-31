import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import {
  PierError,
  assertServiceTierAllowedInCatalog,
  findReplyModel,
  normalizeEffortKinds,
  normalizeModelServiceTiers,
  normalizeReplyEffortId,
  normalizeReplyEfforts,
  normalizeServiceTierId,
  type EffortKind,
  type ModelCatalogRead,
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

export interface ProviderCatalogExtensionScope {
  extensionId: string;
  version?: string;
  modulePath?: string;
  moduleMtimeNs?: string;
  extensionsFile?: string;
  optionsDigest?: string;
  dynamicRevision?: number;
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

function parseEffortList(rawItems: readonly unknown[]): ReplyEffort[] {
  const candidates: Array<{ id: string; description: string }> = [];
  for (const item of rawItems) {
    if (typeof item === 'string') {
      const id = normalizeReplyEffortId(item);
      if (id) candidates.push({ id, description: '' });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const entry = item as { id?: unknown; effort?: unknown; description?: unknown };
    const id = normalizeReplyEffortId(entry.id ?? entry.effort);
    if (!id) continue;
    const description = typeof entry.description === 'string' ? entry.description.trim() : '';
    candidates.push({ id, description });
  }
  return normalizeReplyEfforts(candidates);
}

function buildReasoningResult(
  efforts: ReplyEffort[],
  rawDefault: unknown,
): {
  efforts?: ReplyEffort[];
  defaultEffort?: string;
  effortKinds?: Record<string, EffortKind>;
} {
  if (efforts.length === 0) return {};
  const candidateDefault = normalizeReplyEffortId(rawDefault);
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
    return buildReasoningResult(
      parseEffortList(rawEfforts),
      reasoning.default_effort ?? reasoning.defaultEffort,
    );
  }
  if (Array.isArray(record.supported_reasoning_levels)) {
    const efforts = parseEffortList(record.supported_reasoning_levels);
    if (efforts.length > 0) {
      return buildReasoningResult(
        efforts,
        record.default_reasoning_level ?? record.default_reasoning_effort ?? record.default_effort,
      );
    }
  }
  if (Array.isArray(record.reasoning_efforts)) {
    const efforts = parseEffortList(record.reasoning_efforts);
    if (efforts.length > 0) {
      return buildReasoningResult(
        efforts,
        record.default_reasoning_effort ?? record.default_effort ?? record.default_reasoning_level,
      );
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
  if (!settings?.effort && !settings?.serviceTier) return settings;
  if (settings.serviceTier) {
    assertServiceTierAllowedInCatalog(catalog, settings, fallbackModel);
  }
  if (!settings.effort) return settings;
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

export async function resolveSanitizedProxyReplySettings(input: {
  loadCatalog: () => Promise<ReplyModels>;
  settings: ReplySettings;
  fallbackModel?: string;
}): Promise<ReplySettings | undefined> {
  let catalog: ReplyModels;
  try {
    catalog = await input.loadCatalog();
  } catch {
    if (input.settings.serviceTier) {
      throw new PierError(
        'reply_settings_unavailable',
        '无法读取代理通道模型目录，已拒绝未校验的速度档位设置。',
        409,
        undefined,
        { reason: 'serviceTier', fields: ['serviceTier'], requested: input.settings },
      );
    }
    return stripEffortSetting(input.settings);
  }
  return sanitizeProxyReplySettings(catalog, input.settings, input.fallbackModel);
}

export interface AssembleProviderModelsOptions {
  /**
   * When true (default), `upstream` comes from authoritative live discovery (extension
   * `listModels` or HTTP `/models` probe). Unlisted `provider.defaultModel`, `provider.models`,
   * and `currentModel` are NEVER synthesized into `models`.
   */
  authoritativeUpstream?: boolean;
}

export function applyProviderCatalogCurrent(
  catalog: ReplyModels,
  defaultModel: string | undefined,
  currentModel?: string,
  currentEffort?: string,
): ReplyModels {
  const configuredDefault = defaultModel?.trim() || undefined;
  const activeModel =
    currentModel ??
    (configuredDefault && findReplyModel(catalog.models, configuredDefault)
      ? configuredDefault
      : undefined);
  const validCurrentEffort = resolveValidProviderEffort(catalog, activeModel, currentEffort);
  const { current: _previous, ...rest } = catalog;
  return activeModel
    ? {
        ...rest,
        current: {
          model: activeModel,
          ...(validCurrentEffort && { effort: validCurrentEffort }),
        },
      }
    : rest;
}

export function assembleProviderModels(
  provider: { defaultModel?: string; models?: readonly string[] },
  upstream: readonly ProviderCatalogModel[],
  currentModel?: string,
  currentEffort?: string,
  options?: AssembleProviderModelsOptions,
): ReplyModels {
  const authoritative = options?.authoritativeUpstream ?? true;
  const configuredDefault = provider.defaultModel?.trim() || undefined;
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
    const serviceTiers = normalizeModelServiceTiers(input.serviceTiers);
    const rawDefaultTier = normalizeServiceTierId(input.defaultServiceTier);
    const defaultServiceTier =
      rawDefaultTier && serviceTiers?.some((entry) => entry.id === rawDefaultTier)
        ? rawDefaultTier
        : undefined;
    merged.set(id, {
      id,
      name,
      ...(input.aliases?.length && { aliases: [...input.aliases] }),
      efforts,
      ...(defaultEffort && { defaultEffort }),
      ...(effortKinds && { effortKinds }),
      ...(serviceTiers && { serviceTiers }),
      ...(defaultServiceTier && { defaultServiceTier }),
      acceptsImages: input.acceptsImages ?? true,
      ...(configuredDefault === id && { isDefault: true }),
    });
  };
  for (const model of upstream) add(model);
  if (!authoritative) {
    for (const model of provider.models ?? []) add({ id: model });
  }
  const models = [...merged.values()];
  if (!configuredDefault && models.length && !models.some((model) => model.isDefault)) {
    models[0].isDefault = true;
  }
  const hasEffort = models.some((model) => model.efforts.length > 0);
  const hasServiceTier = models.some((model) => (model.serviceTiers?.length ?? 0) > 0);
  const catalog: ReplyModels = {
    models,
    controls: {
      model: true,
      effort: hasEffort,
      ...(hasServiceTier && { serviceTier: true }),
    },
  };
  return applyProviderCatalogCurrent(catalog, configuredDefault, currentModel, currentEffort);
}

function safeStatMtimeNs(path: string | undefined): string {
  if (!path) return '';
  try {
    return statSync(path, { bigint: true }).mtimeNs.toString();
  } catch {
    return '';
  }
}

export function hashProviderScopeValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function providerCatalogScope(
  source: {
    wireApi: string;
    baseUrl: string;
    defaultModel?: string;
    models?: string[];
    publicHeaders?: Readonly<Record<string, string>>;
  },
  file: string,
  extension?: string | ProviderCatalogExtensionScope,
  credentialDigest?: string,
  principalId?: string,
) {
  const ext = typeof extension === 'string' ? { extensionId: extension } : extension;
  const revision = ext
    ? JSON.stringify([
        'ext',
        ext.extensionId,
        ext.version ?? '',
        ext.modulePath ?? '',
        safeStatMtimeNs(ext.modulePath) || ext.moduleMtimeNs || '',
        safeStatMtimeNs(ext.extensionsFile),
        ext.optionsDigest ?? '',
        ext.dynamicRevision ?? 0,
      ])
    : safeStatMtimeNs(file);
  const headerEntries = source.publicHeaders
    ? Object.entries(source.publicHeaders).sort(([a], [b]) => a.localeCompare(b))
    : [];
  return [
    'v4',
    revision,
    credentialDigest ?? '',
    principalId ?? '',
    source.wireApi,
    source.baseUrl,
    source.defaultModel ?? '',
    JSON.stringify(source.models ?? []),
    JSON.stringify(headerEntries),
  ];
}

export async function readProviderModelCatalog(input: {
  entry: {
    wireApi: string;
    baseUrl: string;
    defaultModel?: string;
    models?: string[];
    publicHeaders?: Readonly<Record<string, string>>;
  };
  file: string;
  extScope?: ProviderCatalogExtensionScope;
  credDigest: string;
  principalId?: string;
  hasExtensionListModels: boolean;
  catalog?: ModelCatalogRead;
  bypassSharedCatalog: boolean;
  currentModel?: string;
  currentEffort?: string;
  load: () => Promise<ReplyModels>;
}): Promise<ReplyModels> {
  const staticFallback = !input.hasExtensionListModels && Boolean(input.entry.models?.length);
  const run = async (task: () => Promise<ReplyModels>) => {
    try {
      return await task();
    } catch (error) {
      if (
        staticFallback &&
        error instanceof PierError &&
        error.code === 'model_catalog_unavailable'
      ) {
        return assembleProviderModels(input.entry, [], input.currentModel, input.currentEffort, {
          authoritativeUpstream: false,
        });
      }
      throw error;
    }
  };
  if (!input.catalog || input.bypassSharedCatalog) return run(input.load);
  const data = await run(() =>
    input.catalog!(
      providerCatalogScope(
        input.entry,
        input.file,
        input.extScope,
        input.credDigest,
        input.principalId,
      ),
      input.load,
    ),
  );
  return applyProviderCatalogCurrent(
    data,
    input.entry.defaultModel,
    input.currentModel,
    input.currentEffort,
  );
}
