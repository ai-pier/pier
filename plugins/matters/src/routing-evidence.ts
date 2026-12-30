import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { Matter } from './model.ts';
import { isSessionGroupProtected } from './session-protection.ts';
import type { MattersStoreLike } from './store-types.ts';

export type RoutingCandidateStatus = 'idle' | 'running' | 'waiting' | 'unavailable' | 'ambiguous';

export interface RoutingActiveSessionState {
  sessionId: string;
  state: 'running' | 'waiting-approval' | 'waiting-input';
}

export interface MatterRoutingCandidate {
  matterId: string;
  title: string;
  summary: string;
  activeCoordinatorSessionId: string | null;
  coordinatorCount: number;
  status: RoutingCandidateStatus;
  duplicateInProgress: boolean;
  activeSessionStates: RoutingActiveSessionState[];
}

export interface MatterRoutingEvidenceQuery {
  query?: string;
  cwd?: string;
  matterIds?: readonly string[];
  scopeKind?: 'all' | 'groups';
  scopeGroupIds?: readonly string[];
  includeDescendants?: boolean;
  isolatedGroupIds?: readonly string[];
  limit?: number;
}

export interface MatterRoutingEvidenceResponse {
  candidates: MatterRoutingCandidate[];
}

const ACTIVE_DUPLICATE_STATES = new Set<string>(['running', 'waiting-approval', 'waiting-input']);

function singleLineSummary(raw: string | undefined, maxChars = 140): string {
  if (!raw) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const firstSentence = collapsed.split(/(?<=[。！？.!?])\s+/u)[0] ?? collapsed;
  return firstSentence.length > maxChars
    ? firstSentence.slice(0, maxChars - 1) + '…'
    : firstSentence;
}

function clampTitle(raw: string, maxChars = 80): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars - 1) + '…' : collapsed;
}

function collectAncestorIds(matter: Matter, byId: ReadonlyMap<string, Matter>): Set<string> {
  const ancestors = new Set<string>();
  let current = matter.parentId;
  const guard = new Set<string>([matter.id]);
  while (current && !guard.has(current)) {
    guard.add(current);
    ancestors.add(current);
    current = byId.get(current)?.parentId ?? null;
  }
  return ancestors;
}

function matchesQueryScore(matter: Matter, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const title = matter.title.toLowerCase();
  const summary = (matter.summary ?? '').toLowerCase();
  if (title === q) return 100;
  if (title.includes(q)) return 80;
  if (summary.includes(q)) return 60;
  const tokens = q.split(/[\s,，。；;、/|]+/u).filter((t) => t.length >= 2);
  if (!tokens.length) return 0;
  let score = 0;
  for (const token of tokens) {
    if (title.includes(token)) score += 30;
    else if (summary.includes(token)) score += 15;
  }
  return score;
}

function coordinatorActivityStatus(session: Session): RoutingCandidateStatus {
  const state = session.activity.state;
  if (state === 'running') return 'running';
  if (state === 'waiting-approval' || state === 'waiting-input') return 'waiting';
  return 'idle';
}

