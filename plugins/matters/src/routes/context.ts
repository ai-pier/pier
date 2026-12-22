import type { DispatchPrompt } from '../prompts.ts';
import { PierError, type Agent, type PierMcpAccess } from '@ai-pier/core';
import {
  compareMatterTimestamps,
  computeMatterSessionIndexStatus,
  matchesMatterMember,
  type Matter,
  type MatterGrantSummary,
  type MatterRosterSummary,
  type MatterContextFilter,
  type CreateMatterInput,
  type MatterContextSnapshot,
  type MatterMemberSummary,
} from '../model.ts';
import type { PierPluginServerHost, PluginResourceAction } from '@ai-pier/core/runtime';
import type { RecursiveDelegationEngine } from '../engine.ts';
import type { MattersStoreLike } from '../store-types.ts';
import type { MatterStarterTemplate } from '../starter-templates.ts';
import { BUILTIN_STARTER_TEMPLATES } from '../starter-templates-data.ts';

function running(member: MatterMemberSummary) {
  return member.activity?.state === 'running' || member.activity?.state === 'waiting-approval';
}
function priority(member: MatterMemberSummary) {
  if (running(member)) return 0;
  if (member.workState === 'archived') return 6;
  if (member.workState === 'done') return member.indexStatus === 'stale' ? 4 : 5;
  return { stale: 1, unindexed: 2, fresh: 3 }[member.indexStatus];
}

function selectRoster(roster: MatterMemberSummary[], filters: MatterContextFilter) {
  const rosterSummary: MatterRosterSummary = {
    total: roster.length,
    returned: 0,
    active: 0,
    dirty: 0,
    fresh: 0,
    stale: 0,
    unindexed: 0,
    done: 0,
    archived: 0,
    running: 0,
  };
  for (const member of roster) {
    rosterSummary[member.workState]++;
    rosterSummary[member.indexStatus]++;
    if (member.dirty) rosterSummary.dirty++;
    if (running(member)) rosterSummary.running++;
  }
  const members = roster
    .sort(
      (a, b) =>
        priority(a) - priority(b) ||
        Number(b.role === 'coordinator') - Number(a.role === 'coordinator') ||
        compareMatterTimestamps(b.updatedAt ?? '', a.updatedAt ?? '') ||
        a.sessionId.localeCompare(b.sessionId),
    )
    .filter((m) => matchesMatterMember(m, filters));
  rosterSummary.returned = members.length;
  return { members, rosterSummary, ...(Object.keys(filters).length && { filters }) };
}

