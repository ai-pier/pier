import { z } from 'zod';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';

export const briefingCoordinatorScopeKinds = ['all', 'groups', 'standalone'] as const;
export type BriefingCoordinatorScopeKind = (typeof briefingCoordinatorScopeKinds)[number];

export interface BriefingCoordinatorScope {
  kind: BriefingCoordinatorScopeKind;
  groupIds?: string[];
  includeDescendants?: boolean;
}

export interface BriefingAvailableGroup {
  id: string;
  title: string;
  parentId?: string;
  ancestorGroupIds?: string[];
  sessionCount: number;
}

export const DEFAULT_COORDINATOR_SCOPE: BriefingCoordinatorScope = { kind: 'all' };

export const briefingCoordinatorScopeSchema = z
  .strictObject({
    kind: z.enum(briefingCoordinatorScopeKinds),
    groupIds: z.array(z.string().trim().min(1).max(256)).max(100).optional(),
    includeDescendants: z.boolean().optional(),
  })
  .transform((raw): BriefingCoordinatorScope => normalizeCoordinatorScope(raw));

export function normalizeCoordinatorScope(
  scope?: Partial<BriefingCoordinatorScope> | null,
): BriefingCoordinatorScope {
  const kind = scope?.kind;
  if (kind === 'standalone') {
    return { kind: 'standalone' };
  }
  if (kind === 'groups') {
    const deduped = [
      ...new Set(
        (scope?.groupIds ?? [])
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ];
    return {
      kind: 'groups',
      groupIds: deduped,
      includeDescendants: scope?.includeDescendants ?? true,
    };
  }
  return { kind: 'all' };
}

const FAIL_CLOSED_SCOPE: BriefingCoordinatorScope = {
  kind: 'groups',
  groupIds: [],
  includeDescendants: false,
};

export interface ParsedCoordinatorScopeResult {
  scope: BriefingCoordinatorScope;
  corrupted: boolean;
  parseError?: string;
}

/**
 * Parses persisted `scope_json` strictly:
 * - SQL `NULL` / `undefined` (legacy unset scope) defaults to `{ kind: 'all' }`.
 * - Any non-null string that is empty, malformed JSON, or fails strict Zod validation
 *   fails CLOSED to an empty group scope (`corrupted: true`) so restricted coordinators
 *   never silently widen to workspace-wide access.
 */
export function parseCoordinatorScopeJsonStrict(raw?: string | null): ParsedCoordinatorScopeResult {
  if (raw === null || raw === undefined) {
    return { scope: { kind: 'all' }, corrupted: false };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      scope: { ...FAIL_CLOSED_SCOPE, groupIds: [] },
      corrupted: true,
      parseError: 'empty_scope_json',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch (err) {
    return {
      scope: { ...FAIL_CLOSED_SCOPE, groupIds: [] },
      corrupted: true,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
  const validated = briefingCoordinatorScopeSchema.safeParse(parsed);
  if (!validated.success) {
    return {
      scope: { ...FAIL_CLOSED_SCOPE, groupIds: [] },
      corrupted: true,
      parseError: validated.error.issues.map((i) => i.message).join('; '),
    };
  }
  return { scope: validated.data, corrupted: false };
}

export function parseCoordinatorScopeJson(raw?: string | null): BriefingCoordinatorScope {
  return parseCoordinatorScopeJsonStrict(raw).scope;
}

export function matchesCoordinatorScope(
  scope: BriefingCoordinatorScope,
  target: { groupId?: string; ancestorGroupIds?: readonly string[] },
): boolean {
  if (scope.kind === 'all') return true;
  if (scope.kind === 'standalone') return !target.groupId;
  const targetGroups = scope.groupIds ?? [];
  if (targetGroups.length === 0) return false;
  const groupSet = new Set(targetGroups);
  if (target.groupId && groupSet.has(target.groupId)) return true;
  if (scope.includeDescendants !== false && target.ancestorGroupIds?.length) {
    return target.ancestorGroupIds.some((ancestorId) => groupSet.has(ancestorId));
  }
  return false;
}

/**
 * Derives selectable top-level and nested groups purely from the generic host
 * session topology map without referencing any specific grouping plugin.
 */
export function deriveAvailableGroups(
  topology: ReadonlyMap<string, SessionTopologyInfo>,
  visibleSessionIds?: ReadonlySet<string>,
): BriefingAvailableGroup[] {
  const byId = new Map<string, BriefingAvailableGroup>();
  for (const [sessionId, info] of topology.entries()) {
    if (visibleSessionIds && !visibleSessionIds.has(sessionId)) continue;
    if (!info.groupId) continue;
    const existing = byId.get(info.groupId);
    if (existing) {
      existing.sessionCount += 1;
      if (!existing.title && info.groupTitle) existing.title = info.groupTitle;
      if (!existing.ancestorGroupIds?.length && info.ancestorGroupIds?.length) {
        existing.ancestorGroupIds = [...info.ancestorGroupIds];
        existing.parentId = info.ancestorGroupIds[0];
      }
    } else {
      const ancestors = info.ancestorGroupIds?.length ? [...info.ancestorGroupIds] : undefined;
      byId.set(info.groupId, {
        id: info.groupId,
        title: info.groupTitle || info.groupId,
        ...(ancestors ? { parentId: ancestors[0], ancestorGroupIds: ancestors } : {}),
        sessionCount: 1,
      });
    }
  }
  return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title));
}

export function formatCoordinatorScopeLabel(
  scope: BriefingCoordinatorScope,
  isEn: boolean,
  groupTitleById?: ReadonlyMap<string, string>,
): string {
  if (scope.kind === 'all') {
    return isEn ? 'All Workspace' : '全部工作区';
  }
  if (scope.kind === 'standalone') {
    return isEn ? 'Standalone Only' : '仅独立会话';
  }
  const ids = scope.groupIds ?? [];
  if (ids.length === 0) {
    return isEn ? 'No groups selected' : '未选分组';
  }
  const labels = ids.slice(0, 2).map((id) => groupTitleById?.get(id) ?? id);
  const suffix = ids.length > 2 ? ` +${ids.length - 2}` : '';
  const descTag =
    scope.includeDescendants !== false ? (isEn ? ' (incl. sub)' : '（含子分组）') : '';
  return `${labels.join('、')}${suffix}${descTag}`;
}
