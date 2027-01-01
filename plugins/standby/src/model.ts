import { z } from 'zod';
import { nativeProviderId, trustDomains, type TrustDomain } from '@ai-pier/core';

export const standbyScopes = ['all_coordinators', 'selected'] as const;
export type StandbyScope = (typeof standbyScopes)[number];

export const standbyReturnModes = ['confirm', 'auto_idle'] as const;
export type StandbyReturnMode = (typeof standbyReturnModes)[number];

export const standbyTargetKinds = ['matter_lead', 'captain', 'session'] as const;
export type StandbyTargetKind = (typeof standbyTargetKinds)[number];

export const standbyDutyStatuses = [
  'switching',
  'on_duty',
  'origin_recovered',
  'returned',
  'cancelled',
] as const;
export type StandbyDutyStatus = (typeof standbyDutyStatuses)[number];

export const standbyPendingActions = ['switch', 'return'] as const;
export type StandbyPendingAction = (typeof standbyPendingActions)[number];

export const standbyEventKinds = [
  'auto_switch',
  'manual_switch',
  'trust_domain_blocked',
  'candidate_unavailable',
  'conflict',
  'origin_recovered',
  'return_completed',
  'return_dismissed',
  'policy_updated',
] as const;
export type StandbyEventKind = (typeof standbyEventKinds)[number];

export const DEFAULT_HYSTERESIS_MINUTES = 30;
export const DEFAULT_RECOVERY_MIN_REMAIN_PCT = 20;
export const DEFAULT_MAX_STANDBY_EVENTS = 500;

export const standbyRoleScopes = ['lead_only', 'worker_only', 'both'] as const;
export type StandbyRoleScope = (typeof standbyRoleScopes)[number];

export interface StandbyRecipeSlot {
  agent: string;
  provider: string;
  model?: string;
  effort?: string;
  trustDomain?: TrustDomain;
}

export interface StandbyLinkedRecipe {
  primaryRecipeId?: string;
  primaryRecipeName?: string;
  primaryLead?: StandbyRecipeSlot;
  primaryWorker?: StandbyRecipeSlot;
  standbyRecipeId: string;
  standbyRecipeName?: string;
  standbyLead?: StandbyRecipeSlot;
  standbyWorker?: StandbyRecipeSlot;
}

export interface StandbyWorkerDuty {
  id: string;
  revision: number;
  status: 'on_duty' | 'origin_recovered';
  primaryRecipeId?: string;
  primaryRecipeName?: string;
  standbyRecipeId?: string;
  standbyRecipeName?: string;
  originChannelKey: string;
  originAgent: string;
  originProvider: string;
  originModel?: string;
  originEffort?: string;
  standbyChannelKey: string;
  standbyAgent: string;
  standbyProvider: string;
  standbyModel?: string;
  standbyEffort?: string;
  trustDomain?: TrustDomain;
  /** Target standby slot trust domain recorded at activation time (P0-3). */
  standbyTrustDomain?: TrustDomain;
  switchedAt: string;
  recoveredAt?: string;
  dismissedReturnAt?: string;
  nextRecoveryCheckAt?: string;
  lastReason?: string;
  updatedAt: string;
}

export interface StandbyPoolEntry {
  id: string;
  label: string;
  agent: string;
  provider: string;
  model?: string;
  effort?: string;
  trustDomain?: TrustDomain;
}

export interface StandbyMatterOverride {
  enabled?: boolean;
  priorityPool?: StandbyPoolEntry[];
  trustDomain?: TrustDomain;
}

export interface StandbyPolicy {
  enabled: boolean;
  scope: StandbyScope;
  selectedMatterIds: string[];
  matterOverrides: Record<string, StandbyMatterOverride>;
  priorityPool: StandbyPoolEntry[];
  hysteresisMinutes: number;
  recoveryMinRemainPct: number;
  returnMode: StandbyReturnMode;
  strictTrustDomain: boolean;
  linkedRecipe?: StandbyLinkedRecipe | null;
  recipeLinks?: Record<string, string>;
  revision: number;
  updatedAt: string;
}