export async function collectMatterRoutingEvidence(params: {
  host: PierPluginServerHost;
  store: MattersStoreLike;
  req: unknown;
  canAccessMatter: (req: unknown, action: 'read' | 'write', matter: Matter) => Promise<boolean>;
  query: MatterRoutingEvidenceQuery;
}): Promise<MatterRoutingEvidenceResponse> {
  const { host, store, req, canAccessMatter, query } = params;
  const targetMatterIds = query.matterIds?.length
    ? new Set(query.matterIds.map((id) => id.trim()).filter(Boolean))
    : undefined;
  const requestedLimit = query.limit ?? (targetMatterIds ? targetMatterIds.size : 8);
  const limit = Math.max(1, Math.min(20, requestedLimit));
  const includeDescendants = query.includeDescendants !== false;
  const scopeKind = query.scopeKind ?? 'all';
  const scopeSet = new Set(query.scopeGroupIds ?? []);
  const isolatedSet = new Set(query.isolatedGroupIds ?? []);

  // 1. Load matters for ancestor resolution, then filter strictly in order:
  //    explicit target IDs (if specified) -> subject auth -> active -> allowed scope -> isolated exclusion -> match -> coordinator validity -> duplicate -> truncate.
  const allMatters = await store.listMatters({ includeArchived: true });
  const byId = new Map(allMatters.map((m) => [m.id, m]));

  const eligibleMatters: Matter[] = [];
  for (const matter of allMatters) {
    if (targetMatterIds && !targetMatterIds.has(matter.id)) continue;
    // (1) Subject authorization
    if (!(await canAccessMatter(req, 'read', matter))) continue;
    // (2) Active matters only
    if (matter.status !== 'active') continue;
    const ancestors = collectAncestorIds(matter, byId);
    // (3) Allowed scope
    if (scopeKind === 'groups') {
      const inScope =
        scopeSet.has(matter.id) ||
        (includeDescendants && [...ancestors].some((id) => scopeSet.has(id)));
      if (!inScope) continue;
    }
    // (4) Isolated exclusion (must happen BEFORE matching, counting, or truncation)
    const isIsolated =
      isolatedSet.has(matter.id) ||
      (includeDescendants && [...ancestors].some((id) => isolatedSet.has(id)));
    if (isIsolated) continue;
    eligibleMatters.push(matter);
  }

  // (5) Project root & text matching
  const rootMatchedIds = new Set<string>();
  if (query.cwd?.trim()) {
    try {
      const resolvedCwd = await realpath(query.cwd.trim());
      host.authorizeDirectory?.(resolvedCwd);
      const rootKey = `dir:${createHash('sha256').update(resolvedCwd).digest('hex').slice(0, 24)}`;
      const bindings = await store.listRootBindingsByRootKey(rootKey);
      for (const b of bindings) rootMatchedIds.add(b.matter.id);
    } catch {
      // Non-accessible or non-existent cwd simply yields no root boost.
    }
  }

  const trimmedQuery = query.query?.trim() ?? '';
  const scored: Array<{ matter: Matter; score: number }> = [];
  for (const matter of eligibleMatters) {
    const textScore = matchesQueryScore(matter, trimmedQuery);
    const rootBoost = rootMatchedIds.has(matter.id) ? 25 : 0;
    if (trimmedQuery && textScore === 0 && rootBoost === 0) continue;
    scored.push({ matter, score: textScore + rootBoost });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.matter.updatedAt.localeCompare(a.matter.updatedAt);
  });

  // (6) Coordinator validity & (7) Duplicate-in-progress evidence
  const liveSessions = (await host.listSessionsForRequest(req)).sessions;
  const liveById = new Map(liveSessions.map((s) => [s.id, s]));

  const candidates: MatterRoutingCandidate[] = [];
  for (const { matter } of scored) {
    if (candidates.length >= limit) break;
    const members = await store.listIntakeMembers(matter.id);
    const validCoordinators: Session[] = [];
    const activeSessionStates: RoutingActiveSessionState[] = [];

    for (const member of members) {
      if (member.workState !== 'active') continue;
      const session = liveById.get(member.sessionId);
      if (!session || session.visibility === 'hidden' || session.device?.online === false) continue;
      if (await isSessionGroupProtected(host, member.sessionId)) continue;

      if (member.role === 'coordinator') {
        validCoordinators.push(session);
      }
      if (ACTIVE_DUPLICATE_STATES.has(session.activity.state)) {
        activeSessionStates.push({
          sessionId: session.id,
          state: session.activity.state as RoutingActiveSessionState['state'],
        });
      }
    }

    let activeCoordinatorSessionId: string | null = null;
    let status: RoutingCandidateStatus = 'unavailable';
    if (validCoordinators.length === 1) {
      activeCoordinatorSessionId = validCoordinators[0]!.id;
      status = coordinatorActivityStatus(validCoordinators[0]!);
    } else if (validCoordinators.length > 1) {
      // Never pick array[0] silently when multiple valid coordinators exist.
      activeCoordinatorSessionId = null;
      status = 'ambiguous';
    }

    candidates.push({
      matterId: matter.id,
      title: clampTitle(matter.title),
      summary: singleLineSummary(matter.summary),
      activeCoordinatorSessionId,
      coordinatorCount: validCoordinators.length,
      status,
      duplicateInProgress: activeSessionStates.length > 0,
      activeSessionStates: activeSessionStates.slice(0, 4),
    });
  }

  return { candidates };
}
