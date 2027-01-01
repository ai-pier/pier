import {
  type CreateCatalogChannel,
  type CreateCatalogSnapshot,
  type ProviderExtensionRecommendationGroup,
  type ProviderProfile,
  type ProviderQuotaSummary,
  type ProviderRecommendedRecipe,
  type ProviderRecommendedRecipeSlot,
  type QuotaOverviewItem,
  type ReplyModels,
  type TrustDomain,
} from '@ai-pier/core';
import { isQuotaWindowExhausted, resolveQuotaViewForChannel } from '@ai-pier/core/routing';
import type { ProfileRole } from './model.ts';
import type { PresetLibrary, Profiles } from './preset-store.ts';
import {
  LEAD_ROLES,
  WORKER_ROLES,
  expandTwoTierProfiles,
  sameSlot,
  summarizeTwoTierProfiles,
  type TwoTierSummary,
} from './preset-tiers.ts';

export {
  LEAD_ROLES,
  WORKER_ROLES,
  expandTwoTierProfiles,
  sameSlot,
  summarizeTwoTierProfiles,
  type TwoTierSummary,
};

export type ProfileSpec = NonNullable<Profiles['work']> & {
  modelTier?: 'flagship' | 'balanced' | 'fast';
  useLocalNativeLead?: boolean;
};

export interface PresetDefinition {
  id: string;
  name: string;
  nameEn?: string;
  description?: string;
  descriptionEn?: string;
  tier?: 'flagship' | 'balanced' | 'value' | 'single';
  source: 'official' | 'custom' | 'recommended' | 'preview' | 'undo';
  extensionId?: string;
  extensionLabel?: string | { readonly zh: string; readonly en: string };
  quotaSummary?: ProviderQuotaSummary;
  settingsPluginId?: string;
  settingsViewId?: string;
  profiles: Partial<Record<ProfileRole, ProfileSpec>>;
}

type VerifiedQuotaSnapshot = Extract<
  QuotaOverviewItem['views'][number]['current'],
  { kind: 'available' }
>['snapshot'];

export interface ChannelHealthState {
  missingAuth: boolean;
  login: boolean;
  verified?: VerifiedQuotaSnapshot;
  exhausted: boolean;
}

export interface LocalNativeLeadResolution {
  agent: string;
  provider: string;
  model?: string;
}

type Strategy = { agent: string; modelTier: 'flagship' | 'balanced' | 'fast'; effort: string };

function strategy(agent: string, modelTier: Strategy['modelTier'], effort: string): Strategy {
  return { agent, modelTier, effort };
}

function official(
  tier: NonNullable<PresetDefinition['tier']>,
  name: string,
  description: string,
  decision: Strategy,
  work: Strategy,
  light: Strategy,
): PresetDefinition {
  return {
    id: 'official:' + tier,
    source: 'official',
    tier,
    name,
    description,
    profiles: {
      coordinator: decision,
      plan: decision,
      architecture: decision,
      review: decision,
      debug: work,
      work,
      general: work,
      fast: light,
      triage: light,
      visual: decision,
    },
  };
}

export function baseDefinitions(library: PresetLibrary): PresetDefinition[] {
  const fast = strategy('claude', 'fast', 'low');
  const balanced = strategy('claude', 'balanced', 'medium');
  return [
    official(
      'flagship',
      '强推理旗舰',
      '适合复杂架构和高风险改动，核心岗位优先使用旗舰模型。',
      strategy('codex', 'flagship', 'xhigh'),
      strategy('claude', 'flagship', 'high'),
      balanced,
    ),
    official(
      'balanced',
      '均衡主力',
      '日常开发用主力模型，关键决策和审查加深推理，分诊用快速档。',
      strategy('codex', 'balanced', 'high'),
      balanced,
      fast,
    ),
    official(
      'value',
      '性价比优先',
      '用均衡档把关规划与审查，快速档处理高频任务。',
      balanced,
      fast,
      fast,
    ),
    official(
      'single',
      '单运行时极简',
      '只需一套 Codex 工具，按岗位调整模型和思考强度。',
      strategy('codex', 'flagship', 'high'),
      strategy('codex', 'balanced', 'medium'),
      strategy('codex', 'fast', 'low'),
    ),
    ...library.custom.map((d) => ({ ...d, source: 'custom' as const })),
  ];
}

