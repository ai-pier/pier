import { nativeProviderId } from './providers.ts';
import {
  findReplyModel,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
} from './replies.ts';
import type {
  RoutingBudget,
  RoutingDecision,
  RoutingExplicitSelection,
  RoutingNeed,
  RoutingOperation,
  RoutingPolicyPack,
  RoutingPreferenceRule,
  RoutingQuotaDeviceSnapshot,
  RoutingRiskLevel,
} from './routing-schema.ts';
import {
  assessCandidateQuota,
  classifyBudgetEligibility,
  formatQuotaSummary,
  normalizeRoutingProvider,
  routingModelMatchesId,
  type RoutingBudgetEligibility,
  type RoutingQuotaAssessment,
} from './routing-quota.ts';
import {
  computeAllowedEfforts,
  findForbidViolation,
  policyEntryMatches,
  preferenceRuleMatchesCandidate,
  resolveEffortCap,
  ruleHasAnyMatcher,
  ruleMatchesRole,
  selectEffortForModel,
} from './routing-rules.ts';

export interface RoutingCatalogChannel {
  deviceId: string;
  sourceBindingId?: string;
  agent: string;
  provider: string;
  catalog: ReplyModels;
  isDefaultGateway?: boolean;
}

export interface RoutingEngineInput {
  operation: RoutingOperation;
  role?: string;
  risk?: RoutingRiskLevel;
  needs?: readonly RoutingNeed[];
  budget?: RoutingBudget;
  explicit?: RoutingExplicitSelection;
  rolePreset?: Pick<RoutingExplicitSelection, 'agent' | 'provider' | 'model' | 'effort'>;
  inherited?: {
    agent?: string;
    provider?: string;
    model?: string;
  };
  channels: readonly RoutingCatalogChannel[];
  quotaDevice?: RoutingQuotaDeviceSnapshot;
  policy?: RoutingPolicyPack;
  /** Personal workspace preference rules (strictly higher precedence than scoped rules). */
  workspacePreferences?: readonly RoutingPreferenceRule[];
  /** Shared/scoped preference rules ordered nearest-first (current scope before ancestors). */
  scopedPreferences?: readonly RoutingPreferenceRule[];
  revisions: {
    catalog: string;
    policy: string;
    preference: string;
  };
  nowMs?: number;
  quotaTtlSeconds?: number;
}

interface Candidate {
  channel: RoutingCatalogChannel;
  model: ReplyModel;
  effort?: string;
  quota: RoutingQuotaAssessment;
  weeklyReserveThreshold?: number;
  budgetEligibility: RoutingBudgetEligibility;
  belowWeeklyReserve: boolean;
  satisfiesScopedRequire: boolean;
  preferenceRank: number;
  policyRank: number;
  rolePresetMatch: boolean;
  inheritedMatch: boolean;
  reasons: string[];
}

const defaultQuotaTtlSeconds = 60;
const defaultDecisionTtlSeconds = 30;

function pushUnique(target: string[], code: string): void {
  if (target.length < 3 && !target.includes(code)) target.push(code);
}

function computeValiditySeconds(
  assessment: RoutingQuotaAssessment,
  policy: RoutingPolicyPack | undefined,
  nowMs: number,
): number {
  let ttl = defaultDecisionTtlSeconds;
  if (assessment.remainingTtlSeconds !== undefined) {
    ttl = Math.min(ttl, assessment.remainingTtlSeconds);
  }
  if (policy?.expiresAt) {
    const remaining = Math.floor((Date.parse(policy.expiresAt) - nowMs) / 1000);
    if (Number.isFinite(remaining)) ttl = Math.min(ttl, Math.max(0, remaining));
  }
  return Math.max(0, ttl);
}

function extractRequiredEffort(rules: readonly RoutingPreferenceRule[]): string | undefined {
  for (const rule of rules) {
    if (rule.action === 'require' && rule.effort) return rule.effort;
  }
  return undefined;
}

function rulesSatisfiedByModel(
  rules: readonly RoutingPreferenceRule[],
  candidate: {
    role: string;
    agent: string;
    provider: string;
    model: ReplyModel;
    rawModel: string;
    availableEfforts: readonly string[];
  },
): RoutingPreferenceRule | undefined {
  return rules.find(
    (rule) =>
      !preferenceRuleMatchesCandidate(rule, {
        role: candidate.role,
        agent: candidate.agent,
        provider: candidate.provider,
        model: candidate.model,
        rawModel: candidate.rawModel,
        availableEfforts: candidate.availableEfforts,
      }),
  );
}

