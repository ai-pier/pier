import type { TrustDomain } from './providers.ts';
import type { ReplyModel, ReplyModels } from './replies.ts';
import type {
  RoutingPolicyRoleEntry,
  RoutingPreferenceRule,
  RoutingRiskLevel,
} from './routing-schema.ts';
import { normalizeRoutingProvider, routingModelMatchesId } from './routing-quota.ts';

export interface RoutingForbidViolation {
  rule: RoutingPreferenceRule;
  matchedField: string;
  reason: string;
}

const riskOrder: Record<RoutingRiskLevel, number> = { low: 0, medium: 1, high: 2 };
const highAutoAvoidEfforts = new Set(['xhigh', 'max', 'ultra', 'persistent']);

const effortIntensityRank: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8,
};

export function effortRank(effortId: string): number | undefined {
  return Object.hasOwn(effortIntensityRank, effortId) ? effortIntensityRank[effortId] : undefined;
}

export function isEffortWithinCap(effortId: string, capEffortId: string): boolean {
  if (effortId === capEffortId) return true;
  const rank = effortRank(effortId);
  const capRank = effortRank(capEffortId);
  if (rank === undefined || capRank === undefined) return false;
  return rank <= capRank;
}

export function ruleMatchesRole(rule: RoutingPreferenceRule, role?: string): boolean {
  if (!rule.role) return true;
  if (!role) return false;
  return rule.role === role;
}

export function ruleHasAnyMatcher(rule: RoutingPreferenceRule): boolean {
  return Boolean(rule.agent || rule.provider || rule.model || rule.effort);
}

/**
 * Check whether a concrete `(agent, provider, model, effort)` matches a rule.
 * Inspects both canonical `ReplyModel` (id + aliases) and raw model string so
 * aliases and default-gateway resolutions cannot bypass a `forbid` rule.
 */
