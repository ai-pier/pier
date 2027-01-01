import {
  agentIdPattern,
  nativeProviderId,
  providerIdPattern,
  type LocalQuotaScope,
  type ProviderExtensionQuickConfigMeta,
  type ProviderExtensionRecommendationGroup,
  type ProviderProfile,
  type ProviderQuotaSummary,
  type ProviderRecommendedRecipe,
  type ProviderRecommendedRecipeSlot,
} from '@ai-pier/core';
import type { ProviderExtensionCallContext } from '@ai-pier/core/runtime';

export interface SessionProviderBindings {
  assigned(nativeId: string): string | undefined;
  /** Await before returning a successful launch receipt; durable backends may be asynchronous. */
  remember(nativeId: string, providerId: string, scope?: LocalQuotaScope): void | Promise<void>;
  scope?(nativeId: string): LocalQuotaScope | undefined;
}

export const nativeProfile: ProviderProfile = Object.freeze({
  id: nativeProviderId,
  label: '原生（默认）',
  mode: 'native',
  source: 'native',
  modelTiers: { claude: { flagship: 'opus', balanced: 'sonnet', fast: 'haiku' } },
  hasCredentials: true,
});

export const DEFAULT_QUOTA_SUMMARY_TIMEOUT_MS = 3_000;

export interface RegisteredExtensionQuickConfig {
  readonly extensionId: string;
  readonly ownerId?: string;
  readonly registrationToken?: symbol;
  readonly providerIds: readonly string[];
  readonly quickConfig: ProviderExtensionQuickConfigMeta;
}

const VALID_MODEL_TIERS = new Set(['flagship', 'balanced', 'fast']);
const VALID_QUOTA_TONES = new Set(['normal', 'warning', 'danger']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function sanitizeText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeLocalizedText(
  value: unknown,
  maxLen: number,
): string | { readonly zh: string; readonly en: string } | undefined {
  if (typeof value === 'string') return sanitizeText(value, maxLen);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const zh = sanitizeText(record.zh, maxLen);
  const en = sanitizeText(record.en, maxLen);
  if (!zh || !en) return undefined;
  return { zh, en };
}

function sanitizeRecipeSlot(value: unknown): ProviderRecommendedRecipeSlot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const slot: {
    useLocalNativeLead?: boolean;
    agent?: string;
    provider?: string;
    model?: string;
    modelTier?: 'flagship' | 'balanced' | 'fast';
    effort?: string;
  } = {};
  if (typeof record.useLocalNativeLead === 'boolean') {
    slot.useLocalNativeLead = record.useLocalNativeLead;
  }
  const agent = sanitizeText(record.agent, 64);
  if (agent && agentIdPattern.test(agent)) slot.agent = agent;
  const provider = sanitizeText(record.provider, 64)?.toLowerCase();
  if (provider && providerIdPattern.test(provider)) slot.provider = provider;
  const model = sanitizeText(record.model, 128);
  if (model) slot.model = model;
  if (typeof record.modelTier === 'string' && VALID_MODEL_TIERS.has(record.modelTier)) {
    slot.modelTier = record.modelTier as 'flagship' | 'balanced' | 'fast';
  }
  const effort = sanitizeText(record.effort, 64);
  if (effort) slot.effort = effort;
  if (Object.keys(slot).length === 0) return undefined;
  return slot;
}

export function sanitizeRecommendedRecipes(
  recipes: readonly ProviderRecommendedRecipe[] | undefined,
): ProviderRecommendedRecipe[] {
  if (!Array.isArray(recipes) || recipes.length === 0) return [];
  const seen = new Set<string>();
  const valid: Array<{ recipe: ProviderRecommendedRecipe; index: number }> = [];
  for (let index = 0; index < recipes.length; index++) {
    const item = recipes[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = sanitizeText(item.id, 80);
    if (!id || seen.has(id)) continue;
    const name = sanitizeLocalizedText(item.name, 120);
    if (!name) continue;
    const lead = sanitizeRecipeSlot(item.lead);
    const worker = sanitizeRecipeSlot(item.worker);
    if (!lead || !worker) continue;
    const description = sanitizeLocalizedText(item.description, 240);
    const order =
      typeof item.order === 'number' && Number.isFinite(item.order) ? item.order : undefined;
    seen.add(id);
    valid.push({
      index,
      recipe: {
        id,
        name,
        ...(description !== undefined && { description }),
        lead,
        worker,
        ...(order !== undefined && { order }),
      },
    });
  }
  valid.sort((a, b) => (a.recipe.order ?? 100) - (b.recipe.order ?? 100) || a.index - b.index);
  return valid.map((entry) => entry.recipe);
}

function sanitizeHttpUrl(value: unknown): string | undefined {
  const raw = sanitizeText(value, 1024);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function sanitizeQuotaSummary(value: unknown): ProviderQuotaSummary | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const label = sanitizeLocalizedText(record.label, 120);
  if (!label) return undefined;
  const tone =
    typeof record.tone === 'string' && VALID_QUOTA_TONES.has(record.tone)
      ? (record.tone as ProviderQuotaSummary['tone'])
      : undefined;
  const resetsAt = sanitizeText(record.resetsAt, 64);
  const detailUrl = sanitizeHttpUrl(record.detailUrl);
  return {
    label,
    ...(tone && { tone }),
    ...(resetsAt && { resetsAt }),
    ...(detailUrl && { detailUrl }),
  };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

async function readQuotaSummaryBounded(
  meta: ProviderExtensionQuickConfigMeta,
  ctx: ProviderExtensionCallContext,
  timeoutMs: number,
): Promise<ProviderQuotaSummary | undefined> {
  if (typeof meta.readQuotaSummary !== 'function') return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = meta.readQuotaSummary(ctx);
    if (!isPromiseLike(raw)) return sanitizeQuotaSummary(raw);
    const pending = Promise.resolve(raw);
    pending.then(undefined, () => {});
    const resolved = await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return sanitizeQuotaSummary(resolved);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function collectExtensionRecommendations(
  entries: readonly RegisteredExtensionQuickConfig[],
  ctx: ProviderExtensionCallContext,
  options: { timeoutMs?: number } = {},
): Promise<ProviderExtensionRecommendationGroup[]> {
  if (entries.length === 0) return [];
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_QUOTA_SUMMARY_TIMEOUT_MS;
  const results = await Promise.all(
    entries.map(async (entry): Promise<ProviderExtensionRecommendationGroup | undefined> => {
      const label = sanitizeLocalizedText(entry.quickConfig.label, 80);
      if (!label) return undefined;
      const settingsPluginId = sanitizeText(entry.quickConfig.settingsPluginId, 64);
      const settingsViewId = sanitizeText(entry.quickConfig.settingsViewId, 128);
      const recommendedRecipes = sanitizeRecommendedRecipes(entry.quickConfig.recommendedRecipes);
      const quotaSummary = await readQuotaSummaryBounded(entry.quickConfig, ctx, timeoutMs);
      return {
        extensionId: entry.extensionId,
        label,
        providerIds: [...entry.providerIds],
        ...(settingsPluginId && { settingsPluginId }),
        ...(settingsViewId && { settingsViewId }),
        recommendedRecipes,
        ...(quotaSummary && { quotaSummary }),
      };
    }),
  );
  return results.filter(
    (group): group is ProviderExtensionRecommendationGroup => group !== undefined,
  );
}