export interface StandbyDuty {
  id: string;
  matterId?: string;
  targetKind: StandbyTargetKind;
  originSessionId: string;
  standbySessionId: string;
  originChannelKey: string;
  originLabel: string;
  standbyChannelKey: string;
  standbyLabel: string;
  originAgent: string;
  originProvider: string;
  originModel?: string;
  originEffort?: string;
  standbyAgent: string;
  standbyProvider: string;
  standbyModel?: string;
  standbyEffort?: string;
  trustDomain?: TrustDomain;
  roleScope?: StandbyRoleScope;
  groupId?: string;
  status: StandbyDutyStatus;
  switchedAt: string;
  recoveredAt?: string;
  returnedAt?: string;
  lastReason?: string;
  dismissedReturnAt?: string;
  pendingRequestId?: string;
  pendingAction?: StandbyPendingAction;
  pendingFromSessionId?: string;
  pendingTargetChannelKey?: string;
  pendingTargetLabel?: string;
  pendingTargetAgent?: string;
  pendingTargetProvider?: string;
  pendingTargetModel?: string;
  pendingTargetEffort?: string;
  pendingReason?: string;
  pendingPreviousStatus?: 'on_duty' | 'origin_recovered';
  nextRecoveryCheckAt?: string;
  updatedAt: string;
}

export interface StandbyEventRecord {
  id: string;
  kind: StandbyEventKind;
  dutyId?: string;
  sessionId?: string;
  matterId?: string;
  originChannelKey?: string;
  targetChannelKey?: string;
  reason?: string;
  detail?: string;
  createdAt: string;
}

export interface StandbyCandidate {
  id: string;
  label: string;
  shortLabel: string;
  agent: string;
  agentLabel: string;
  provider: string;
  providerLabel: string;
  model?: string;
  effort?: string;
  trustDomain?: TrustDomain;
  mode: 'native' | 'proxy';
  status: 'available' | 'cooling';
  exhaustedUntil?: string;
  resetsAt?: string;
  exhaustionReason?: string;
  inPool: boolean;
  poolIndex?: number;
}

export interface StandbyMatterOption {
  id: string;
  title: string;
  sessionId: string;
  kind: 'matter_lead' | 'captain';
}

export interface StandbyStatusResponse {
  policy: StandbyPolicy;
  duties: StandbyDuty[];
  activeDuties: StandbyDuty[];
  activeWorkerStandby?: StandbyWorkerDuty | null;
  effectiveRoleScope?: StandbyRoleScope;
  events: StandbyEventRecord[];
  matters: StandbyMatterOption[];
}

export interface StandbyCandidatesResponse {
  candidates: StandbyCandidate[];
  policyRevision: number;
}

export interface StandbySwitchResponse {
  duty: StandbyDuty;
  newSessionId: string;
  returned?: boolean;
}

export interface StandbyReturnResponse {
  duty: StandbyDuty;
  newSessionId: string;
}

export interface StandbyReturnRecipeResponse {
  returnedLeadDutyIds: string[];
  returnedWorker: boolean;
  remainingLeadDutyIds: string[];
  remainingWorkerActive: boolean;
  newSessionIds: string[];
}

