import { z } from 'zod';
import type { ColdStartLocale } from './cold-start.ts';
import {
  matterDefaultPermissionModes,
  matterLimits,
  matterMemoryKeyPattern,
  type MatterPolicyInput,
  type UpsertMatterMemoryInput,
} from './model.ts';
import { stallWatchdogLimits } from './stall-watchdog-model.ts';

export const starterTemplateCategories = [
  'engineering',
  'research_writing',
  'channel_ops',
  'personal_ops',
] as const;
export type MatterStarterCategory = (typeof starterTemplateCategories)[number];

export const builtinStarterTemplateIds = [
  'parallel_engineering',
  'deep_research_and_docs',
  'inbox_triage_and_ops',
  'personal_digest_and_cron',
] as const;
export type BuiltinStarterTemplateId = (typeof builtinStarterTemplateIds)[number];

export interface LocalizedText {
  readonly zh: string;
  readonly en: string;
}

export interface MatterMemorySkeleton {
  /** Strictly matches matterMemoryKeyPattern: /^[a-z0-9][a-z0-9._-]{0,63}$/ */
  readonly key: string;
  readonly title: LocalizedText;
  readonly content: LocalizedText;
}

export interface MatterStarterTemplate {
  /** Unique template slug (built-in 4 templates listed in builtinStarterTemplateIds). */
  readonly id: string;
  readonly category: MatterStarterCategory;
  /** Concise target audience label for card badges or filtering. */
  readonly audience: LocalizedText;
  readonly title: LocalizedText;
  readonly subtitle: LocalizedText;
  /** 1-5 high-density shared memory skeletons; freely editable or removable by the user. */
  readonly memorySkeletons: readonly MatterMemorySkeleton[];
  /** Suggested default matter governance policy (pre-filled, never locked). */
  readonly defaultPolicy: MatterPolicyInput;
  /** Compact coordinator hint add-on: hard capped at <= 80 chars per locale. */
  readonly coordinatorHintAddon: LocalizedText;
  /** Editable opening prompt for launching the coordinator session. */
  readonly starterPrompt: LocalizedText;
  /** Optional recommended plugin IDs (read-only soft hints; missing plugins never block creation). */
  readonly recommendedPlugins: readonly string[];
  /** Optional display order weight (built-ins use 10/20/30/40). */
  readonly order?: number;
}

/** Optional external/enterprise overlay contract: override by ID or append custom templates. */
export interface MatterStarterTemplateOverlay {
  readonly id: string;
  /** 'override' merges/replaces an existing template by id; 'append' registers a full template. */
  readonly mode?: 'override' | 'append';
  /** Partial override or full template; mode='append' or unseen IDs must supply all required fields. */
  readonly template: MatterStarterTemplate | Partial<Omit<MatterStarterTemplate, 'id'>>;
}

export const starterTemplateIdPattern = /^[a-z0-9][a-z0-9_-]{1,63}$/;
export const starterHintAddonMaxChars = 80;
export const maxBootstrapInitialMemories = 8;

const localizedTextSchema = (maxChars: number) =>
  z.strictObject({
    zh: z.string().trim().min(1).max(maxChars),
    en: z.string().trim().min(1).max(maxChars),
  });

export const matterStarterTemplateSchema = z.strictObject({
  id: z.string().regex(starterTemplateIdPattern),
  category: z.enum(starterTemplateCategories),
  audience: localizedTextSchema(60),
  title: localizedTextSchema(60),
  subtitle: localizedTextSchema(120),
  memorySkeletons: z
    .array(
      z.strictObject({
        key: z.string().regex(matterMemoryKeyPattern),
        title: localizedTextSchema(matterLimits.memoryTitleChars),
        content: localizedTextSchema(matterLimits.memoryContentChars),
      }),
    )
    .min(1)
    .max(5),
  defaultPolicy: z.strictObject({
    defaultMaxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
    autoWakeSupervisors: z.boolean().optional(),
    defaultPermissionMode: z.enum(matterDefaultPermissionModes).nullable().optional(),
    callbackBatchWindowMs: z
      .number()
      .int()
      .min(0)
      .max(matterLimits.maxCallbackBatchWindowMs)
      .nullable()
      .optional(),
    defaultStallTimeoutMs: z
      .number()
      .int()
      .min(0)
      .max(stallWatchdogLimits.maxTimeoutMs)
      .nullable()
      .optional(),
    stallEscalationAlerts: z
      .number()
      .int()
      .min(0)
      .max(stallWatchdogLimits.maxEscalationAlerts)
      .nullable()
      .optional(),
  }),
  coordinatorHintAddon: localizedTextSchema(starterHintAddonMaxChars),
  starterPrompt: localizedTextSchema(2000),
  recommendedPlugins: z.array(z.string().min(1).max(80)).max(6),
  order: z.number().int().min(0).max(1000).optional(),
});

const starterTemplateOverlayEnvelopeSchema = z.strictObject({
  id: z.string().regex(starterTemplateIdPattern),
  mode: z.enum(['override', 'append']).optional(),
  template: z.record(z.string(), z.unknown()),
});

function hasDuplicateSkeletonKeys(template: MatterStarterTemplate): boolean {
  const keys = new Set<string>();
  for (const item of template.memorySkeletons) {
    if (keys.has(item.key)) return true;
    keys.add(item.key);
  }
  return false;
}

function parseValidatedTemplate(candidate: unknown): MatterStarterTemplate {
  const parsed = matterStarterTemplateSchema.parse(candidate);
  if (hasDuplicateSkeletonKeys(parsed)) {
    throw new Error(`Starter template "${parsed.id}" contains duplicate memorySkeletons keys`);
  }
  return parsed;
}

