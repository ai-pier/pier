import { PierError, type ChannelQuotaExhaustion } from '@ai-pier/core';
import {
  normalizeProviderId,
  type StandbyDuty,
  type StandbyLinkedRecipe,
  type StandbyPolicy,
  type StandbyPolicyPutInput,
  type StandbyRecipeSlot,
  type StandbyRoleScope,
  type StandbyWorkerDuty,
} from './model.ts';

export const WORKER_OVERRIDE_ROLES: ReadonlySet<string> = new Set([
  'work',
  'debug',
  'general',
  'fast',
  'triage',
]);

export interface ExhaustionScope {
  agent: string;
  provider: string;
  model?: string;
}

export function normalizeRecipeSlot(raw: unknown): StandbyRecipeSlot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as Partial<StandbyRecipeSlot>;
  const agent = typeof item.agent === 'string' ? item.agent.trim() : '';
  if (!agent) return undefined;
  const provider = normalizeProviderId(item.provider);
  const model = typeof item.model === 'string' && item.model.trim() ? item.model.trim() : undefined;
  const effort =
    typeof item.effort === 'string' && item.effort.trim() ? item.effort.trim() : undefined;
  return {
    agent,
    provider,
    ...(model && { model }),
    ...(effort && { effort }),
    ...(item.trustDomain && { trustDomain: item.trustDomain }),
  };
}

export function normalizeLinkedRecipe(raw: unknown): StandbyLinkedRecipe | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as Partial<StandbyLinkedRecipe>;
  const standbyRecipeId =
    typeof item.standbyRecipeId === 'string' ? item.standbyRecipeId.trim() : '';
  if (!standbyRecipeId) return undefined;
  const primaryRecipeId =
    typeof item.primaryRecipeId === 'string' && item.primaryRecipeId.trim()
      ? item.primaryRecipeId.trim()
      : undefined;
  const primaryRecipeName =
    typeof item.primaryRecipeName === 'string' && item.primaryRecipeName.trim()
      ? item.primaryRecipeName.trim()
      : undefined;
  const standbyRecipeName =
    typeof item.standbyRecipeName === 'string' && item.standbyRecipeName.trim()
      ? item.standbyRecipeName.trim()
      : undefined;
  const primaryLead = normalizeRecipeSlot(item.primaryLead);
  const primaryWorker = normalizeRecipeSlot(item.primaryWorker);
  const standbyLead = normalizeRecipeSlot(item.standbyLead);
  const standbyWorker = normalizeRecipeSlot(item.standbyWorker);
  return {
    ...(primaryRecipeId && { primaryRecipeId }),
    ...(primaryRecipeName && { primaryRecipeName }),
    ...(primaryLead && { primaryLead }),
    ...(primaryWorker && { primaryWorker }),
    standbyRecipeId,
    ...(standbyRecipeName && { standbyRecipeName }),
    ...(standbyLead && { standbyLead }),
    ...(standbyWorker && { standbyWorker }),
  };
}

export function normalizeRecipeLinks(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const src = k.trim();
    const dst = typeof v === 'string' ? v.trim() : '';
    if (!src || !dst) continue;
    out[src] = dst;
  }
  return out;
}

export function wouldCreateRecipeCycle(
  links: Readonly<Record<string, string>>,
  primaryRecipeId: string,
  candidateStandbyId: string,
): boolean {
  const src = primaryRecipeId.trim();
  const dst = candidateStandbyId.trim();
  if (!src || !dst) return false;
  if (src === dst) return true;
  const visited = new Set<string>([src]);
  let cur: string | undefined = dst;
  while (cur) {
    if (visited.has(cur)) return true;
    visited.add(cur);
    cur = links[cur];
  }
  return false;
}