export interface StandbyScheduler {
  setTimeout(fn: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface StandbyPluginOptions {
  /** Optional deterministic clock for tests. */
  clock?: () => number;
  /** Optional timer scheduler override for deterministic recovery tests. */
  scheduler?: StandbyScheduler;
  /** Maximum retained audit event rows (default 500). */
  maxEvents?: number;
}

export function normalizeProviderId(provider?: string | null): string {
  const trimmed = provider?.trim();
  return trimmed || nativeProviderId;
}

export function buildChannelKey(agent: string, provider?: string | null): string {
  return `${agent.trim()}:${normalizeProviderId(provider)}`;
}

export function defaultStandbyPolicy(nowIso = new Date().toISOString()): StandbyPolicy {
  return {
    enabled: false,
    scope: 'all_coordinators',
    selectedMatterIds: [],
    matterOverrides: {},
    priorityPool: [],
    hysteresisMinutes: DEFAULT_HYSTERESIS_MINUTES,
    recoveryMinRemainPct: DEFAULT_RECOVERY_MIN_REMAIN_PCT,
    returnMode: 'confirm',
    strictTrustDomain: true,
    revision: 1,
    updatedAt: nowIso,
  };
}

export const trustDomainSchema = z.enum(trustDomains);

export const standbyRecipeSlotSchema = z.strictObject({
  agent: z.string().trim().min(1).max(64),
  provider: z.string().trim().min(1).max(64).default(nativeProviderId),
  model: z.string().trim().min(1).max(160).optional(),
  effort: z.string().trim().min(1).max(64).optional(),
  trustDomain: trustDomainSchema.optional(),
});

export const standbyLinkedRecipeSchema = z.strictObject({
  primaryRecipeId: z.string().trim().min(1).max(160).optional(),
  primaryRecipeName: z.string().trim().min(1).max(160).optional(),
  primaryLead: standbyRecipeSlotSchema.optional(),
  primaryWorker: standbyRecipeSlotSchema.optional(),
  standbyRecipeId: z.string().trim().min(1).max(160),
  standbyRecipeName: z.string().trim().min(1).max(160).optional(),
  standbyLead: standbyRecipeSlotSchema.optional(),
  standbyWorker: standbyRecipeSlotSchema.optional(),
});

export const standbyPoolEntrySchema = z.strictObject({
  id: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(120),
  agent: z.string().trim().min(1).max(64),
  provider: z.string().trim().min(1).max(64).default(nativeProviderId),
  model: z.string().trim().min(1).max(160).optional(),
  effort: z.string().trim().min(1).max(64).optional(),
  trustDomain: trustDomainSchema.optional(),
});

export const standbyMatterOverrideSchema = z.strictObject({
  enabled: z.boolean().optional(),
  priorityPool: z.array(standbyPoolEntrySchema).max(32).optional(),
  trustDomain: trustDomainSchema.optional(),
});

export const standbyPolicyPutSchema = z.strictObject({
  enabled: z.boolean().optional(),
  scope: z.enum(standbyScopes).optional(),
  selectedMatterIds: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  matterOverrides: z.record(z.string().min(1).max(200), standbyMatterOverrideSchema).optional(),
  priorityPool: z.array(standbyPoolEntrySchema).max(32).optional(),
  hysteresisMinutes: z.number().int().min(0).max(1440).optional(),
  recoveryMinRemainPct: z.number().int().min(0).max(100).optional(),
  returnMode: z.enum(standbyReturnModes).optional(),
  strictTrustDomain: z.boolean().optional(),
  linkedRecipe: standbyLinkedRecipeSchema.nullable().optional(),
  recipeLinks: z
    .record(z.string().trim().min(1).max(160), z.string().trim().min(1).max(160))
    .optional(),
  expectedRevision: z.number().int().min(1).optional(),
});
export type StandbyPolicyPutInput = z.infer<typeof standbyPolicyPutSchema>;

export const standbySwitchInputSchema = z
  .strictObject({
    sessionId: z.string().trim().min(1).max(200).optional(),
    matterId: z.string().trim().min(1).max(200).optional(),
    candidateId: z.string().trim().min(1).max(160).optional(),
    agent: z.string().trim().min(1).max(64).optional(),
    provider: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(160).optional(),
    effort: z.string().trim().min(1).max(64).optional(),
    reason: z.string().trim().max(240).optional(),
  })
  .refine((val) => Boolean(val.sessionId || val.matterId), {
    message: '必须提供 sessionId 或 matterId。',
  });
export type StandbySwitchInput = z.infer<typeof standbySwitchInputSchema>;

export const standbyReturnInputSchema = z
  .strictObject({
    dutyId: z.string().trim().min(1).max(128).optional(),
    sessionId: z.string().trim().min(1).max(200).optional(),
  })
  .refine((val) => Boolean(val.dutyId || val.sessionId), {
    message: '必须提供 dutyId 或 sessionId。',
  });
export type StandbyReturnInput = z.infer<typeof standbyReturnInputSchema>;

export const standbyDismissReturnInputSchema = z
  .strictObject({
    dutyId: z.string().trim().min(1).max(128).optional(),
    sessionId: z.string().trim().min(1).max(200).optional(),
    workerOnly: z.boolean().optional(),
    dismissAll: z.boolean().optional(),
  })
  .refine((val) => Boolean(val.dutyId || val.sessionId || val.workerOnly || val.dismissAll), {
    message: '必须提供 dutyId、sessionId、workerOnly 或 dismissAll。',
  });
export type StandbyDismissReturnInput = z.infer<typeof standbyDismissReturnInputSchema>;

export const standbyReturnRecipeInputSchema = z.strictObject({
  scope: z.enum(['all', 'lead_only', 'worker_only']).optional(),
  force: z.boolean().optional(),
});
export type StandbyReturnRecipeInput = z.infer<typeof standbyReturnRecipeInputSchema>;
