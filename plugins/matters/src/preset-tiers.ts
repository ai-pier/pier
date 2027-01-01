import type { Agent, TrustDomain } from '@ai-pier/core';
import type { MatterSettings, ProfileRole } from './model.ts';

export interface CollaborationRecipeSlotSummary {
  readonly agent?: Agent;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
}

export interface CollaborationRecipeOption {
  readonly id: string;
  readonly name: string;
  readonly source: 'recommended' | 'custom' | 'official';
  readonly lead?: CollaborationRecipeSlotSummary;
  readonly worker?: CollaborationRecipeSlotSummary;
  readonly trustDomain?: TrustDomain;
}

export type DispatchProfilesMap = MatterSettings['dispatchProfiles'];

/** 5 Lead-tier roles (coordination, planning, architecture, review, visual). */
export const LEAD_ROLES: readonly ProfileRole[] = [
  'coordinator',
  'plan',
  'architecture',
  'review',
  'visual',
];

/** 5 Worker-tier roles (implementation, debugging, general, fast, triage). */
export const WORKER_ROLES: readonly ProfileRole[] = ['work', 'debug', 'general', 'fast', 'triage'];

export interface TwoTierSummary {
  lead?: CollaborationRecipeSlotSummary;
  worker?: CollaborationRecipeSlotSummary;
  hasRoleOverrides: boolean;
}

function cleanSlot(
  slot?: NonNullable<DispatchProfilesMap['work']>,
): CollaborationRecipeSlotSummary | undefined {
  if (!slot) return undefined;
  const cleaned: CollaborationRecipeSlotSummary = {
    ...(slot.agent ? { agent: slot.agent } : {}),
    ...(slot.provider ? { provider: slot.provider } : {}),
    ...(slot.model ? { model: slot.model } : {}),
    ...(slot.effort ? { effort: slot.effort } : {}),
  };
  return Object.keys(cleaned).length ? cleaned : undefined;
}

export function sameSlot(
  a?: CollaborationRecipeSlotSummary,
  b?: CollaborationRecipeSlotSummary,
): boolean {
  return (
    (a?.agent ?? undefined) === (b?.agent ?? undefined) &&
    (a?.provider ?? undefined) === (b?.provider ?? undefined) &&
    (a?.model ?? undefined) === (b?.model ?? undefined) &&
    (a?.effort ?? undefined) === (b?.effort ?? undefined)
  );
}

/**
 * Expand a 2-tier `{ lead, worker }` specification onto the 10-role dispatch profile map.
 * Existing role profiles outside the specified tier are untouched when `base` is provided.
 */
export function expandTwoTierProfiles(
  tiers: {
    lead?: CollaborationRecipeSlotSummary;
    worker?: CollaborationRecipeSlotSummary;
  },
  base?: DispatchProfilesMap,
): DispatchProfilesMap {
  const next: DispatchProfilesMap = base ? { ...base } : {};
  if (tiers.lead !== undefined) {
    const cleaned = cleanSlot(tiers.lead) ?? {};
    for (const role of LEAD_ROLES) {
      next[role] = { ...cleaned };
    }
  }
  if (tiers.worker !== undefined) {
    const cleaned = cleanSlot(tiers.worker) ?? {};
    for (const role of WORKER_ROLES) {
      next[role] = { ...cleaned };
    }
  }
  return next;
}

/**
 * Reverse-extract a 2-tier `{ lead, worker, hasRoleOverrides }` summary from a 10-role map.
 * Lead representative prioritizes `coordinator ?? plan ?? architecture ?? review ?? visual`;
 * Worker representative prioritizes `work ?? debug ?? general ?? fast ?? triage`.
 */
export function summarizeTwoTierProfiles(profiles: DispatchProfilesMap): TwoTierSummary {
  let lead: CollaborationRecipeSlotSummary | undefined;
  for (const role of LEAD_ROLES) {
    const slot = cleanSlot(profiles[role]);
    if (slot) {
      lead = slot;
      break;
    }
  }
  let worker: CollaborationRecipeSlotSummary | undefined;
  for (const role of WORKER_ROLES) {
    const slot = cleanSlot(profiles[role]);
    if (slot) {
      worker = slot;
      break;
    }
  }
  const leadOverride = LEAD_ROLES.some((role) => !sameSlot(cleanSlot(profiles[role]), lead));
  const workerOverride = WORKER_ROLES.some((role) => !sameSlot(cleanSlot(profiles[role]), worker));
  return {
    ...(lead ? { lead } : {}),
    ...(worker ? { worker } : {}),
    hasRoleOverrides: leadOverride || workerOverride,
  };
}