export function computeChannelHealthState(
  c: CreateCatalogChannel,
  catalog: CreateCatalogSnapshot,
  providers: ReadonlyMap<string, ProviderProfile>,
  overview: QuotaOverviewItem | undefined,
  now: number,
): ChannelHealthState {
  const runtime = catalog.runtimes.find((r) => r.id === c.agent && r.canCreate);
  const provider = providers.get(c.providerId);
  const missingAuth =
    c.mode === 'proxy' &&
    (!provider ||
      (!provider.hasCredentials && Boolean(provider.requiresCredentials || provider.apiKeyEnv)));
  const quota =
    runtime &&
    resolveQuotaViewForChannel(overview?.views ?? [], {
      deviceId: catalog.deviceId,
      sourceBindingId: runtime.sourceBindingId,
      agent: c.agent,
      provider: c.providerId,
    });
  const view = quota?.kind === 'matched' ? quota.view : undefined;
  const login = view?.current.kind === 'unavailable' && view.current.reason === 'auth-required';
  const verified =
    view?.connectivity === 'online' &&
    view.freshness === 'fresh' &&
    view.current.kind === 'available' &&
    view.target.accountGeneration.trim()
      ? view.current.snapshot
      : undefined;
  const exhausted = Boolean(
    c.exhaustion ||
    verified?.windows.some((w) => w.modelMatch.kind === 'all' && isQuotaWindowExhausted(w, now)),
  );
  return { missingAuth, login, verified, exhausted };
}

function localizedPair(value: string | { readonly zh: string; readonly en: string } | undefined): {
  zh?: string;
  en?: string;
} {
  if (!value) return {};
  if (typeof value === 'string') return { zh: value, en: value };
  return { zh: value.zh, en: value.en };
}

function slotToSpec(slot: ProviderRecommendedRecipeSlot): ProfileSpec {
  return {
    ...(slot.useLocalNativeLead ? { useLocalNativeLead: true } : {}),
    ...(slot.agent ? { agent: slot.agent } : {}),
    ...(slot.provider ? { provider: slot.provider } : {}),
    ...(slot.model ? { model: slot.model } : {}),
    ...(slot.modelTier ? { modelTier: slot.modelTier } : {}),
    ...(slot.effort ? { effort: slot.effort } : {}),
  };
}

function recipeToDefinition(
  group: ProviderExtensionRecommendationGroup,
  recipe: ProviderRecommendedRecipe,
): PresetDefinition {
  const names = localizedPair(recipe.name);
  const descs = localizedPair(recipe.description);
  const leadSpec = slotToSpec(recipe.lead);
  const workerSpec = slotToSpec(recipe.worker);
  const profiles: Partial<Record<ProfileRole, ProfileSpec>> = {};
  for (const role of LEAD_ROLES) profiles[role] = { ...leadSpec };
  for (const role of WORKER_ROLES) profiles[role] = { ...workerSpec };
  return {
    id: `ext:${group.extensionId}:${recipe.id}`,
    source: 'recommended',
    name: names.zh ?? recipe.id,
    ...(names.en ? { nameEn: names.en } : {}),
    ...(descs.zh ? { description: descs.zh } : {}),
    ...(descs.en ? { descriptionEn: descs.en } : {}),
    extensionId: group.extensionId,
    extensionLabel: group.label,
    ...(group.quotaSummary ? { quotaSummary: group.quotaSummary } : {}),
    ...(group.settingsPluginId ? { settingsPluginId: group.settingsPluginId } : {}),
    ...(group.settingsViewId ? { settingsViewId: group.settingsViewId } : {}),
    profiles,
  };
}

