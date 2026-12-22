import { z } from 'zod';
import { agentIdPattern } from './agent-id.ts';
import { providerIdPattern } from './providers.ts';

export const routingProtocolVersion = 1;

export const routingOperations = ['create', 'reply', 'fork'] as const;
export type RoutingOperation = (typeof routingOperations)[number];

export const routingRiskLevels = ['low', 'medium', 'high'] as const;
export type RoutingRiskLevel = (typeof routingRiskLevels)[number];

export const routingNeeds = ['images'] as const;
export type RoutingNeed = (typeof routingNeeds)[number];

export const routingStandardRoles = [
  'general',
  'work',
  'review',
  'plan',
  'triage',
  'fast',
  'visual',
  'architecture',
  'debug',
] as const;

export const routingPreferenceActions = ['forbid', 'require', 'prefer', 'capEffort'] as const;
export type RoutingPreferenceAction = (typeof routingPreferenceActions)[number];

export const routingQuotaStates = [
  'fresh',
  'stale',
  'unknown',
  'ambiguous',
  'offline',
  'unverified',
  'unsupported',
  'hidden',
  'failed',
] as const;
export type RoutingQuotaState = (typeof routingQuotaStates)[number];

export const routingQuotaBindings = ['all', 'model', 'group', 'none'] as const;
export type RoutingQuotaBinding = (typeof routingQuotaBindings)[number];

export const routingDecisionStatuses = ['recommended', 'blocked', 'needs_observation'] as const;
export type RoutingDecisionStatus = (typeof routingDecisionStatuses)[number];

export const effortKindsSchema = z.record(
  z.string().min(1).max(32),
  z.enum(['standard', 'auto-delegate', 'persistent']),
);
export const modelDefaultSourceSchema = z.enum(['native', 'inferred']);

export const routingRolePattern = /^[a-z][a-z0-9_-]{0,31}$/;
export const routingScopePattern = /^[a-z][a-z0-9_-]{0,31}$/;
export const routingScopeIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/;
export const routingPackIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const routingRoleSchema = z.string().regex(routingRolePattern);
export const routingScopeSchema = z.string().regex(routingScopePattern);
export const routingScopeIdSchema = z.string().regex(routingScopeIdPattern);
export const routingEffortSchema = z.string().trim().min(1).max(32);
export const routingModelIdSchema = z.string().trim().min(1).max(128);

export const routingPolicyRoleEntrySchema = z.strictObject({
  agent: z.string().regex(agentIdPattern),
  provider: z.string().regex(providerIdPattern).optional(),
  model: routingModelIdSchema.optional(),
  effort: routingEffortSchema.optional(),
  minRisk: z.enum(routingRiskLevels).optional(),
  maxRisk: z.enum(routingRiskLevels).optional(),
  requiresImages: z.boolean().optional(),
  weeklyReservePercent: z.number().finite().min(0).max(100).optional(),
  note: z.string().max(240).optional(),
});
export type RoutingPolicyRoleEntry = z.infer<typeof routingPolicyRoleEntrySchema>;

/**
 * Forward-compatible declarative rate-group metadata carried by policy packs.
 * Note: P1 surfaces this metadata without claiming distributed RPM enforcement.
 */
export const routingRateGroupSchema = z.strictObject({
  id: z.string().min(1).max(64),
  agents: z.array(z.string().regex(agentIdPattern)).max(16).optional(),
  providers: z.array(z.string().regex(providerIdPattern)).max(16).optional(),
  models: z.array(routingModelIdSchema).max(64).optional(),
  maxConcurrentHeavy: z.number().int().min(1).max(64).optional(),
  rpmLimit: z.number().int().min(1).max(100_000).optional(),
  note: z.string().max(240).optional(),
});
export type RoutingRateGroup = z.infer<typeof routingRateGroupSchema>;

export const routingPolicyDefaultsSchema = z.strictObject({
  weeklyReservePercent: z.number().finite().min(0).max(100).optional(),
  allowLongRun: z.boolean().optional(),
});
export type RoutingPolicyDefaults = z.infer<typeof routingPolicyDefaultsSchema>;