export function preferenceRuleMatchesCandidate(
  rule: RoutingPreferenceRule,
  candidate: {
    role?: string;
    agent: string;
    provider: string;
    model?: ReplyModel;
    rawModel?: string;
    effort?: string;
    availableEfforts?: readonly string[];
    ignoreEffort?: boolean;
  },
): boolean {
  if (!ruleHasAnyMatcher(rule)) return false;
  if (!ruleMatchesRole(rule, candidate.role)) return false;
  if (rule.agent && rule.agent !== candidate.agent) return false;
  if (
    rule.provider &&
    normalizeRoutingProvider(rule.provider) !== normalizeRoutingProvider(candidate.provider)
  ) {
    return false;
  }
  if (rule.model) {
    const matchedCanonical = candidate.model
      ? routingModelMatchesId(candidate.model, rule.model)
      : false;
    const matchedRaw = candidate.rawModel ? candidate.rawModel === rule.model : false;
    if (!matchedCanonical && !matchedRaw) return false;
  }
  if (!candidate.ignoreEffort && rule.effort) {
    if (candidate.effort !== undefined) {
      if (rule.effort !== candidate.effort) return false;
    } else if (candidate.availableEfforts) {
      if (!candidate.availableEfforts.includes(rule.effort)) return false;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Evaluate all hard `forbid` rules against a fully resolved dispatch target.
 * Used both during recommendation filtering and as the final pre-dispatch gate.
 */
export function findForbidViolation(
  rules: readonly RoutingPreferenceRule[],
  candidate: {
    role?: string;
    agent: string;
    provider?: string;
    model?: ReplyModel;
    rawModel?: string;
    effort?: string;
  },
): RoutingForbidViolation | undefined {
  const provider = normalizeRoutingProvider(candidate.provider);
  for (const rule of rules) {
    if (rule.action !== 'forbid') continue;
    if (preferenceRuleMatchesCandidate(rule, { ...candidate, provider })) {
      const parts = [
        rule.agent ? `agent=${rule.agent}` : undefined,
        rule.provider ? `provider=${rule.provider}` : undefined,
        rule.model ? `model=${rule.model}` : undefined,
        rule.effort ? `effort=${rule.effort}` : undefined,
      ].filter((part): part is string => Boolean(part));
      return {
        rule,
        matchedField: parts.join(','),
        reason: `Blocked by ${rule.scope} forbid rule (${parts.join(', ')})${rule.note ? `: ${rule.note}` : ''}`,
      };
    }
  }
  return undefined;
}

/**
 * Resolve the strictest applicable `capEffort` ceiling for a candidate model.
 * Rules are checked against `(role, agent, provider, model)` ignoring `rule.effort`
 * because `rule.effort` carries the ceiling value itself.
 */
export function resolveEffortCap(
  capRules: readonly RoutingPreferenceRule[],
  candidate: {
    role?: string;
    agent: string;
    provider: string;
    model: ReplyModel;
  },
): string | undefined {
  let strictest: string | undefined;
  let strictestRank = Number.POSITIVE_INFINITY;
  for (const rule of capRules) {
    if (rule.action !== 'capEffort' || !rule.effort) continue;
    if (
      !preferenceRuleMatchesCandidate(rule, {
        role: candidate.role,
        agent: candidate.agent,
        provider: candidate.provider,
        model: candidate.model,
        rawModel: candidate.model.id,
        ignoreEffort: true,
      })
    ) {
      continue;
    }
    const rank = effortRank(rule.effort);
    if (strictest === undefined) {
      strictest = rule.effort;
      strictestRank = rank ?? Number.POSITIVE_INFINITY;
    } else if (rank !== undefined && rank < strictestRank) {
      strictest = rule.effort;
      strictestRank = rank;
    }
  }
  return strictest;
}

export function policyEntryMatches(
  entry: RoutingPolicyRoleEntry,
  channel: { agent: string; provider: string },
  model: ReplyModel,
  risk: RoutingRiskLevel,
  needsImages: boolean,
): boolean {
  if (entry.agent !== channel.agent) return false;
  if (
    entry.provider &&
    normalizeRoutingProvider(entry.provider) !== normalizeRoutingProvider(channel.provider)
  ) {
    return false;
  }
  if (entry.model && !routingModelMatchesId(model, entry.model)) return false;
  if (entry.minRisk && riskOrder[risk] < riskOrder[entry.minRisk]) return false;
  if (entry.maxRisk && riskOrder[risk] > riskOrder[entry.maxRisk]) return false;
  if (entry.requiresImages && model.acceptsImages === false) return false;
  if (needsImages && model.acceptsImages === false) return false;
  return true;
}

export function computeAllowedEfforts(
  model: ReplyModel,
  catalog: ReplyModels,
  options: {
    role: string;
    allowLongRun: boolean;
    forbidRules: readonly RoutingPreferenceRule[];
    effortCap?: string;
    agent: string;
    provider: string;
  },
): {
  controlEnabled: boolean;
  availableIds: string[];
  longRunAllowedIds: string[];
  allowedIds: string[];
} {
  const controlEnabled = catalog.controls?.effort !== false && model.efforts.length > 0;
  if (!controlEnabled) {
    return { controlEnabled: false, availableIds: [], longRunAllowedIds: [], allowedIds: [] };
  }
  const availableIds = model.efforts.map((entry) => entry.id);
  const longRunAllowedIds = availableIds.filter((effortId) => {
    const kind = model.effortKinds?.[effortId] ?? 'standard';
    return options.allowLongRun || kind === 'standard';
  });
  const allowedIds = longRunAllowedIds.filter((effortId) => {
    if (
      findForbidViolation(options.forbidRules, {
        role: options.role,
        agent: options.agent,
        provider: options.provider,
        model,
        rawModel: model.id,
        effort: effortId,
      })
    ) {
      return false;
    }
    if (options.effortCap && !isEffortWithinCap(effortId, options.effortCap)) return false;
    return true;
  });
  return { controlEnabled: true, availableIds, longRunAllowedIds, allowedIds };
}

export function selectEffortForModel(
  model: ReplyModel,
  catalog: ReplyModels,
  options: {
    role: string;
    risk: RoutingRiskLevel;
    explicitEffort?: string;
    requiredEffort?: string;
    preferredEfforts: readonly string[];
    effortCap?: string;
    allowLongRun: boolean;
    forbidRules: readonly RoutingPreferenceRule[];
    agent: string;
    provider: string;
  },
):
  | { ok: true; effort?: string; allowedIds: string[] }
  | { ok: false; code: string; message: string } {
  const { controlEnabled, availableIds, longRunAllowedIds, allowedIds } = computeAllowedEfforts(
    model,
    catalog,
    {
      role: options.role,
      allowLongRun: options.allowLongRun,
      forbidRules: options.forbidRules,
      effortCap: options.effortCap,
      agent: options.agent,
      provider: options.provider,
    },
  );

  if (!controlEnabled) {
    if (options.explicitEffort) {
      return {
        ok: false,
        code: 'effort_unsupported',
        message: `Model ${model.id} does not support effort selection`,
      };
    }
    if (options.requiredEffort) {
      return {
        ok: false,
        code: 'requirement_not_met',
        message: `Model ${model.id} does not support required effort "${options.requiredEffort}"`,
      };
    }
    return { ok: true, effort: undefined, allowedIds: [] };
  }

  const isForbiddenEffort = (effortId: string) =>
    Boolean(
      findForbidViolation(options.forbidRules, {
        role: options.role,
        agent: options.agent,
        provider: options.provider,
        model,
        rawModel: model.id,
        effort: effortId,
      }),
    );

  // Explicit effort from caller wins over soft preferences/caps, but still respects catalog & forbid.
  if (options.explicitEffort) {
    if (!availableIds.includes(options.explicitEffort)) {
      return {
        ok: false,
        code: 'effort_invalid',
        message: `Effort "${options.explicitEffort}" is not supported by ${model.id}`,
      };
    }
    if (isForbiddenEffort(options.explicitEffort)) {
      return {
        ok: false,
        code: 'route_forbidden',
        message: `Effort "${options.explicitEffort}" on ${model.id} is forbidden by preference rule`,
      };
    }
    if (options.requiredEffort && options.explicitEffort !== options.requiredEffort) {
      return {
        ok: false,
        code: 'requirement_not_met',
        message: `Explicit effort "${options.explicitEffort}" conflicts with required effort "${options.requiredEffort}"`,
      };
    }
    return { ok: true, effort: options.explicitEffort, allowedIds };
  }

  // Hard `require` effort locks the candidate to that exact effort (or disqualifies the candidate),
  // enforcing the same `allowLongRun` gate, forbid rules, and effort cap as normal selection.
  if (options.requiredEffort) {
    if (!availableIds.includes(options.requiredEffort)) {
      return {
        ok: false,
        code: 'requirement_not_met',
        message: `Model ${model.id} does not support required effort "${options.requiredEffort}"`,
      };
    }
    if (!longRunAllowedIds.includes(options.requiredEffort)) {
      return {
        ok: false,
        code: 'requirement_not_met',
        message: `Required effort "${options.requiredEffort}" on ${model.id} requires allowLongRun`,
      };
    }
    if (isForbiddenEffort(options.requiredEffort)) {
      return {
        ok: false,
        code: 'route_forbidden',
        message: `Required effort "${options.requiredEffort}" on ${model.id} is forbidden`,
      };
    }
    if (options.effortCap && !isEffortWithinCap(options.requiredEffort, options.effortCap)) {
      return {
        ok: false,
        code: 'effort_capped',
        message: `Required effort "${options.requiredEffort}" exceeds capEffort "${options.effortCap}"`,
      };
    }
    return { ok: true, effort: options.requiredEffort, allowedIds };
  }

  if (allowedIds.length === 0) {
    return {
      ok: false,
      code: options.effortCap ? 'effort_capped' : 'no_allowed_effort',
      message: options.effortCap
        ? `No effort level for ${model.id} fits within capEffort "${options.effortCap}"`
        : `No allowed effort level remains for ${model.id}`,
    };
  }

  for (const preferred of options.preferredEfforts) {
    if (allowedIds.includes(preferred)) {
      return { ok: true, effort: preferred, allowedIds };
    }
  }

  const desiredOrder: string[] = [];
  if (options.role === 'fast' || options.role === 'triage') {
    desiredOrder.push('low', 'medium');
  } else if (
    options.risk === 'high' &&
    ['review', 'plan', 'architecture', 'debug'].includes(options.role)
  ) {
    desiredOrder.push('high', 'medium');
  } else if (options.risk === 'low') {
    desiredOrder.push('medium', 'low');
  } else if (options.risk === 'high') {
    desiredOrder.push('high', 'medium');
  } else {
    desiredOrder.push('medium');
    if (model.defaultEffort && !highAutoAvoidEfforts.has(model.defaultEffort)) {
      desiredOrder.push(model.defaultEffort);
    }
    desiredOrder.push('high', 'low');
  }
  if (model.defaultEffort && !highAutoAvoidEfforts.has(model.defaultEffort)) {
    desiredOrder.push(model.defaultEffort);
  }
  for (const candidateEffort of desiredOrder) {
    if (allowedIds.includes(candidateEffort)) {
      return { ok: true, effort: candidateEffort, allowedIds };
    }
  }
  const safeStandard = allowedIds.find((id) => !highAutoAvoidEfforts.has(id));
  if (safeStandard) return { ok: true, effort: safeStandard, allowedIds };
  // Never silently auto-select `xhigh`/`max`/`ultra`/`persistent` when no lower effort exists unless explicitly requested.
  return {
    ok: false,
    code: 'no_standard_effort',
    message: `Model ${model.id} exposes only high-cost effort tiers requiring explicit selection`,
  };
}

export function filterRoutingChannelsByScope<
  T extends { agent: string; provider: string; trustDomain?: TrustDomain },
>(
  channels: readonly T[],
  explicit: { agent?: string; provider?: string },
  allowedTrustDomains?: readonly TrustDomain[],
):
  | { ok: true; channels: T[] }
  | {
      ok: false;
      code: 'explicit_channel_unavailable' | 'trust_domain_unavailable';
      message: string;
    } {
  const byExplicit = channels.filter((channel) => {
    if (explicit.agent && channel.agent !== explicit.agent) return false;
    if (
      explicit.provider &&
      normalizeRoutingProvider(channel.provider) !== normalizeRoutingProvider(explicit.provider)
    ) {
      return false;
    }
    return true;
  });
  if (byExplicit.length === 0) {
    return {
      ok: false,
      code: 'explicit_channel_unavailable',
      message: 'Requested agent or provider is not available in the authorized catalog',
    };
  }
  if (!allowedTrustDomains) {
    return { ok: true, channels: byExplicit };
  }
  const allowSet = new Set(allowedTrustDomains);
  const byTrust = byExplicit.filter(
    (channel) => channel.trustDomain !== undefined && allowSet.has(channel.trustDomain),
  );
  if (byTrust.length === 0) {
    return {
      ok: false,
      code: 'trust_domain_unavailable',
      message: 'No authorized channel matches the required trust domain boundary',
    };
  }
  return { ok: true, channels: byTrust };
}
