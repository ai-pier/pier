import { z } from 'zod';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';

export const inboxSourceRoles = ['lead', 'member', 'standalone', 'any_non_child'] as const;
export type InboxSourceRole = (typeof inboxSourceRoles)[number];

export const inboxRuleSourceModes = ['leads', 'leads_and_extra', 'selected_sessions'] as const;
export type InboxRuleSourceMode = (typeof inboxRuleSourceModes)[number];

export const inboxRuleActions = ['triage', 'inbox_direct', 'filter_out'] as const;
export type InboxRuleAction = (typeof inboxRuleActions)[number];

export const DEFAULT_INBOX_RULE_ID = 'default-all-leads';
export const DEFAULT_RULE_COORDINATOR_ID = 'global';
export const DIRECT_TARGET_ROUTE_PREFIX = 'session:';

export function makeDirectTargetRouteId(sessionId: string): string {
  return `${DIRECT_TARGET_ROUTE_PREFIX}${sessionId}`;
}

export function parseDirectTargetSessionId(routeId: string | undefined): string | undefined {
  if (!routeId || !routeId.startsWith(DIRECT_TARGET_ROUTE_PREFIX)) return undefined;
  const sid = routeId.slice(DIRECT_TARGET_ROUTE_PREFIX.length).trim();
  return sid || undefined;
}

export interface InboxFilterRule {
  id: string;
  ownerId: string;
  name: string;
  enabled: boolean;
  priority: number;
  /** General session roles; when omitted on default rule, auto-selects 'lead' with topology or 'standalone' without topology. */
  sourceRoles?: InboxSourceRole[];
  /** Legacy compatibility source mode (still honored if sourceRoles is omitted). */
  sourceMode: InboxRuleSourceMode;
  agents?: string[];
  deviceIds?: string[];
  cwdPrefixes?: string[];
  includeSessionIds?: string[];
  groupIds?: string[];
  includeSubgroups?: boolean;
  excludeGroupIds?: string[];
  excludeSessionIds?: string[];
  /** Alias for includeSessionIds (retained for backward compatibility). */
  extraSessionIds?: string[];
  matchKeywords?: string[];
  ignoreKeywords?: string[];
  includeTurnFailed?: boolean;
  includeStandaloneWhenNoTopology?: boolean;
  action: InboxRuleAction;
  coordinatorId: string;
  /** Optional direct routing override: send matched batch straight to any target Pier session. */
  targetSessionId?: string;
  /** True when stored config_json was corrupted; rule is fail-closed (disabled) until repaired. */
  corrupted?: boolean;
  createdAt: string;
  updatedAt: string;
}

const stringListSchema = z
  .array(z.string().trim().min(1).max(256))
  .max(100)
  .transform((arr) => [...new Set(arr)]);

const roleListSchema = z
  .array(z.enum(inboxSourceRoles))
  .max(8)
  .transform((arr) => [...new Set(arr)]);

export const inboxFilterRuleCreateSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)
    .optional(),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(10_000).optional(),
  sourceRoles: roleListSchema.optional(),
  sourceMode: z.enum(inboxRuleSourceModes).optional(),
  agents: stringListSchema.optional(),
  deviceIds: stringListSchema.optional(),
  cwdPrefixes: stringListSchema.optional(),
  includeSessionIds: stringListSchema.optional(),
  groupIds: stringListSchema.optional(),
  includeSubgroups: z.boolean().optional(),
  excludeGroupIds: stringListSchema.optional(),
  excludeSessionIds: stringListSchema.optional(),
  extraSessionIds: stringListSchema.optional(),
  matchKeywords: stringListSchema.optional(),
  ignoreKeywords: stringListSchema.optional(),
  includeTurnFailed: z.boolean().optional(),
  includeStandaloneWhenNoTopology: z.boolean().optional(),
  action: z.enum(inboxRuleActions).optional(),
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  targetSessionId: z.string().trim().min(1).max(256).optional(),
});
export type InboxFilterRuleCreateInput = z.infer<typeof inboxFilterRuleCreateSchema>;