export interface StarterTemplateOverlayFailure {
  readonly index: number;
  readonly id?: string;
  readonly reason: string;
}

function safeOverlayId(rawOverlay: unknown): string | undefined {
  if (!rawOverlay || typeof rawOverlay !== 'object' || Array.isArray(rawOverlay)) return undefined;
  const rawId = (rawOverlay as Record<string, unknown>).id;
  if (typeof rawId !== 'string') return undefined;
  const trimmed = rawId.trim();
  return trimmed ? trimmed.slice(0, 64) : undefined;
}

function summarizeOverlayError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || 'overlay'}: ${issue.code}`)
      .join('; ');
  }
  return error instanceof Error ? error.message : 'invalid_overlay';
}

function applyStarterTemplateOverlay(
  map: Map<string, MatterStarterTemplate>,
  rawOverlay: unknown,
  seenOverlayIds: Set<string>,
): void {
  const overlay = starterTemplateOverlayEnvelopeSchema.parse(rawOverlay);
  if (seenOverlayIds.has(overlay.id)) {
    throw new Error(`Duplicate starter template overlay id "${overlay.id}"`);
  }
  const existing = map.get(overlay.id);
  if (existing && overlay.mode === 'append') {
    throw new Error(
      `Starter template overlay "${overlay.id}" with mode="append" collides with an existing template`,
    );
  }
  if (existing) {
    const overridePolicy =
      overlay.template.defaultPolicy !== undefined &&
      typeof overlay.template.defaultPolicy === 'object' &&
      overlay.template.defaultPolicy !== null &&
      !Array.isArray(overlay.template.defaultPolicy)
        ? (overlay.template.defaultPolicy as Record<string, unknown>)
        : undefined;
    const merged: Record<string, unknown> = {
      ...existing,
      ...overlay.template,
      id: existing.id,
      defaultPolicy:
        overlay.template.defaultPolicy === undefined
          ? existing.defaultPolicy
          : overridePolicy
            ? { ...existing.defaultPolicy, ...overridePolicy }
            : overlay.template.defaultPolicy,
    };
    map.set(existing.id, parseValidatedTemplate(merged));
  } else {
    const candidate: Record<string, unknown> = { ...overlay.template, id: overlay.id };
    map.set(overlay.id, parseValidatedTemplate(candidate));
  }
  seenOverlayIds.add(overlay.id);
}

function sortTemplates(map: Map<string, MatterStarterTemplate>): readonly MatterStarterTemplate[] {
  return [...map.values()].sort(
    (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id),
  );
}

/**
 * Merge built-in starter templates with optional external overlays.
 * Pure, deterministic, and fail-fast: invalid schemas, oversized hints, duplicate overlay IDs,
 * or append ID collisions throw explicitly.
 */
export function resolveStarterTemplates(
  builtins: readonly MatterStarterTemplate[],
  overlays: readonly MatterStarterTemplateOverlay[] = [],
): readonly MatterStarterTemplate[] {
  if (!Array.isArray(builtins)) {
    throw new Error('Starter template builtins must be an array');
  }
  if (!Array.isArray(overlays)) {
    throw new Error('Starter template overlays must be an array');
  }

  const map = new Map<string, MatterStarterTemplate>();
  for (const item of builtins) {
    const validated = parseValidatedTemplate(item);
    map.set(validated.id, validated);
  }

  const seenOverlayIds = new Set<string>();
  for (const rawOverlay of overlays) {
    applyStarterTemplateOverlay(map, rawOverlay, seenOverlayIds);
  }

  return sortTemplates(map);
}

/**
 * Fault-isolated overlay merger for host-level operational config (`host.options.starterTemplates`).
 * Built-ins are still validated strictly; each bad overlay entry is skipped and reported structurally
 * without taking down the plugin or leaking template body content into logs.
 */
export function resolveStarterTemplatesFaultIsolated(
  builtins: readonly MatterStarterTemplate[],
  rawOverlays: unknown,
  onInvalidOverlay: (failure: StarterTemplateOverlayFailure) => void,
): readonly MatterStarterTemplate[] {
  if (!Array.isArray(builtins)) {
    throw new Error('Starter template builtins must be an array');
  }
  const map = new Map<string, MatterStarterTemplate>();
  for (const item of builtins) {
    const validated = parseValidatedTemplate(item);
    map.set(validated.id, validated);
  }
  if (rawOverlays === undefined) {
    return sortTemplates(map);
  }
  if (!Array.isArray(rawOverlays)) {
    onInvalidOverlay({
      index: -1,
      reason: 'starterTemplates option must be an array',
    });
    return sortTemplates(map);
  }

  const seenOverlayIds = new Set<string>();
  for (let index = 0; index < rawOverlays.length; index++) {
    const rawOverlay = rawOverlays[index];
    try {
      applyStarterTemplateOverlay(map, rawOverlay, seenOverlayIds);
    } catch (error) {
      onInvalidOverlay({
        index,
        ...(safeOverlayId(rawOverlay) !== undefined && { id: safeOverlayId(rawOverlay) }),
        reason: summarizeOverlayError(error),
      });
    }
  }

  return sortTemplates(map);
}

export function localizeText(text: LocalizedText, locale?: ColdStartLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

export function templateToInitialMemories(
  template: MatterStarterTemplate,
  locale?: ColdStartLocale,
  updatedBy?: string,
): UpsertMatterMemoryInput[] {
  return template.memorySkeletons.map((skeleton) => ({
    key: skeleton.key,
    title: localizeText(skeleton.title, locale),
    content: localizeText(skeleton.content, locale),
    ...(updatedBy && { updatedBy }),
  }));
}