/**
 * Pure deterministic model + effort routing resolver.
 * Precedence: explicit (this turn) > workspace (personal) > scoped (shared) > policy pack > neutral default.
 * Global hard `forbid` rules across all scopes can never be relaxed by any lower or shared rule.
 */
export function evaluateRoutingDecision(input: RoutingEngineInput): RoutingDecision {
  const nowMs = input.nowMs ?? Date.now();
  const ttlSeconds = input.quotaTtlSeconds ?? defaultQuotaTtlSeconds;
  const role = input.role?.trim() || 'work';
  const risk: RoutingRiskLevel = input.risk ?? 'medium';
  const needsImages = Boolean(input.needs?.includes('images'));
  const allowLongRun = input.budget?.allowLongRun ?? input.policy?.defaults?.allowLongRun ?? false;
  const explicit = input.explicit ?? {};
  const workspaceRules = input.workspacePreferences ?? [];
  const scopedRules = input.scopedPreferences ?? [];

  // Hard forbid rules apply globally across workspace and shared scopes.
  const allForbidRules = [...workspaceRules, ...scopedRules].filter((r) => r.action === 'forbid');
  // Strict precedence: personal workspace > shared scoped rules.
  const workspaceRequireRules = workspaceRules.filter(
    (r) => r.action === 'require' && ruleMatchesRole(r, role) && ruleHasAnyMatcher(r),
  );
  const scopedRequireRules = scopedRules.filter(
    (r) => r.action === 'require' && ruleMatchesRole(r, role) && ruleHasAnyMatcher(r),
  );
  const orderedPreferRules = [...workspaceRules, ...scopedRules].filter(
    (r) => r.action === 'prefer' && ruleMatchesRole(r, role) && ruleHasAnyMatcher(r),
  );
  const allCapRules = [...workspaceRules, ...scopedRules].filter(
    (r) => r.action === 'capEffort' && ruleMatchesRole(r, role) && Boolean(r.effort),
  );
  const rolePolicyEntries = [
    ...(input.policy?.roles[role] ?? []),
    ...(role !== 'general' ? (input.policy?.roles.general ?? []) : []),
  ];

  const defaultQuota: RoutingQuotaAssessment = input.quotaDevice
    ? {
        state: input.quotaDevice.status === 'ready' ? 'unknown' : input.quotaDevice.status,
        binding: 'none',
        exhausted: false,
      }
    : { state: 'unknown', binding: 'none', exhausted: false };

  const blocked = (
    reasonCode: string,
    blockedReason: string,
    quota: RoutingQuotaAssessment = defaultQuota,
  ): RoutingDecision => ({
    status: 'blocked',
    reasons: [reasonCode],
    quota: formatQuotaSummary(quota),
    revision: input.revisions,
    validForSeconds: 0,
    blockedReason,
  });

  if (input.channels.length === 0) {
    return blocked('no_available_channel', 'No authorized executable model catalog is available');
  }

  const filteredChannels = input.channels.filter((channel) => {
    if (explicit.agent && channel.agent !== explicit.agent) return false;
    if (
      explicit.provider &&
      normalizeRoutingProvider(channel.provider) !== normalizeRoutingProvider(explicit.provider)
    ) {
      return false;
    }
    return true;
  });

  if (filteredChannels.length === 0) {
    return blocked(
      'explicit_channel_unavailable',
      'Requested agent or provider is not available in the authorized catalog',
    );
  }

  const candidates: Candidate[] = [];
  let firstBlocked: { code: string; message: string; quota?: RoutingQuotaAssessment } | undefined;

  for (const channel of filteredChannels) {
    const provider = normalizeRoutingProvider(channel.provider);
    if (explicit.model && channel.catalog.controls?.model === false) {
      firstBlocked ??= {
        code: 'model_control_unavailable',
        message: `Model selection is managed natively for ${channel.agent}`,
      };
      continue;
    }

    const modelsToConsider: ReplyModel[] = explicit.model
      ? (() => {
          const found = findReplyModel(channel.catalog.models, explicit.model);
          if (!found) {
            firstBlocked ??= {
              code: 'unknown_model',
              message: `Model "${explicit.model}" is not present in ${channel.agent}/${provider} catalog`,
            };
            return [];
          }
          return [found];
        })()
      : [...channel.catalog.models];

    for (const model of modelsToConsider) {
      const forbidViolation = findForbidViolation(allForbidRules, {
        role,
        agent: channel.agent,
        provider,
        model,
        rawModel: explicit.model ?? model.id,
        effort: explicit.effort,
      });
      if (forbidViolation) {
        if (!firstBlocked || firstBlocked.code === 'requirement_not_met') {
          firstBlocked = { code: 'route_forbidden', message: forbidViolation.reason };
        }
        continue;
      }

      if (needsImages && model.acceptsImages === false) {
        firstBlocked ??= {
          code: 'image_unsupported',
          message: `Model ${model.id} does not support image inputs`,
        };
        continue;
      }

      const effortCap = resolveEffortCap(allCapRules, {
        role,
        agent: channel.agent,
        provider,
        model,
      });
      const effortCapsInfo = computeAllowedEfforts(model, channel.catalog, {
        role,
        allowLongRun,
        forbidRules: allForbidRules,
        effortCap,
        agent: channel.agent,
        provider,
      });

      // Workspace `require` rules always enforce hard eligibility first.
      const failedWorkspaceRequire = rulesSatisfiedByModel(workspaceRequireRules, {
        role,
        agent: channel.agent,
        provider,
        model,
        rawModel: explicit.model ?? model.id,
        availableEfforts: effortCapsInfo.availableIds,
      });
      if (failedWorkspaceRequire) {
        firstBlocked ??= {
          code: 'requirement_not_met',
          message: `Candidate does not satisfy ${failedWorkspaceRequire.scope} require rule`,
        };
        continue;
      }

      const failedScopedRequire = rulesSatisfiedByModel(scopedRequireRules, {
        role,
        agent: channel.agent,
        provider,
        model,
        rawModel: explicit.model ?? model.id,
        availableEfforts: effortCapsInfo.availableIds,
      });
      const satisfiesScopedRequire = failedScopedRequire === undefined;

      // When no workspace require rules exist, scoped require rules are hard constraints immediately.
      if (workspaceRequireRules.length === 0 && !satisfiesScopedRequire) {
        firstBlocked ??= {
          code: 'requirement_not_met',
          message: `Candidate does not satisfy ${failedScopedRequire.scope} require rule`,
        };
        continue;
      }

      const workspaceReqEffort = extractRequiredEffort(workspaceRequireRules);
      const scopedReqEffort = satisfiesScopedRequire
        ? extractRequiredEffort(scopedRequireRules)
        : undefined;
      const requiredEffort = workspaceReqEffort ?? scopedReqEffort;

      // P1-3: match `prefer` rules WITH effort capability awareness so `(model, effort)`
      // preferences boost both model ranking and effort selection simultaneously.
      const matchingPreferIndex = orderedPreferRules.findIndex((rule) =>
        preferenceRuleMatchesCandidate(rule, {
          role,
          agent: channel.agent,
          provider,
          model,
          rawModel: model.id,
          availableEfforts: effortCapsInfo.allowedIds,
        }),
      );
      const matchingPolicyIndex = rolePolicyEntries.findIndex((entry) =>
        policyEntryMatches(entry, channel, model, risk, needsImages),
      );
      const matchingPolicyEntry =
        matchingPolicyIndex >= 0 ? rolePolicyEntries[matchingPolicyIndex] : undefined;

      const preferredEfforts: string[] = [];
      for (const rule of orderedPreferRules) {
        if (
          rule.effort &&
          preferenceRuleMatchesCandidate(rule, {
            role,
            agent: channel.agent,
            provider,
            model,
            rawModel: model.id,
            availableEfforts: effortCapsInfo.allowedIds,
          })
        ) {
          preferredEfforts.push(rule.effort);
        }
      }
      if (
        input.rolePreset?.effort &&
        (!input.rolePreset.agent || input.rolePreset.agent === channel.agent) &&
        (!input.rolePreset.provider ||
          normalizeRoutingProvider(input.rolePreset.provider) === provider) &&
        (!input.rolePreset.model || routingModelMatchesId(model, input.rolePreset.model))
      ) {
        preferredEfforts.push(input.rolePreset.effort);
      }
      if (matchingPolicyEntry?.effort) preferredEfforts.push(matchingPolicyEntry.effort);

      const effortSelection = selectEffortForModel(model, channel.catalog, {
        role,
        risk,
        explicitEffort: explicit.effort,
        requiredEffort,
        preferredEfforts,
        effortCap,
        allowLongRun,
        forbidRules: allForbidRules,
        agent: channel.agent,
        provider,
      });
      if (!effortSelection.ok) {
        firstBlocked ??= { code: effortSelection.code, message: effortSelection.message };
        continue;
      }

      // Final verification of forbid and hard require with the resolved concrete effort.
      const effortForbid = findForbidViolation(allForbidRules, {
        role,
        agent: channel.agent,
        provider,
        model,
        rawModel: explicit.model ?? model.id,
        effort: effortSelection.effort,
      });
      if (effortForbid) {
        firstBlocked ??= { code: 'route_forbidden', message: effortForbid.reason };
        continue;
      }

      if (requiredEffort && effortSelection.effort !== requiredEffort) {
        firstBlocked ??= {
          code: 'requirement_not_met',
          message: `Resolved effort does not satisfy required effort "${requiredEffort}"`,
        };
        continue;
      }

      const quota = assessCandidateQuota(channel, model, input.quotaDevice, nowMs, ttlSeconds);
      if (quota.state === 'fresh' && quota.exhausted) {
        firstBlocked ??= {
          code: 'quota_exhausted',
          message: `Quota window is exhausted for ${channel.agent}/${provider}/${model.id}`,
          quota,
        };
        continue;
      }

      const weeklyReserveThreshold =
        input.budget?.weeklyReservePercent ??
        matchingPolicyEntry?.weeklyReservePercent ??
        input.policy?.defaults?.weeklyReservePercent;
      const budgetEligibility = classifyBudgetEligibility(quota, {
        requireFreshQuota: input.budget?.requireFreshQuota,
        weeklyReservePercent: weeklyReserveThreshold,
      });
      const belowWeeklyReserve = budgetEligibility === 'verified_below_reserve';

      const reasons: string[] = [];
      if (explicit.model || explicit.agent || explicit.provider) {
        pushUnique(reasons, 'explicit_constraint');
      }
      if (matchingPreferIndex >= 0) pushUnique(reasons, 'preference_matched');
      else if (matchingPolicyIndex >= 0) pushUnique(reasons, 'policy_matched');
      if (effortCap && !explicit.effort) pushUnique(reasons, 'effort_capped');
      if (needsImages) pushUnique(reasons, 'image_supported');
      if (quota.state === 'fresh') {
        if (belowWeeklyReserve) pushUnique(reasons, 'weekly_below_reserve');
        else if (weeklyReserveThreshold !== undefined && quota.weeklyRemainingPercent !== undefined)
          pushUnique(reasons, 'weekly_above_reserve');
        else pushUnique(reasons, 'quota_fresh');
      } else {
        pushUnique(reasons, `quota_${quota.state}`);
      }
      if (reasons.length === 0) pushUnique(reasons, `role_${role}_default`);

      const rolePresetMatch = Boolean(
        input.rolePreset &&
        (!input.rolePreset.agent || input.rolePreset.agent === channel.agent) &&
        (!input.rolePreset.provider ||
          normalizeRoutingProvider(input.rolePreset.provider) === provider) &&
        (!input.rolePreset.model || routingModelMatchesId(model, input.rolePreset.model)),
      );
      const inheritedMatch = Boolean(
        input.inherited &&
        (!input.inherited.agent || input.inherited.agent === channel.agent) &&
        (!input.inherited.provider ||
          normalizeRoutingProvider(input.inherited.provider) === provider) &&
        (!input.inherited.model || routingModelMatchesId(model, input.inherited.model)),
      );

      candidates.push({
        channel,
        model,
        effort: effortSelection.effort,
        quota,
        weeklyReserveThreshold,
        budgetEligibility,
        belowWeeklyReserve,
        satisfiesScopedRequire,
        preferenceRank: matchingPreferIndex >= 0 ? matchingPreferIndex : Number.MAX_SAFE_INTEGER,
        policyRank: matchingPolicyIndex >= 0 ? matchingPolicyIndex : Number.MAX_SAFE_INTEGER,
        rolePresetMatch,
        inheritedMatch,
        reasons,
      });
    }
  }

  if (candidates.length === 0) {
    return blocked(
      firstBlocked?.code ?? 'no_compatible_candidate',
      firstBlocked?.message ?? 'No candidate satisfies all routing constraints',
      firstBlocked?.quota ?? defaultQuota,
    );
  }

  // P0-2: if workspace + scoped require both exist, satisfy both when non-empty;
  // if mutually exclusive, personal workspace wins rather than emptying all candidates.
  let pool = candidates;
  if (workspaceRequireRules.length > 0 && scopedRequireRules.length > 0) {
    const both = candidates.filter((c) => c.satisfiesScopedRequire);
    if (both.length > 0) pool = both;
  }

  // P0-1: hard budget constraints strictly filter the eligible winner pool to `verified_ok`.
  const hasHardQuotaConstraint = Boolean(
    input.budget?.requireFreshQuota === true || input.budget?.weeklyReservePercent !== undefined,
  );
  if (hasHardQuotaConstraint) {
    const verifiedOk = pool.filter((c) => c.budgetEligibility === 'verified_ok');
    if (verifiedOk.length === 0) {
      const missing = pool.find((c) => c.budgetEligibility === 'missing_observation');
      if (missing) {
        const missingReason =
          missing.quota.state === 'fresh'
            ? 'quota_weekly_window_missing'
            : `quota_${missing.quota.state}`;
        return {
          status: 'needs_observation',
          observationNeeded: true,
          reasons: ['quota_observation_required', missingReason],
          quota: formatQuotaSummary(missing.quota),
          revision: input.revisions,
          validForSeconds: 0,
          observationHint:
            'Fresh verified quota observation covering required windows is needed before applying hard budget constraints.',
        };
      }
      const sample = pool[0]!;
      return blocked(
        'weekly_reserve_reached',
        `All eligible pools are at or below the ${sample.weeklyReserveThreshold}% weekly reserve`,
        sample.quota,
      );
    }
    pool = verifiedOk;
  }

  pool.sort((a, b) => {
    if (a.belowWeeklyReserve !== b.belowWeeklyReserve) return a.belowWeeklyReserve ? 1 : -1;
    if (a.preferenceRank !== b.preferenceRank) return a.preferenceRank - b.preferenceRank;
    if (a.rolePresetMatch !== b.rolePresetMatch) return a.rolePresetMatch ? -1 : 1;
    if (a.policyRank !== b.policyRank) return a.policyRank - b.policyRank;
    if (a.inheritedMatch !== b.inheritedMatch) return a.inheritedMatch ? -1 : 1;
    const aDefault = a.model.isDefault ? 0 : 1;
    const bDefault = b.model.isDefault ? 0 : 1;
    if (aDefault !== bDefault) return aDefault - bDefault;
    const aDefaultGw = a.channel.isDefaultGateway ? 0 : 1;
    const bDefaultGw = b.channel.isDefaultGateway ? 0 : 1;
    if (aDefaultGw !== bDefaultGw) return aDefaultGw - bDefaultGw;
    const aNative = normalizeRoutingProvider(a.channel.provider) === nativeProviderId ? 0 : 1;
    const bNative = normalizeRoutingProvider(b.channel.provider) === nativeProviderId ? 0 : 1;
    if (aNative !== bNative) return aNative - bNative;
    return (
      a.channel.agent.localeCompare(b.channel.agent) ||
      a.channel.provider.localeCompare(b.channel.provider) ||
      a.model.id.localeCompare(b.model.id)
    );
  });

  const winner = pool[0]!;
  const settings: ReplySettings = {
    provider: normalizeRoutingProvider(winner.channel.provider),
    model: winner.model.id,
    ...(winner.effort !== undefined && { effort: winner.effort }),
    ...(explicit.permissionMode && { permissionMode: explicit.permissionMode }),
  };

  return {
    status: 'recommended',
    agent: winner.channel.agent,
    settings,
    reasons: winner.reasons.slice(0, 3),
    quota: formatQuotaSummary(winner.quota),
    revision: input.revisions,
    validForSeconds: computeValiditySeconds(winner.quota, input.policy, nowMs),
  };
}
