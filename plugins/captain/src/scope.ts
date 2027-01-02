import { DEFAULT_CAPTAIN_SCOPE, type CaptainInstance, type CaptainScope } from './model.ts';
import { captainScopeSchema } from './schemas.ts';

export interface ParsedCaptainScopeResult {
  scope: CaptainScope;
  corrupted: boolean;
}

/** Fail-closed scope used whenever persisted scope JSON is corrupted. */
export const FAIL_CLOSED_CAPTAIN_SCOPE: CaptainScope = {
  kind: 'groups',
  groupIds: [],
  includeDescendants: false,
  excludeGroupIds: [],
  isolatedGroupIds: [],
  watchStandaloneSessions: false,
  excludeSessionIds: [],
};

function dedupe(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

export function normalizeCaptainScope(input?: Partial<CaptainScope>): CaptainScope {
  const kind = input?.kind === 'groups' ? 'groups' : 'all';
  const groupIds = kind === 'groups' ? dedupe(input?.groupIds) : undefined;
  return {
    kind,
    ...(groupIds !== undefined && { groupIds }),
    includeDescendants: input?.includeDescendants !== false,
    excludeGroupIds: dedupe(input?.excludeGroupIds),
    isolatedGroupIds: dedupe(input?.isolatedGroupIds),
    watchStandaloneSessions: input?.watchStandaloneSessions !== false,
    excludeSessionIds: dedupe(input?.excludeSessionIds),
  };
}

export function parseCaptainScopeJson(raw: string | null | undefined): ParsedCaptainScopeResult {
  if (!raw || !raw.trim()) {
    return { scope: { ...DEFAULT_CAPTAIN_SCOPE }, corrupted: false };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = captainScopeSchema.safeParse(parsed);
    if (!result.success) {
      return { scope: { ...FAIL_CLOSED_CAPTAIN_SCOPE }, corrupted: true };
    }
    return { scope: normalizeCaptainScope(result.data), corrupted: false };
  } catch {
    return { scope: { ...FAIL_CLOSED_CAPTAIN_SCOPE }, corrupted: true };
  }
}

export interface ScopeDecision {
  inScope: boolean;
  isolated: boolean;
  muted: boolean;
  visibleDownstream: boolean;
  visibleUpstream: boolean;
}

export function evaluateCaptainScope(
  scope: CaptainScope,
  matterId: string,
  ancestorIds: readonly string[] = [],
  corrupted = false,
): ScopeDecision {
  if (corrupted) {
    return {
      inScope: false,
      isolated: true,
      muted: true,
      visibleDownstream: false,
      visibleUpstream: false,
    };
  }
  const chain = scope.includeDescendants ? [matterId, ...ancestorIds] : [matterId];
  const isolatedSet = new Set(scope.isolatedGroupIds);
  const isolated = chain.some((id) => isolatedSet.has(id));
  if (isolated) {
    return {
      inScope: false,
      isolated: true,
      muted: true,
      visibleDownstream: false,
      visibleUpstream: false,
    };
  }

  let inScope = true;
  if (scope.kind === 'groups') {
    const allowed = new Set(scope.groupIds ?? []);
    inScope = chain.some((id) => allowed.has(id));
  }
  if (!inScope) {
    return {
      inScope: false,
      isolated: false,
      muted: false,
      visibleDownstream: false,
      visibleUpstream: false,
    };
  }

  const mutedSet = new Set(scope.excludeGroupIds);
  const muted = chain.some((id) => mutedSet.has(id));
  return {
    inScope: true,
    isolated: false,
    muted,
    visibleDownstream: true,
    visibleUpstream: !muted,
  };
}

/**
 * Deterministic single-owner convergence when multiple captains overlap:
 * 1. Explicit `groups` scope takes priority over catch-all `all` scope.
 * 2. Among ties, the owner's `defaultCaptainId` wins.
 * 3. Final tie-break: earliest `createdAt`, then `id`.
 */
export function selectCaptainForUpstream(
  captains: readonly CaptainInstance[],
  defaultCaptainId: string | undefined,
  matterId: string,
  ancestorIds: readonly string[] = [],
): CaptainInstance | undefined {
  const matched = captains
    .filter((c) => c.enabled && !c.scopeCorrupted)
    .filter(
      (c) => evaluateCaptainScope(c.scope, matterId, ancestorIds, c.scopeCorrupted).visibleUpstream,
    );

  if (matched.length <= 1) return matched[0];

  matched.sort((a, b) => {
    const aSpecific = a.scope.kind === 'groups' ? 1 : 0;
    const bSpecific = b.scope.kind === 'groups' ? 1 : 0;
    if (bSpecific !== aSpecific) return bSpecific - aSpecific;
    const aDefault = a.id === defaultCaptainId ? 1 : 0;
    const bDefault = b.id === defaultCaptainId ? 1 : 0;
    if (bDefault !== aDefault) return bDefault - aDefault;
    const cmp = a.createdAt.localeCompare(b.createdAt);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
  return matched[0];
}

export interface StandaloneScopeDecision {
  allowed: boolean;
  muted: boolean;
  reason?: 'corrupted' | 'groups_only' | 'standalone_disabled' | 'session_muted';
}

export function evaluateStandaloneSessionScope(
  scope: CaptainScope,
  sessionId: string,
  corrupted = false,
): StandaloneScopeDecision {
  if (corrupted) return { allowed: false, muted: true, reason: 'corrupted' };
  if (scope.kind !== 'all') return { allowed: false, muted: false, reason: 'groups_only' };
  if (scope.watchStandaloneSessions === false) {
    return { allowed: false, muted: false, reason: 'standalone_disabled' };
  }
  const mutedIds = scope.excludeSessionIds ?? [];
  if (mutedIds.includes(sessionId)) {
    return { allowed: false, muted: true, reason: 'session_muted' };
  }
  return { allowed: true, muted: false };
}

export function selectCaptainForStandalone(
  captains: readonly CaptainInstance[],
  defaultCaptainId: string | undefined,
  sessionId: string,
): CaptainInstance | undefined {
  const matched = captains
    .filter((c) => c.enabled && !c.scopeCorrupted)
    .filter((c) => evaluateStandaloneSessionScope(c.scope, sessionId, c.scopeCorrupted).allowed);

  if (matched.length <= 1) return matched[0];

  matched.sort((a, b) => {
    const aDefault = a.id === defaultCaptainId ? 1 : 0;
    const bDefault = b.id === defaultCaptainId ? 1 : 0;
    if (bDefault !== aDefault) return bDefault - aDefault;
    const cmp = a.createdAt.localeCompare(b.createdAt);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
  return matched[0];
}