/** Expand `catalog.providerExtensions` into namespaced `ext:<extensionId>:<recipe.id>` definitions. */
export function buildExtensionRecipeDefinitions(
  extensions?: readonly ProviderExtensionRecommendationGroup[],
): PresetDefinition[] {
  if (!extensions?.length) return [];
  const defs: PresetDefinition[] = [];
  const seen = new Set<string>();
  for (const group of extensions) {
    const ordered = [...group.recommendedRecipes].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    for (const recipe of ordered) {
      const id = `ext:${group.extensionId}:${recipe.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      defs.push(recipeToDefinition(group, recipe));
    }
  }
  return defs;
}

/**
 * Generic local native lead runtime & model detector (`useLocalNativeLead: true`).
 * Never hardcodes any vendor or private model ID: scores healthy `mode === 'native'`
 * runtimes by existing native lead preference, Pier MCP capability, pure-native
 * / default-gateway status, and live `/create-models` catalog availability.
 */
export async function detectLocalNativeLead(params: {
  catalog: CreateCatalogSnapshot;
  channels: readonly CreateCatalogChannel[];
  states: ReadonlyMap<CreateCatalogChannel, ChannelHealthState>;
  current: Profiles;
  readModels: (agent: string, provider: string) => Promise<ReplyModels | undefined>;
}): Promise<LocalNativeLeadResolution | undefined> {
  const { catalog, channels, states, current, readModels } = params;
  const runtimeById = new Map(catalog.runtimes.filter((r) => r.canCreate).map((r) => [r.id, r]));
  const proxyAgents = new Set(
    channels.filter((c) => c.mode === 'proxy' && c.canCreate).map((c) => c.agent),
  );
  const existingNativeLeadAgents = new Set(
    LEAD_ROLES.map((role) => current[role])
      .filter((p): p is NonNullable<Profiles['work']> => Boolean(p?.agent))
      .filter((p) => !p.provider || p.provider === 'native')
      .map((p) => p.agent!),
  );

  const healthyNative = channels.filter((c) => {
    if (c.mode !== 'native' || !c.canCreate) return false;
    if (!runtimeById.has(c.agent)) return false;
    const state = states.get(c);
    return Boolean(state && !state.missingAuth && !state.login && !state.exhausted);
  });
  if (!healthyNative.length) return undefined;

  const scoreOf = (c: CreateCatalogChannel): number => {
    const rt = runtimeById.get(c.agent);
    let score = 0;
    if (existingNativeLeadAgents.has(c.agent)) score += 100;
    if (rt?.supportsPierMcp) score += 40;
    if (!proxyAgents.has(c.agent)) score += 20;
    if (c.isDefaultGateway) score += 10;
    if (rt?.canListModels !== false) score += 5;
    return score;
  };

  const ranked = [...healthyNative].sort((a, b) => scoreOf(b) - scoreOf(a));

  let fallbackCandidate: LocalNativeLeadResolution | undefined;
  const providersById = new Map(catalog.providers.map((p) => [p.id, p]));

  for (const channel of ranked) {
    const catalogModels = await readModels(channel.agent, channel.providerId);
    const models = catalogModels?.models ?? [];
    if (!models.length) {
      fallbackCandidate ??= { agent: channel.agent, provider: channel.providerId };
      continue;
    }
    const tierFlagship = providersById.get(channel.providerId)?.modelTiers?.[channel.agent]
      ?.flagship;
    const flagshipMatch = tierFlagship
      ? models.find(
          (m) =>
            m.id === tierFlagship ||
            m.aliases?.includes(tierFlagship) ||
            m.id.endsWith('/' + tierFlagship),
        )?.id
      : undefined;
    const defaultId =
      channel.defaultModel ??
      catalogModels?.current?.model ??
      models.find((m) => m.isDefault)?.id ??
      models[0]?.id;
    return {
      agent: channel.agent,
      provider: channel.providerId,
      model: flagshipMatch ?? defaultId,
    };
  }
  return fallbackCandidate;
}

/** Derive a shared trustDomain when all resolved lead/worker channels belong to the same domain. */
export function resolveRecipeTrustDomain(
  summary: TwoTierSummary,
  channels: readonly CreateCatalogChannel[],
): TrustDomain | undefined {
  const domains = new Set<TrustDomain>();
  for (const slot of [summary.lead, summary.worker]) {
    if (!slot?.agent) continue;
    const ch = channels.find(
      (c) =>
        c.agent === slot.agent &&
        (slot.provider ? c.providerId === slot.provider : c.isDefaultGateway),
    );
    if (ch?.trustDomain) domains.add(ch.trustDomain);
  }
  return domains.size === 1 ? [...domains][0] : undefined;
}

export function groupRecommendedPresets<T extends { source: string; extensionId?: string }>(
  extensions: readonly ProviderExtensionRecommendationGroup[] | undefined,
  presets: readonly T[],
): Array<{
  extensionId: string;
  label: string | { readonly zh: string; readonly en: string };
  providerIds: readonly string[];
  quotaSummary?: ProviderQuotaSummary;
  settingsPluginId?: string;
  settingsViewId?: string;
  presets: T[];
}> {
  const groups = [];
  for (const ext of extensions ?? []) {
    const extPresets = presets.filter(
      (p) => p.source === 'recommended' && p.extensionId === ext.extensionId,
    );
    if (!extPresets.length) continue;
    groups.push({
      extensionId: ext.extensionId,
      label: ext.label,
      providerIds: ext.providerIds,
      ...(ext.quotaSummary ? { quotaSummary: ext.quotaSummary } : {}),
      ...(ext.settingsPluginId ? { settingsPluginId: ext.settingsPluginId } : {}),
      ...(ext.settingsViewId ? { settingsViewId: ext.settingsViewId } : {}),
      presets: extPresets,
    });
  }
  return groups;
}