export function validateAndMergeRecipeLinks(
  current: StandbyPolicy,
  patch: StandbyPolicyPutInput,
): {
  linkedRecipe: StandbyLinkedRecipe | null | undefined;
  recipeLinks: Record<string, string>;
} {
  const nextLinkedRecipe =
    patch.linkedRecipe !== undefined
      ? normalizeLinkedRecipe(patch.linkedRecipe)
      : current.linkedRecipe;

  if (
    nextLinkedRecipe &&
    nextLinkedRecipe.primaryRecipeId &&
    nextLinkedRecipe.primaryRecipeId === nextLinkedRecipe.standbyRecipeId
  ) {
    throw new PierError('standby_recipe_self_link', '主力方案不能将自身设为替补方案。', 400);
  }

  const nextLinks: Record<string, string> =
    patch.recipeLinks !== undefined
      ? normalizeRecipeLinks(patch.recipeLinks)
      : normalizeRecipeLinks(current.recipeLinks);

  if (patch.linkedRecipe === null && patch.recipeLinks === undefined) {
    if (current.linkedRecipe?.primaryRecipeId) {
      delete nextLinks[current.linkedRecipe.primaryRecipeId];
    }
  } else if (nextLinkedRecipe && nextLinkedRecipe.primaryRecipeId) {
    nextLinks[nextLinkedRecipe.primaryRecipeId] = nextLinkedRecipe.standbyRecipeId;
  }

  for (const [src, dst] of Object.entries(nextLinks)) {
    if (src === dst) {
      throw new PierError('standby_recipe_self_link', '主力方案不能将自身设为替补方案。', 400);
    }
  }

  for (const start of Object.keys(nextLinks)) {
    const visited = new Set<string>([start]);
    let cur: string | undefined = nextLinks[start];
    while (cur) {
      if (visited.has(cur)) {
        throw new PierError(
          'standby_recipe_cycle',
          '替补方案关联存在循环引用，请调整后再保存。',
          409,
        );
      }
      visited.add(cur);
      cur = nextLinks[cur];
    }
  }

  return { linkedRecipe: nextLinkedRecipe, recipeLinks: nextLinks };
}

export function sameRecipeSlot(a?: StandbyRecipeSlot, b?: StandbyRecipeSlot): boolean {
  if (!a || !b) return false;
  return (
    a.agent.trim() === b.agent.trim() &&
    normalizeProviderId(a.provider) === normalizeProviderId(b.provider) &&
    (a.model?.trim() ?? '') === (b.model?.trim() ?? '')
  );
}

/**
 * Matches a recipe slot against an exhaustion event with model-scope precision:
 * - When the exhaustion event carries a specific `model`, only a slot using that exact model matches.
 * - When the exhaustion event omits `model` (shared provider pool), every slot on `(agent, provider)` matches.
 */
export function matchesSlotExhaustion(
  slot: StandbyRecipeSlot | undefined,
  exhaustion: ExhaustionScope,
): boolean {
  if (!slot) return false;
  if (slot.agent.trim() !== exhaustion.agent.trim()) return false;
  if (normalizeProviderId(slot.provider) !== normalizeProviderId(exhaustion.provider)) {
    return false;
  }
  const exModel = exhaustion.model?.trim();
  if (!exModel) return true;
  const slotModel = slot.model?.trim();
  return Boolean(slotModel && slotModel === exModel);
}

export function isSlotActivelyExhausted(
  slot: StandbyRecipeSlot,
  exhaustions: readonly ChannelQuotaExhaustion[],
  nowMs: number,
): boolean {
  for (const item of exhaustions) {
    const expMs = Date.parse(item.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    if (
      matchesSlotExhaustion(slot, {
        agent: item.agent,
        provider: item.providerId,
        ...(item.modelGroup ? { model: item.modelGroup } : {}),
      })
    ) {
      return true;
    }
  }
  return false;
}

export function computeEffectiveRoleScope(
  activeLeadDuties: readonly StandbyDuty[],
  activeWorkerStandby?: StandbyWorkerDuty | null,
): StandbyRoleScope | undefined {
  const hasLead = activeLeadDuties.length > 0;
  const hasWorker = Boolean(activeWorkerStandby);
  if (hasLead && hasWorker) return 'both';
  if (hasLead) return 'lead_only';
  if (hasWorker) return 'worker_only';
  return undefined;
}

export function extractEventModel(
  payload: Record<string, unknown> | undefined,
): string | undefined {
  if (!payload) return undefined;
  if (typeof payload.model === 'string' && payload.model.trim()) return payload.model.trim();
  if (typeof payload.modelGroup === 'string' && payload.modelGroup.trim()) {
    return payload.modelGroup.trim();
  }
  return undefined;
}

export function extractChannelEventInfo(
  eventAgent: string,
  rawPayload: unknown,
): {
  agent: string;
  provider: string;
  model?: string;
  reason?: string;
  remainingPercent?: number;
} {
  const payload =
    rawPayload && typeof rawPayload === 'object'
      ? (rawPayload as Record<string, unknown>)
      : undefined;
  const agent = typeof payload?.agent === 'string' ? payload.agent : eventAgent;
  const provider = normalizeProviderId(
    typeof payload?.provider === 'string' ? payload.provider : undefined,
  );
  const model = extractEventModel(payload);
  const reason = typeof payload?.reason === 'string' ? payload.reason : undefined;
  const remainingPercent =
    typeof payload?.remainingPercent === 'number' && Number.isFinite(payload.remainingPercent)
      ? payload.remainingPercent
      : undefined;
  return {
    agent,
    provider,
    ...(model && { model }),
    ...(reason && { reason }),
    ...(remainingPercent !== undefined && { remainingPercent }),
  };
}