export const inboxFilterRulePatchSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(10_000).optional(),
  sourceRoles: roleListSchema.nullable().optional(),
  sourceMode: z.enum(inboxRuleSourceModes).optional(),
  agents: stringListSchema.nullable().optional(),
  deviceIds: stringListSchema.nullable().optional(),
  cwdPrefixes: stringListSchema.nullable().optional(),
  includeSessionIds: stringListSchema.nullable().optional(),
  groupIds: stringListSchema.nullable().optional(),
  includeSubgroups: z.boolean().optional(),
  excludeGroupIds: stringListSchema.nullable().optional(),
  excludeSessionIds: stringListSchema.nullable().optional(),
  extraSessionIds: stringListSchema.nullable().optional(),
  matchKeywords: stringListSchema.nullable().optional(),
  ignoreKeywords: stringListSchema.nullable().optional(),
  includeTurnFailed: z.boolean().optional(),
  includeStandaloneWhenNoTopology: z.boolean().optional(),
  action: z.enum(inboxRuleActions).optional(),
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  targetSessionId: z.string().trim().max(256).nullable().optional(),
});
export type InboxFilterRulePatch = z.infer<typeof inboxFilterRulePatchSchema>;

export const inboxRuleExplainRequestSchema = z.strictObject({
  sessionId: z.string().trim().min(1).max(256),
  sessionTitle: z.string().trim().max(240).optional(),
  eventType: z.enum(['turn.completed', 'turn.failed']).default('turn.completed'),
  text: z.string().max(16_384).default(''),
  agent: z.string().trim().max(64).optional(),
  deviceId: z.string().trim().max(128).optional(),
  cwd: z.string().trim().max(1024).optional(),
  groupId: z.string().trim().max(256).optional(),
  ancestorGroupIds: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
  role: z.enum(['lead', 'managed_child', 'member']).optional(),
  isManagedChild: z.boolean().optional(),
  archived: z.boolean().optional(),
});
export type InboxRuleExplainRequest = z.infer<typeof inboxRuleExplainRequestSchema>;

export interface InboxRuleCandidate {
  sessionId: string;
  sessionTitle: string;
  eventType: 'turn.completed' | 'turn.failed';
  text: string;
  agent?: string;
  deviceId?: string;
  cwd?: string;
  archived?: boolean;
  /** True if sessionId is ANY coordinator session or ANY rule's targetSessionId. */
  isCoordinatorSession?: boolean;
  topology?: SessionTopologyInfo;
  hasTopologyProvider?: boolean;
}

export interface InboxRuleEvaluation {
  matched: boolean;
  action: InboxRuleAction | 'drop';
  ruleId?: string;
  ruleName?: string;
  coordinatorId?: string;
  targetSessionId?: string;
  reason: string;
  matchedKeyword?: string;
  ignoredKeyword?: string;
}