export function createMatterRouteContext(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  engine: RecursiveDelegationEngine,
  starterTemplates: readonly MatterStarterTemplate[] = BUILTIN_STARTER_TEMPLATES,
) {
  const matterGrants = new WeakMap<object, MatterGrantSummary>();

  async function canAccessMatter(
    req: unknown,
    action: PluginResourceAction,
    matter: Matter,
  ): Promise<boolean> {
    if (req && typeof req === 'object') {
      const grant = matterGrants.get(req);
      if (grant) {
        if (grant.matterId !== matter.id) return false;
        if (action === 'read') return true;
        if (action === 'write') return grant.mode === 'collaborate';
        return false;
      }
    }
    return host.authorizeResource(req, action, {
      type: 'matter',
      id: matter.id,
      ...(matter.ownerId !== undefined && { ownerId: matter.ownerId }),
      ...(matter.scopeKey !== undefined && { scopeKey: matter.scopeKey }),
    });
  }

  async function assertMatterAccess(
    req: unknown,
    action: PluginResourceAction,
    matter: Matter,
  ): Promise<void> {
    if (await canAccessMatter(req, action, matter)) return;
    if (req && typeof req === 'object' && matterGrants.has(req)) {
      throw new PierError('matter_grant_denied', '当前事项授权令牌无权执行此操作。', 403);
    }
    throw new PierError('matter_access_denied', '无权访问或操作此事项。', 403);
  }

  function assertNoMatterGrant(req: unknown): void {
    if (req && typeof req === 'object' && matterGrants.has(req)) {
      throw new PierError('matter_grant_denied', '当前事项授权令牌仅限访问指定事项。', 403);
    }
  }

  async function buildEffectiveMemoryForRequest(matterId: string, req?: unknown) {
    const memory = await store.effectiveMemory(matterId);
    if (!req) return memory;
    if (typeof req === 'object' && matterGrants.has(req)) {
      return { matterId: memory.matterId, ancestors: [], own: memory.own };
    }
    const principal = host.getRequestPrincipal(req);
    if (!principal || principal.role === 'admin') return memory;
    const visibleAncestors = [];
    for (const group of memory.ancestors) {
      const ancestor = await store.getMatter(group.matterId);
      if (ancestor && (await canAccessMatter(req, 'read', ancestor))) {
        visibleAncestors.push(group);
      }
    }
    return { matterId: memory.matterId, ancestors: visibleAncestors, own: memory.own };
  }

  async function buildMatterContext(
    matterId: string,
    focusSessionId?: string,
    filters: MatterContextFilter = {},
    req?: unknown,
  ): Promise<MatterContextSnapshot> {
    const catalog = await host.listSessions();
    const sessionsById = new Map(catalog.sessions.map((s) => [s.id, s]));
    const matter = await store.requireMatter(matterId);
    const allMatters = await store.listMatters({ includeArchived: true });
    const byMatterId = new Map(allMatters.map((m) => [m.id, m]));
    const readableMatterIds = new Set<string>([matterId]);
    if (req) {
      const isGrant = typeof req === 'object' && matterGrants.has(req);
      const principal = host.getRequestPrincipal(req);
      if (!isGrant && (!principal || principal.role === 'admin')) {
        for (const m of allMatters) readableMatterIds.add(m.id);
      } else if (!isGrant) {
        for (const m of allMatters) {
          if (m.id === matterId || (await canAccessMatter(req, 'read', m))) {
            readableMatterIds.add(m.id);
          }
        }
      }
    } else {
      for (const m of allMatters) readableMatterIds.add(m.id);
    }
    const ancestors = (await store.ancestorChain(matterId))
      .filter((a) => readableMatterIds.has(a.id))
      .map((a) => ({
        id: a.id,
        parentId: a.parentId,
        title: a.title,
        summary: a.summary,
      }));
    const allBindings = await store.listBindings();
    const allDelegations = await store.listDelegations();

    const rawScope = filters.includeDescendants
      ? await store.subtreeIds(matterId)
      : new Set([matterId]);
    const scope = new Set([...rawScope].filter((id) => readableMatterIds.has(id)));
    const titles = new Map(allMatters.map((m) => [m.id, m.title]));
    const directChildren = [];
    for (const child of allMatters) {
      if (child.parentId !== matterId || !readableMatterIds.has(child.id)) continue;
      const subtree = new Set(
        [...(await store.subtreeIds(child.id))].filter((id) => readableMatterIds.has(id)),
      );
      const subBindings = allBindings.filter((b) => subtree.has(b.matterId));
      const subDelegations = allDelegations.filter((d) => subtree.has(d.matterId));
      directChildren.push({
        id: child.id,
        parentId: child.parentId,
        title: child.title,
        summary: child.summary,
        status: child.status,
        memberCount: subBindings.length,
        coordinatorCount: subBindings.filter((b) => b.role === 'coordinator').length,
        activeDelegations: subDelegations.filter(
          (d) =>
            d.status === 'active' || d.status === 'reviewing' || d.status === 'waiting-approval',
        ).length,
        needsHumanCount: new Set(
          subDelegations
            .filter((d) => d.status === 'needs-human' || d.status === 'waiting-approval')
            .map((d) => d.childSessionId),
        ).size,
      });
    }

    const members: MatterMemberSummary[] = allBindings
      .filter((b) => scope.has(b.matterId))
      .map((b) => {
        const live = sessionsById.get(b.sessionId);
        return {
          matterId: b.matterId,
          matterTitle: titles.get(b.matterId),
          summary: b.summary,
          tags: b.tags,
          ...(b.receipt && { receipt: b.receipt }),
          lastDigest: b.lastDigest,
          workState: b.workState,
          indexedAt: b.indexedAt,
          indexedSessionUpdatedAt: b.indexedSessionUpdatedAt,
          ...computeMatterSessionIndexStatus({ ...b, sessionUpdatedAt: live?.updatedAt }),
          sessionId: b.sessionId,
          title: live?.title || b.sessionId,
          ...(live?.agent && { agent: live.agent }),
          ...(live?.device?.id && { deviceId: live.device.id }),
          ...(live?.device?.name && { deviceName: live.device.name }),
          ...(live?.cwd && { cwd: live.cwd }),
          ...(live?.activity && { activity: live.activity }),
          role: b.role,
          contextMode: b.contextMode,
          roleIntroduced:
            b.contextMode === 'collaborate' && b.introducedSignature === `${b.matterId}:${b.role}`,
          ...(live?.updatedAt && { updatedAt: live.updatedAt }),
        };
      });

    const delegations = allDelegations.filter((d) => d.matterId === matterId);
    const focusBinding = focusSessionId ? await store.getBinding(focusSessionId) : undefined;
    const focusAllowed =
      focusBinding &&
      readableMatterIds.has(focusBinding.matterId) &&
      byMatterId.has(focusBinding.matterId);

    return {
      matter,
      ancestors,
      children: directChildren,
      memory: await buildEffectiveMemoryForRequest(matterId, req),
      ...selectRoster(members, filters),
      delegations,
      ...(focusSessionId &&
        focusAllowed && {
          session: {
            sessionId: focusSessionId,
            role: focusBinding.role,
            contextMode: focusBinding.contextMode,
            supervisedBy: allDelegations.filter(
              (d) => d.childSessionId === focusSessionId && readableMatterIds.has(d.matterId),
            ),
            supervising: allDelegations.filter(
              (d) => d.supervisorSessionId === focusSessionId && readableMatterIds.has(d.matterId),
            ),
          },
        }),
    };
  }

  const supportsServerEscalationResolve =
    typeof host.captureSubject === 'function' && typeof host.requestAs === 'function';
  // Tracks each in-flight child resolve requestId's pre-send event sequence so late receipt
  // reconciliation never misclassifies historical pre-send idle state as post-send completion.
  const pendingClaimSeqBeforeSend = new Map<string, number>();

  async function resolveCreationOwner(req: unknown, input: CreateMatterInput) {
    const principal = host.getRequestPrincipal(req);
    if (input.parentId) {
      await assertMatterAccess(req, 'write', await store.requireMatter(input.parentId));
    }
    let ownerId = input.ownerId;
    if (principal?.role === 'user') {
      if (ownerId && ownerId.trim() !== principal.id) {
        throw new PierError('matter_access_denied', '不能代其他用户创建事项。', 403);
      }
      ownerId = principal.id;
    }

    return { ownerId, principal };
  }

  async function matterPermissionMode(matter: Matter) {
    if (matter.policy.defaultPermissionMode) return matter.policy.defaultPermissionMode;
    const ancestors = await store.ancestorChain(matter.id);
    return ancestors.findLast((a) => a.policy.defaultPermissionMode)?.policy.defaultPermissionMode;
  }

  async function permissionModesForInheritance(agent: Agent, deviceId?: string) {
    try {
      return await host.permissionModes(agent, deviceId);
    } catch (error) {
      if (
        error instanceof PierError &&
        (error.code === 'permissions_unavailable' || error.code === 'source_unavailable')
      )
        return [];
      throw error;
    }
  }

  async function resolvePierMcp(mode: PierMcpAccess | undefined, agent: Agent, deviceId?: string) {
    if (mode !== undefined) return mode;
    return (await host.creationCapabilities(agent, deviceId)).pierMcp ? 'read-write' : undefined;
  }
  return {
    host,
    store,
    engine,
    starterTemplates,
    matterGrants,
    // Only plugin-issued dispatches can claim ownership. Keep prompt snapshots out of the journal.
    dispatchPrompts: new WeakMap<object, DispatchPrompt>(),
    canAccessMatter,
    assertMatterAccess,
    assertNoMatterGrant,
    buildMatterContext,
    buildEffectiveMemoryForRequest,
    supportsServerEscalationResolve,
    pendingClaimSeqBeforeSend,
    resolveCreationOwner,
    matterPermissionMode,
    permissionModesForInheritance,
    resolvePierMcp,
  };
}
export type MatterRouteContext = ReturnType<typeof createMatterRouteContext>;
