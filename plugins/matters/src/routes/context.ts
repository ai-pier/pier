import { randomUUID } from 'node:crypto';
import { collaborationPrompt, type DispatchPrompt } from '../prompts.ts';
import { isPilotCoordinator } from '../coordinator.ts';
import { emitMemoryInjected, memoryPointers } from '../events.ts';
import { PierError, type Agent, type PierMcpAccess, type Session } from '@ai-pier/core';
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
import { matchesGlobalMemoryAudience } from '../global-memory-model.ts';
import { computeMatterMemoryBudget } from '../memory-budget.ts';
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
    if (!req) {
      return { ...memory, budget: computeMatterMemoryBudget(memory) };
    }
    if (typeof req === 'object' && matterGrants.has(req)) {
      const scoped = { matterId: memory.matterId, global: [], ancestors: [], own: memory.own };
      return { ...scoped, budget: computeMatterMemoryBudget(scoped) };
    }
    const principal = host.getRequestPrincipal(req);
    if (!principal || principal.role === 'admin') {
      return { ...memory, budget: computeMatterMemoryBudget(memory) };
    }
    const visibleAncestors = [];
    for (const group of memory.ancestors) {
      const ancestor = await store.getMatter(group.matterId);
      if (ancestor && (await canAccessMatter(req, 'read', ancestor))) {
        visibleAncestors.push(group);
      }
    }
    const scoped = {
      matterId: memory.matterId,
      ...(memory.global !== undefined && { global: memory.global }),
      ancestors: visibleAncestors,
      own: memory.own,
    };
    return { ...scoped, budget: computeMatterMemoryBudget(scoped) };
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
    const multi = new Set(allBindings.filter((b) => b.focused === false).map((b) => b.sessionId));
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
        const live = multi.has(b.sessionId) ? undefined : sessionsById.get(b.sessionId);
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
    const focusBinding = focusSessionId
      ? await store.getBinding(focusSessionId, matterId)
      : undefined;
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
            ...(focusBinding.handedOverTo && { handedOverTo: focusBinding.handedOverTo }),
            supervisedBy: allDelegations.filter(
              (d) =>
                d.childSessionId === focusSessionId &&
                readableMatterIds.has(d.matterId) &&
                (!multi.has(focusSessionId) || d.matterId === matterId),
            ),
            supervising: allDelegations.filter(
              (d) =>
                d.supervisorSessionId === focusSessionId &&
                readableMatterIds.has(d.matterId) &&
                (!multi.has(focusSessionId) || d.matterId === matterId),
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

  async function sessionSupportsMcp(sessionId: string): Promise<boolean> {
    if (typeof host.creationCapabilities !== 'function') return false;
    const parts = sessionId.split('.');
    let agent = parts.length >= 3 ? parts[0] : undefined;
    let deviceId: string | undefined;
    try {
      const live = (await host.listSessions()).sessions.find((s) => s.id === sessionId);
      if (live?.agent) agent = live.agent;
      if (live?.device?.id) deviceId = live.device.id;
      if (!agent) return false;
      return Boolean((await host.creationCapabilities(agent, deviceId)).pierMcp);
    } catch {
      return false;
    }
  }

  async function buildCoordinatorPromotionInstruction(
    req: unknown,
    matter: Matter,
    sessionId: string,
    options: { addon?: string } = {},
  ): Promise<{ instruction?: string; markedIntroduced: boolean }> {
    if (matter.status !== 'active') return { markedIntroduced: false };
    const caller = host.getTrustedCallerSession?.(req) ?? host.getMcpCaller?.(req);
    const hasMcp = Boolean(caller) || (await sessionSupportsMcp(sessionId));
    const [rawAncestors, memory, experimental] = await Promise.all([
      store.ancestorChain(matter.id),
      buildEffectiveMemoryForRequest(matter.id, req),
      store.getExperimentalSettings(),
    ]);
    const principal = host.getRequestPrincipal(req);
    const visibleAncestors =
      !principal || principal.role === 'admin'
        ? rawAncestors
        : (
            await Promise.all(
              rawAncestors.map(async (ancestor) =>
                (await canAccessMatter(req, 'read', ancestor)) ? ancestor : undefined,
              ),
            )
          ).filter((ancestor): ancestor is Matter => Boolean(ancestor));
    const { memoryKeys, counts } = memoryPointers(memory);
    const globalMemoryKeys = (memory.global ?? [])
      .filter((entry) =>
        matchesGlobalMemoryAudience(entry.audience, {
          role: 'coordinator',
          contextMode: 'collaborate',
        }),
      )
      .map((entry) => entry.key);
    const briefCoordinator =
      experimental.enabled &&
      experimental.autoGroupEnabled &&
      isPilotCoordinator(await store.getCoordinator(sessionId));
    const instruction = collaborationPrompt(
      '你已升级为本事项主控，请立即按以下协议与角色要求推进（先查询事项上下文，再按分工原则统筹派发与验收）：',
      {
        matterId: matter.id,
        matterTitle: matter.title,
        ancestorTitles: visibleAncestors.map((a) => a.title),
        role: 'coordinator',
        memoryKeys,
        ...(globalMemoryKeys.length ? { globalMemoryKeys } : {}),
        coordinatorHintAddon: options.addon,
        hasMcp,
      },
      { experimental, briefCoordinator },
      false,
    );
    // Mark introduced immediately only when the caller IS the promoted session itself
    // (proven via MCP caller identity). External promotions (e.g. Web UI) must remain
    // unintroduced so the next message sent to the target session still delivers the
    // one-time <pier-matter> coordinator envelope.
    let markedIntroduced = false;
    if (caller?.sessionId === sessionId) {
      const targetSig = `${matter.id}:coordinator`;
      const prevIntro = await store.getIntroductionState(sessionId);
      const introReqId = caller.requestId ?? randomUUID();
      await store.markSessionIntroduced(sessionId, targetSig, introReqId);
      const latestGlobalRev = await store.getGlobalMemoryRevision();
      if (latestGlobalRev > 0) {
        await store.markSessionGlobalMemorySeen(
          sessionId,
          latestGlobalRev,
          introReqId,
          latestGlobalRev,
        );
      }
      if (prevIntro.signature !== targetSig && typeof host.emitPluginEvent === 'function') {
        emitMemoryInjected(host, sessionId, matter.id, 'coordinator', counts);
      }
      markedIntroduced = true;
    }
    return { instruction, markedIntroduced };
  }

  return {
    host,
    store,
    engine,
    starterTemplates,
    matterGrants,
    // Only plugin-issued dispatches can claim ownership. Keep prompt snapshots out of the journal.
    dispatchPrompts: new WeakMap<object, DispatchPrompt>(),
    pendingDispatches: new Set<{
      matterId: string;
      observed: boolean;
      matches: (session: Session) => boolean;
    }>(),
    canAccessMatter,
    assertMatterAccess,
    assertNoMatterGrant,
    buildMatterContext,
    buildEffectiveMemoryForRequest,
    buildCoordinatorPromotionInstruction,
    supportsServerEscalationResolve,
    pendingClaimSeqBeforeSend,
    resolveCreationOwner,
    matterPermissionMode,
    permissionModesForInheritance,
    resolvePierMcp,
  };
}
export type MatterRouteContext = ReturnType<typeof createMatterRouteContext>;