/**
 * Versioned routing policy pack contract shared by the open-source core,
 * tests, and external distribution policy packs.
 */
export const routingPolicyPackSchema = z.strictObject({
  schemaVersion: z.literal(1),
  packId: z.string().regex(routingPackIdPattern).optional(),
  packVersion: z.string().trim().min(1).max(64),
  minProtocolVersion: z.number().int().min(1),
  expiresAt: z.iso.datetime().optional(),
  defaults: routingPolicyDefaultsSchema.optional(),
  roles: z.record(routingRoleSchema, z.array(routingPolicyRoleEntrySchema).max(32)),
  /** Declarative rate-group metadata only (not runtime-enforced RPM limiting in P1). */
  rateGroups: z.array(routingRateGroupSchema).max(64).optional(),
});
export type RoutingPolicyPack = z.infer<typeof routingPolicyPackSchema>;

export const routingPreferenceRuleSchema = z.strictObject({
  id: z.string().min(1).max(128),
  scope: routingScopeSchema,
  scopeId: routingScopeIdSchema,
  action: z.enum(routingPreferenceActions),
  role: routingRoleSchema.optional(),
  agent: z.string().regex(agentIdPattern).optional(),
  provider: z.string().regex(providerIdPattern).optional(),
  model: routingModelIdSchema.optional(),
  effort: routingEffortSchema.optional(),
  note: z.string().max(280).optional(),
  version: z.number().int().min(1),
  previousVersion: z.number().int().min(0).nullable(),
  updatedAt: z.iso.datetime(),
  updatedBy: z.string().min(1).max(160),
});
export type RoutingPreferenceRule = z.infer<typeof routingPreferenceRuleSchema>;

export const routingBudgetSchema = z.strictObject({
  allowLongRun: z.boolean().optional(),
  weeklyReservePercent: z.number().finite().min(0).max(100).optional(),
  requireFreshQuota: z.boolean().optional(),
});
export type RoutingBudget = z.infer<typeof routingBudgetSchema>;

export const routingExplicitSchema = z.strictObject({
  agent: z.string().regex(agentIdPattern).optional(),
  provider: z.string().regex(providerIdPattern).optional(),
  model: routingModelIdSchema.optional(),
  effort: routingEffortSchema.optional(),
  permissionMode: z.string().min(1).max(64).optional(),
});
export type RoutingExplicitSelection = z.infer<typeof routingExplicitSchema>;

export const routingTargetSchema = z.strictObject({
  deviceId: z.string().min(1).max(128).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  sessionId: z.string().min(1).max(200).optional(),
});
export type RoutingTarget = z.infer<typeof routingTargetSchema>;

export const routingDecisionSchema = z.strictObject({
  status: z.enum(routingDecisionStatuses),
  agent: z.string().regex(agentIdPattern).optional(),
  settings: z
    .strictObject({
      provider: z.string().regex(providerIdPattern).optional(),
      model: routingModelIdSchema.optional(),
      effort: routingEffortSchema.optional(),
      permissionMode: z.string().min(1).max(64).optional(),
    })
    .optional(),
  reasons: z.array(z.string().min(1).max(64)).max(3),
  quota: z.strictObject({
    state: z.enum(routingQuotaStates),
    binding: z.enum(routingQuotaBindings),
    ageSeconds: z.number().int().min(0).optional(),
    weeklyRemainingPercent: z.number().finite().min(0).max(100).optional(),
    shortWindowRemainingPercent: z.number().finite().min(0).max(100).optional(),
  }),
  revision: z.strictObject({
    catalog: z.string().min(1).max(128),
    policy: z.string().min(1).max(128),
    preference: z.string().min(1).max(128),
  }),
  validForSeconds: z.number().int().min(0),
  observationNeeded: z.boolean().optional(),
  blockedReason: z.string().max(240).optional(),
  observationHint: z.string().max(240).optional(),
});
export type RoutingDecision = z.infer<typeof routingDecisionSchema>;

export interface RoutingQuotaDeviceSnapshot {
  deviceId: string;
  status: 'ready' | 'offline' | 'unsupported' | 'hidden' | 'failed';
  views: readonly import('./quota.ts').QuotaView[];
}