export function createDefaultInboxRule(ownerId: string, nowIso: string): InboxFilterRule {
  return {
    id: DEFAULT_INBOX_RULE_ID,
    ownerId,
    name: '默认接收来源会话消息（有拓扑收主控，无拓扑收普通会话）',
    enabled: true,
    priority: 100,
    sourceMode: 'leads',
    includeSubgroups: true,
    includeTurnFailed: true,
    includeStandaloneWhenNoTopology: true,
    action: 'triage',
    coordinatorId: DEFAULT_RULE_COORDINATOR_ID,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function normalizePathPrefix(raw: string): string {
  const normalized = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || '/';
}

function matchesCwdPrefixes(
  prefixes: readonly string[] | undefined,
  cwd: string | undefined,
): boolean {
  if (!prefixes || prefixes.length === 0) return true;
  if (!cwd?.trim()) return false;
  const normCwd = normalizePathPrefix(cwd);
  for (const raw of prefixes) {
    const p = normalizePathPrefix(raw);
    if (p === '/') return true;
    if (normCwd === p || normCwd.startsWith(`${p}/`)) return true;
  }
  return false;
}

function matchesCaseInsensitiveList(
  allowed: readonly string[] | undefined,
  value: string | undefined,
): boolean {
  if (!allowed || allowed.length === 0) return true;
  if (!value?.trim()) return false;
  const lower = value.trim().toLowerCase();
  return allowed.some((a) => a.trim().toLowerCase() === lower);
}

function matchesGroupSet(
  targetGroups: readonly string[] | undefined,
  groupId: string | undefined,
  ancestorGroupIds: readonly string[] | undefined,
  includeSubgroups: boolean,
): boolean {
  if (!targetGroups || targetGroups.length === 0) return false;
  const set = new Set(targetGroups);
  if (groupId && set.has(groupId)) return true;
  if (includeSubgroups && ancestorGroupIds) {
    for (const anc of ancestorGroupIds) {
      if (set.has(anc)) return true;
    }
  }
  return false;
}

function findMatchingKeyword(
  keywords: readonly string[] | undefined,
  haystacks: readonly string[],
): string | undefined {
  if (!keywords || keywords.length === 0) return undefined;
  const lowerHaystacks = haystacks.map((s) => s.toLowerCase());
  for (const rawKw of keywords) {
    const kw = rawKw.trim();
    if (!kw) continue;
    const lowerKw = kw.toLowerCase();
    if (lowerHaystacks.some((h) => h.includes(lowerKw))) return kw;
  }
  return undefined;
}

function resolveSessionRole(
  topo: SessionTopologyInfo | undefined,
  hasTopology: boolean,
): 'lead' | 'member' | 'standalone' {
  if (!hasTopology || !topo) return 'standalone';
  if (topo.role === 'lead') return 'lead';
  if (topo.role === 'member') return 'member';
  return topo.groupId ? 'member' : 'standalone';
}

export type InboxRuleMetadataCandidate = Omit<InboxRuleCandidate, 'text' | 'sessionTitle'>;

function matchesRuleMetadata(
  rule: InboxFilterRule,
  candidate: InboxRuleMetadataCandidate,
  hasTopology: boolean,
  deviceKey: string,
): boolean {
  const topo = candidate.topology;
  if (candidate.eventType === 'turn.failed' && rule.includeTurnFailed === false) return false;
  if (rule.excludeSessionIds?.includes(candidate.sessionId)) return false;
  const includeSubgroups = rule.includeSubgroups !== false;
  if (
    matchesGroupSet(rule.excludeGroupIds, topo?.groupId, topo?.ancestorGroupIds, includeSubgroups)
  ) {
    return false;
  }
  if (!matchesRoleDimension(rule, candidate, hasTopology)) return false;
  if (!matchesCaseInsensitiveList(rule.agents, candidate.agent)) return false;
  if (!matchesCaseInsensitiveList(rule.deviceIds, deviceKey)) return false;
  if (!matchesCwdPrefixes(rule.cwdPrefixes, candidate.cwd)) return false;
  if (rule.groupIds && rule.groupIds.length > 0) {
    if (!matchesGroupSet(rule.groupIds, topo?.groupId, topo?.ancestorGroupIds, includeSubgroups)) {
      return false;
    }
  }
  return true;
}

/**
 * Pure metadata pre-check before reading session messages from disk.
 * Returns false only when NO enabled, non-corrupted rule can possibly match regardless of text.
 */
export function mayAnyInboxRuleMatchMetadata(
  rules: readonly InboxFilterRule[],
  candidate: InboxRuleMetadataCandidate,
): boolean {
  if (candidate.isCoordinatorSession || candidate.archived) return false;
  const topo = candidate.topology;
  if (topo?.isManagedChild || topo?.role === 'managed_child') return false;
  const hasTopology = candidate.hasTopologyProvider ?? Boolean(topo);
  const deviceKey = candidate.deviceId?.trim() || 'local';
  for (const rule of rules) {
    if (!rule.enabled || rule.corrupted) continue;
    if (matchesRuleMetadata(rule, candidate, hasTopology, deviceKey)) return true;
  }
  return false;
}

function matchesRoleDimension(
  rule: InboxFilterRule,
  candidate: Pick<InboxRuleCandidate, 'sessionId' | 'topology'>,
  hasTopology: boolean,
): boolean {
  const includedIds = new Set<string>([
    ...(rule.includeSessionIds ?? []),
    ...(rule.extraSessionIds ?? []),
  ]);
  const inIncluded = includedIds.has(candidate.sessionId);

  if (rule.sourceMode === 'selected_sessions') {
    return inIncluded;
  }
  if (
    includedIds.size > 0 &&
    (!rule.sourceRoles || rule.sourceRoles.length === 0) &&
    rule.sourceMode !== 'leads_and_extra'
  ) {
    return inIncluded;
  }
  if (inIncluded) return true;

  const role = resolveSessionRole(candidate.topology, hasTopology);

  if (rule.sourceRoles && rule.sourceRoles.length > 0) {
    if (rule.sourceRoles.includes('any_non_child')) return true;
    return rule.sourceRoles.includes(role);
  }

  // Default smart behavior when sourceRoles is unset:
  // With topology provider -> 'lead'; without topology provider -> 'standalone' (unless explicitly disabled).
  if (hasTopology) return role === 'lead';
  return rule.includeStandaloneWhenNoTopology !== false;
}

export function evaluateInboxRules(
  rules: readonly InboxFilterRule[],
  candidate: InboxRuleCandidate,
): InboxRuleEvaluation {
  if (candidate.isCoordinatorSession) {
    return { matched: false, action: 'drop', reason: 'target_session_self_excluded' };
  }
  if (candidate.archived) {
    return { matched: false, action: 'drop', reason: 'session_archived' };
  }
  const topo = candidate.topology;
  if (topo?.isManagedChild || topo?.role === 'managed_child') {
    return { matched: false, action: 'drop', reason: 'managed_child_excluded' };
  }

  const hasTopology = candidate.hasTopologyProvider ?? Boolean(topo);
  const deviceKey = candidate.deviceId?.trim() || 'local';
  const sorted = [...rules]
    .filter((r) => r.enabled && !r.corrupted)
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
      return a.id.localeCompare(b.id);
    });

  for (const rule of sorted) {
    if (!matchesRuleMetadata(rule, candidate, hasTopology, deviceKey)) continue;

    let matchedKeyword: string | undefined;
    if (rule.matchKeywords && rule.matchKeywords.length > 0) {
      matchedKeyword = findMatchingKeyword(rule.matchKeywords, [
        candidate.text,
        candidate.sessionTitle,
      ]);
      if (!matchedKeyword) continue;
    }

    const ignoredKeyword = findMatchingKeyword(rule.ignoreKeywords, [candidate.text]);
    if (ignoredKeyword) {
      return {
        matched: true,
        action: 'filter_out',
        ruleId: rule.id,
        ruleName: rule.name,
        coordinatorId: rule.coordinatorId || DEFAULT_RULE_COORDINATOR_ID,
        ...(rule.targetSessionId && { targetSessionId: rule.targetSessionId }),
        reason: `ignored_keyword:${ignoredKeyword}`,
        ...(matchedKeyword && { matchedKeyword }),
        ignoredKeyword,
      };
    }

    return {
      matched: true,
      action: rule.action,
      ruleId: rule.id,
      ruleName: rule.name,
      coordinatorId: rule.coordinatorId || DEFAULT_RULE_COORDINATOR_ID,
      ...(rule.targetSessionId && { targetSessionId: rule.targetSessionId }),
      reason: `rule_matched:${rule.name}`,
      ...(matchedKeyword && { matchedKeyword }),
    };
  }

  return {
    matched: false,
    action: 'drop',
    reason: 'no_rule_matched',
  };
}
