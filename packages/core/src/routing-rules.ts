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
  if (rule.effort && rule.effort !== candidate.effort) return false;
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

export function selectEffortForModel(
  model: ReplyModel,
  catalog: ReplyModels,
  options: {
    role: string;
    risk: RoutingRiskLevel;
    explicitEffort?: string;
    preferredEfforts: readonly string[];
    allowLongRun: boolean;
    forbidRules: readonly RoutingPreferenceRule[];
    agent: string;
    provider: string;
  },
): { ok: true; effort?: string } | { ok: false; code: string; message: string } {
  const effortControlEnabled = catalog.controls?.effort !== false && model.efforts.length > 0;
  if (!effortControlEnabled) {
    if (options.explicitEffort) {
      return {
        ok: false,
        code: 'effort_unsupported',
        message: `Model ${model.id} does not support effort selection`,
      };
    }
    return { ok: true, effort: undefined };
  }
  const availableIds = model.efforts.map((entry) => entry.id);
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
    return { ok: true, effort: options.explicitEffort };
  }

  const allowedIds = availableIds.filter((effortId) => {
    if (isForbiddenEffort(effortId)) return false;
    const kind = model.effortKinds?.[effortId] ?? 'standard';
    if (!options.allowLongRun && kind !== 'standard') return false;
    return true;
  });
  if (allowedIds.length === 0) {
    return {
      ok: false,
      code: 'no_allowed_effort',
      message: `No allowed effort level remains for ${model.id}`,
    };
  }

  for (const preferred of options.preferredEfforts) {
    if (allowedIds.includes(preferred)) {
      return { ok: true, effort: preferred };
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
      return { ok: true, effort: candidateEffort };
    }
  }
  const safeStandard = allowedIds.find((id) => !highAutoAvoidEfforts.has(id));
  return { ok: true, effort: safeStandard ?? allowedIds[0] };
}
