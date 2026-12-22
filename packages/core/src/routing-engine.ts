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
  formatQuotaSummary,
  normalizeRoutingProvider,
  routingModelMatchesId,
  type RoutingQuotaAssessment,
} from './routing-quota.ts';
import {
  findForbidViolation,
  policyEntryMatches,
  preferenceRuleMatchesCandidate,
  ruleHasAnyMatcher,
  ruleMatchesRole,
  selectEffortForModel,
} from './routing-rules.ts';

export interface RoutingCatalogChannel {
  deviceId: string;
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
  workspacePreferences?: readonly RoutingPreferenceRule[];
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
  belowWeeklyReserve: boolean;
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

/**
 * Pure deterministic model + effort routing resolver.
 * Never mutates state, never performs network I/O, never fabricates quota.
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
  const allForbidRules = [...workspaceRules, ...scopedRules].filter((r) => r.action === 'forbid');
  const activeRequireRules = [...scopedRules, ...workspaceRules].filter(
    (r) => r.action === 'require' && ruleMatchesRole(r, role) && ruleHasAnyMatcher(r),
  );
  const orderedPreferRules = [...scopedRules, ...workspaceRules].filter(
    (r) => r.action === 'prefer' && ruleMatchesRole(r, role) && ruleHasAnyMatcher(r),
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
        firstBlocked ??= { code: 'route_forbidden', message: forbidViolation.reason };
        continue;
      }

      const failedRequire = activeRequireRules.find(
        (rule) =>
          !preferenceRuleMatchesCandidate(rule, {
            role,
            agent: channel.agent,
            provider,
            model,
            rawModel: explicit.model ?? model.id,
            effort: explicit.effort ?? rule.effort,
          }),
      );
      if (failedRequire) {
        firstBlocked ??= {
          code: 'requirement_not_met',
          message: `Candidate does not satisfy ${failedRequire.scope} require rule`,
        };
        continue;
      }

      if (needsImages && model.acceptsImages === false) {
        firstBlocked ??= {
          code: 'image_unsupported',
          message: `Model ${model.id} does not support image inputs`,
        };
        continue;
      }

      const matchingPreferIndex = orderedPreferRules.findIndex((rule) =>
        preferenceRuleMatchesCandidate(rule, {
          role,
          agent: channel.agent,
          provider,
          model,
          rawModel: model.id,
        }),
      );
      const matchingPolicyIndex = rolePolicyEntries.findIndex((entry) =>
        policyEntryMatches(entry, channel, model, risk, needsImages),
      );
      const matchingPolicyEntry =
        matchingPolicyIndex >= 0 ? rolePolicyEntries[matchingPolicyIndex] : undefined;

      const preferredEfforts: string[] = [];
      for (const rule of [...activeRequireRules, ...orderedPreferRules]) {
        if (
          rule.effort &&
          preferenceRuleMatchesCandidate(rule, {
            role,
            agent: channel.agent,
            provider,
            model,
            rawModel: model.id,
            effort: rule.effort,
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
        preferredEfforts,
        allowLongRun,
        forbidRules: allForbidRules,
        agent: channel.agent,
        provider,
      });
      if (!effortSelection.ok) {
        firstBlocked ??= { code: effortSelection.code, message: effortSelection.message };
        continue;
      }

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
      const belowWeeklyReserve =
        quota.state === 'fresh' &&
        weeklyReserveThreshold !== undefined &&
        quota.weeklyRemainingPercent !== undefined &&
        quota.weeklyRemainingPercent <= weeklyReserveThreshold;

      const reasons: string[] = [];
      if (explicit.model || explicit.agent || explicit.provider) {
        pushUnique(reasons, 'explicit_constraint');
      }
      if (matchingPreferIndex >= 0) pushUnique(reasons, 'preference_matched');
      else if (matchingPolicyIndex >= 0) pushUnique(reasons, 'policy_matched');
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
        belowWeeklyReserve,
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

  const hasHardQuotaConstraint = Boolean(
    input.budget?.requireFreshQuota === true || input.budget?.weeklyReservePercent !== undefined,
  );
  if (hasHardQuotaConstraint) {
    const freshHealthy = candidates.filter(
      (c) => c.quota.state === 'fresh' && !c.belowWeeklyReserve,
    );
    if (freshHealthy.length === 0) {
      const unobserved = candidates.find((c) => c.quota.state !== 'fresh');
      if (unobserved) {
        return {
          status: 'needs_observation',
          reasons: ['quota_observation_required', `quota_${unobserved.quota.state}`],
          quota: formatQuotaSummary(unobserved.quota),
          revision: input.revisions,
          validForSeconds: 0,
          observationHint:
            'Quota state is not fresh/verified for a budget-gated decision. Inspect with `pier quota` or refresh explicitly via POST /api/plugins/usage/quota/refresh.',
        };
      }
      const sample = candidates[0]!;
      return blocked(
        'weekly_reserve_reached',
        `All eligible pools are at or below the ${sample.weeklyReserveThreshold}% weekly reserve`,
        sample.quota,
      );
    }
  }

  candidates.sort((a, b) => {
    if (a.belowWeeklyReserve !== b.belowWeeklyReserve) return a.belowWeeklyReserve ? 1 : -1;
    if (a.preferenceRank !== b.preferenceRank) return a.preferenceRank - b.preferenceRank;
    if (a.rolePresetMatch !== b.rolePresetMatch) return a.rolePresetMatch ? -1 : 1;
    if (a.policyRank !== b.policyRank) return a.policyRank - b.policyRank;
    if (a.inheritedMatch !== b.inheritedMatch) return a.inheritedMatch ? -1 : 1;
    const aDefault = a.model.isDefault ? 0 : 1;
    const bDefault = b.model.isDefault ? 0 : 1;
    if (aDefault !== bDefault) return aDefault - bDefault;
    const aNative = normalizeRoutingProvider(a.channel.provider) === nativeProviderId ? 0 : 1;
    const bNative = normalizeRoutingProvider(b.channel.provider) === nativeProviderId ? 0 : 1;
    if (aNative !== bNative) return aNative - bNative;
    return (
      a.channel.agent.localeCompare(b.channel.agent) ||
      a.channel.provider.localeCompare(b.channel.provider) ||
      a.model.id.localeCompare(b.model.id)
    );
  });

  const winner = candidates[0]!;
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
