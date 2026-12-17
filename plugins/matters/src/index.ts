import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { registerCli } from './cli.ts';
import { matterTools } from './tools.ts';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PierError,
  agentIdPattern,
  pierMcpAccessModes,
  providerIdPattern,
  resolveInheritedPermissionMode,
  type Agent,
  type AttentionItem,
  type Detail,
  type Operation,
  type PermissionMode,
  type PierMcpAccess,
  type Receipt,
  type ReplySettings,
} from '@ai-pier/core';
import {
  readMatterContext,
  delegationStatuses,
  formatMatterEnvelope,
  matterContextModes,
  matterDefaultPermissionModes,
  matterGrantModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterStatuses,
  compareMatterTimestamps,
  computeMatterSessionIndexStatus,
  defaultMatterContextMode,
  matchesMatterMember,
  matterSessionWorkStates,
  type BootstrapMatterInput,
  type BootstrapMatterResult,
  type DelegationStatus,
  type IssueMatterGrantInput,
  type Matter,
  type MatterDefaultPermissionMode,
  type MatterGrantSummary,
  type MatterMemoryEntry,
  type MatterRosterSummary,
  type MatterContextFilter,
  type UpdateMatterSessionIndexInput,
  type CreateDelegationInput,
  type CreateMatterInput,
  type MatterContextSnapshot,
  type MatterDelegation,
  type MatterMemberSummary,
  type ResolveDelegationEscalationInput,
  type UpdateDelegationInput,
  type UpdateMatterInput,
  type UpsertMatterMemoryInput,
} from './model.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginServerHost,
  type PluginResourceAction,
} from '@ai-pier/core/runtime';
import { buildCoordinatorColdStartPrompt, coldStartLocales } from './cold-start.ts';
import { RecursiveDelegationEngine } from './engine.ts';
import {
  emitDispatched,
  emitMemoryInjected,
  emitMemoryUpserted,
  emitTransition,
  memoryPointers,
  type MemoryCounts,
} from './events.ts';
import { MattersStore, type MatterMemoryStore } from './store.ts';
import { PostgresMatterMemoryStore, PostgresMattersStore } from './store-postgres.ts';
import type { MatterMemoryStoreLike, MattersStoreLike } from './store-types.ts';

export { MattersStore, SqliteMatterMemoryStore, type MatterMemoryStore } from './store.ts';
export { PostgresMatterMemoryStore, PostgresMattersStore } from './store-postgres.ts';
export type { MatterMemoryStoreLike, MattersStoreLike } from './store-types.ts';
export { RecursiveDelegationEngine } from './engine.ts';

const uuidParam = { type: 'string', minLength: 1, maxLength: 128 };
const sessionIdParam = { type: 'string', minLength: 1, maxLength: 200 };

type RosterQuery = {
  sessionId?: string;
  query?: string;
  onlyActive?: string;
  includeDescendants?: string;
};
const flag = { type: 'string', enum: ['0', '1', 'true', 'false'] };
const rosterQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: sessionIdParam,
    query: { type: 'string', maxLength: 512 },
    onlyActive: flag,
    includeDescendants: flag,
  },
};
function rosterFilters(input: RosterQuery): MatterContextFilter {
  const query = input.query?.trim();
  return {
    ...(query && { query }),
    ...(['1', 'true'].includes(input.onlyActive ?? '') && { onlyActive: true }),
    ...(['1', 'true'].includes(input.includeDescendants ?? '') && { includeDescendants: true }),
  };
}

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

type SupervisorConfiguration = Awaited<
  ReturnType<PierPluginServerHost['readSessionConfiguration']>
>;
// Provider profiles belong to one device and runtime. Effort belongs to a model.
// Permission mode maps symmetrically across runtimes & devices without silent escalation.
export function dispatchTarget(
  input: { agent?: Agent; cwd?: string; deviceId?: string; settings?: ReplySettings },
  lead?: SupervisorConfiguration,
  options?: {
    targetPermissionModes?: readonly PermissionMode[];
    policyDefaultPermissionMode?: MatterDefaultPermissionMode;
  },
) {
  const agent = input.agent ?? lead?.session.agent;
  const cwd = input.cwd ?? lead?.session.cwd;
  const deviceId = input.deviceId ?? lead?.session.device?.id;
  if (!agent) throw new PierError('invalid_request', '无法从主控继承运行时，请指定 agent。', 400);
  if (!cwd) throw new PierError('invalid_request', '无法从主控继承目录，请指定 cwd。', 400);
  const settings: ReplySettings = {};
  const sameDeviceAndRuntime = Boolean(
    lead && agent === lead.session.agent && deviceId === lead.session.device?.id,
  );
  if (sameDeviceAndRuntime && lead) {
    const current = lead.replySelection;
    const provider = lead.provider ?? lead.session.provider ?? current?.provider;
    if (provider) settings.provider = provider;
    if (!input.settings?.provider || input.settings.provider === (provider ?? 'native')) {
      if (current?.model) settings.model = current.model;
      if (current?.effort && (!input.settings?.model || input.settings.model === current.model))
        settings.effort = current.effort;
    }
  }
  if (!input.settings?.permissionMode) {
    const sourcePermissionMode =
      lead?.replySelection?.permissionMode ?? options?.policyDefaultPermissionMode;
    if (options?.targetPermissionModes !== undefined) {
      const inherited = resolveInheritedPermissionMode(
        sourcePermissionMode,
        options.targetPermissionModes,
      );
      if (inherited) settings.permissionMode = inherited;
    } else if (sameDeviceAndRuntime && lead?.replySelection?.permissionMode) {
      settings.permissionMode = lead.replySelection.permissionMode;
    }
  }
  Object.assign(settings, input.settings);
  return { agent, cwd, deviceId, ...(Object.keys(settings).length && { settings }) };
}

export interface MattersPluginOptions {
  memoryStore?: MatterMemoryStore;
  coalesceMs?: number;
}

export function createMattersPlugin(options: MattersPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'matters',
    exclusiveCapabilities: ['session-grouping'],
    name: 'Recursive Matters, Memory & Delegation',
    description: 'Group sessions, share inherited memory and coordinate delegated work.',
    version: manifest.version,
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    async server(host) {
      const unsubscribes: Array<() => void> = [];
      for (const tool of matterTools) host.registerAgentTool(tool);
      const coalesceMs = options.coalesceMs ?? host.options.coalesceMs;
      if (
        coalesceMs !== undefined &&
        (typeof coalesceMs !== 'number' || !Number.isFinite(coalesceMs) || coalesceMs < 0)
      )
        throw new Error('Invalid coalesceMs');
      let store: MattersStoreLike;
      if (host.database) {
        const pgStore = new PostgresMattersStore(host.database, options.memoryStore);
        await pgStore.init();
        store = pgStore;
      } else {
        store = new MattersStore(host.stateDir, options.memoryStore);
      }
      const engine = new RecursiveDelegationEngine(store, host, { coalesceMs });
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

      // Register plugin attention provider: surface needs-human delegations into GET /api/attention
      // while strictly respecting multi-tenant resource isolation.
      host.registerAttentionProvider(async (ctx) => {
        const needingHuman = await store.listDelegations({ statuses: ['needs-human'] });
        const filterSet = ctx.sessionIds !== undefined ? new Set(ctx.sessionIds) : undefined;
        const items: AttentionItem[] = [];
        for (const delegation of needingHuman) {
          if (filterSet && !filterSet.has(delegation.childSessionId)) {
            continue;
          }
          const matter = await store.getMatter(delegation.matterId);
          if (!matter) continue;
          if (ctx.principal?.role === 'user') {
            const allowed = ctx.request
              ? await host.authorizeResource(ctx.request, 'read', {
                  type: 'matter',
                  id: matter.id,
                  ...(matter.ownerId !== undefined && { ownerId: matter.ownerId }),
                  ...(matter.scopeKey !== undefined && { scopeKey: matter.scopeKey }),
                })
              : matter.ownerId === ctx.principal.id;
            if (!allowed) continue;
          }
          items.push({
            id: `plugin:matters:delegation:${delegation.id}`,
            source: 'matters',
            reason: 'needs-human',
            severity: 'urgent',
            title: `${matter.title}: ${delegation.goal}`,
            ...(delegation.escalation?.reason || delegation.lastSummary
              ? { summary: delegation.escalation?.reason ?? delegation.lastSummary }
              : {}),
            sessionId: delegation.childSessionId,
            resourceId: delegation.id,
            parentResourceId: matter.id,
            at: delegation.escalation?.raisedAt ?? delegation.updatedAt,
            dismissible: false,
            metadata: {
              matterId: matter.id,
              matterTitle: matter.title,
              delegationId: delegation.id,
              supervisorSessionId: delegation.supervisorSessionId,
              childSessionId: delegation.childSessionId,
              status: delegation.status,
              escalationRevision: delegation.escalationRevision,
              options: delegation.escalation?.options ?? [],
            },
          });
        }
        return items;
      });

      // 1. Subscribe cleanly to Pier's native event stream & human sends.
      unsubscribes.push(host.onEvent((event) => engine.handleEvent(event)));
      unsubscribes.push(host.onHumanSend((sessionId) => engine.handleHumanSend(sessionId)));

      // A request can rebuild its envelope. Keep only its final counts until creation succeeds.
      const creationMemory = new WeakMap<object, MemoryCounts>();
      // Validate before native creation. Only collaborating sessions receive a role pointer.
      host.registerCreatePromptContributor(async ({ text, pierMcp, pluginData, request }) => {
        const matterContext = readMatterContext(pluginData);
        if (!matterContext) return text;
        const matter = await store.requireMatter(matterContext.matterId);
        if (request) {
          await assertMatterAccess(request, 'write', matter);
        }
        if (matterContext.goal !== undefined && !matterContext.goal.trim())
          throw new PierError('invalid_request', '任务目标不能为空。', 400);
        if (
          (matterContext.contextMode ?? defaultMatterContextMode(matterContext.role)) !==
          'collaborate'
        )
          return text;
        const ancestors = await store.ancestorChain(matter.id);
        const { memoryKeys, counts } = memoryPointers(await store.effectiveMemory(matter.id));
        if (pluginData) creationMemory.set(pluginData, counts);
        return formatMatterEnvelope(text, {
          matterId: matter.id,
          matterTitle: matter.title,
          ancestorTitles: ancestors.map((a) => a.title),
          role: matterContext.role ?? 'member',
          supervisorSessionId: matterContext.supervisorSessionId,
          goal: matterContext.goal,
          acceptanceCriteria: matterContext.acceptanceCriteria,
          memoryKeys,
          hasMcp: !!pierMcp,
        });
      });

      // 2b. One-time lazy introduction for existing sessions explicitly switched to collaborate mode.
      //     Standalone & organize-only sessions return unmodified text with ZERO injection.
      host.registerSendPromptContributor(async ({ sessionId, text, requestId, pierMcp }) => {
        const binding = await store.getBinding(sessionId);
        if (!binding || binding.contextMode !== 'collaborate') return { text };
        const matter = await store.getMatter(binding.matterId);
        if (!matter || matter.status !== 'active') return { text };
        const targetSig = `${binding.matterId}:${binding.role}`;
        const intro = await store.getIntroductionState(sessionId);
        if (intro.signature === targetSig && intro.requestId !== requestId) {
          return { text };
        }
        const ancestors = await store.ancestorChain(matter.id);
        const { memoryKeys, counts } = memoryPointers(await store.effectiveMemory(matter.id));
        const openSupervised = (
          await store.listDelegations({
            childSessionId: sessionId,
            onlyOpen: true,
          })
        )[0];
        const enriched = formatMatterEnvelope(text, {
          matterId: matter.id,
          matterTitle: matter.title,
          ancestorTitles: ancestors.map((a) => a.title),
          role: binding.role,
          supervisorSessionId: openSupervised?.supervisorSessionId,
          goal: openSupervised?.goal,
          acceptanceCriteria: openSupervised?.acceptanceCriteria,
          memoryKeys,
          hasMcp: !!pierMcp,
        });
        return {
          text: enriched,
          onDelivered: async () => {
            await store.markSessionIntroduced(sessionId, targetSig, requestId);
            if (intro.signature !== targetSig)
              emitMemoryInjected(host, sessionId, matter.id, binding.role, counts);
            host.notifyWorkspaceChange();
          },
        };
      });

      // 3. After session creation, persist binding & optional delegation automatically.
      unsubscribes.push(
        host.onSessionCreated(async ({ sessionId, requestId, agent, pluginData }) => {
          const matterContext = readMatterContext(pluginData);
          if (!matterContext) return;
          const role = matterContext.role ?? 'member';
          const contextMode = matterContext.contextMode ?? defaultMatterContextMode(role);
          const goal = matterContext.goal?.trim();
          const now = new Date().toISOString();
          const createdSession = goal
            ? (await host.listSessions()).sessions.find((s) => s.id === sessionId)
            : undefined;
          // A journal replay must not overwrite reviewed notes or reopen closed work.
          if (await store.getBinding(sessionId)) return;
          await store.assignSession(matterContext.matterId, {
            sessionId,
            role,
            contextMode,
          });
          if (goal)
            await store.updateSessionIndex(sessionId, {
              summary: goal.slice(0, matterLimits.sessionSummaryChars),
              workState: 'active',
              indexedBy: 'dispatch',
              indexedSessionUpdatedAt: createdSession?.updatedAt ?? now,
            });
          if (contextMode === 'collaborate') {
            await store.markSessionIntroduced(
              sessionId,
              `${matterContext.matterId}:${role}`,
              requestId,
            );
            const counts = pluginData && creationMemory.get(pluginData);
            if (counts) emitMemoryInjected(host, sessionId, matterContext.matterId, role, counts);
          }
          if (matterContext.supervisorSessionId && goal) {
            const existing = (
              await store.listDelegations({
                supervisorSessionId: matterContext.supervisorSessionId,
                childSessionId: sessionId,
                onlyOpen: true,
              })
            ).find((d) => d.matterId === matterContext.matterId);
            if (!existing) {
              const delegation = await store.createDelegation({
                matterId: matterContext.matterId,
                supervisorSessionId: matterContext.supervisorSessionId,
                childSessionId: sessionId,
                goal,
                acceptanceCriteria: matterContext.acceptanceCriteria,
                maxAutoRounds: matterContext.maxAutoRounds,
              });
              emitDispatched(host, delegation, agent, createdSession?.provider);
              await engine.markChildRunning(delegation.id, sessionId);
            }
          }
          host.notifyWorkspaceChange();
        }),
      );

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
                d.status === 'active' ||
                d.status === 'reviewing' ||
                d.status === 'waiting-approval',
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
                b.contextMode === 'collaborate' &&
                b.introducedSignature === `${b.matterId}:${b.role}`,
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
                  (d) =>
                    d.supervisorSessionId === focusSessionId && readableMatterIds.has(d.matterId),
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

      // 4. Mount REST routes inside Pier's authenticated /api scope (multi-tenant & MatterGrant aware).
      host.registerRoutes(
        (rawApi) => {
          const api = rawApi as FastifyInstance;

          api.get('/matters/workspace', async (req) => {
            assertNoMatterGrant(req);
            const snapshot = {
              ...(await store.workspaceSnapshot()),
              capabilities: {
                serverEscalationResolve: supportsServerEscalationResolve,
              },
            };
            const principal = host.getRequestPrincipal(req);
            if (!principal || principal.role === 'admin') return snapshot;
            const visibleMatters: Matter[] = [];
            for (const matter of snapshot.matters) {
              if (await canAccessMatter(req, 'read', matter)) visibleMatters.push(matter);
            }
            const visibleIds = new Set(visibleMatters.map((m) => m.id));
            const memoryCounts: Record<string, number> = {};
            for (const [id, count] of Object.entries(snapshot.memoryCounts)) {
              if (visibleIds.has(id)) memoryCounts[id] = count;
            }
            return {
              ...snapshot,
              matters: visibleMatters,
              bindings: snapshot.bindings.filter((b) => visibleIds.has(b.matterId)),
              delegations: snapshot.delegations.filter((d) => visibleIds.has(d.matterId)),
              memoryCounts,
            };
          });

          api.get<{ Querystring: { parentId?: string; includeArchived?: string } }>(
            '/matters',
            {
              schema: {
                querystring: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    parentId: { type: 'string', maxLength: 128 },
                    includeArchived: { type: 'string', enum: ['0', '1', 'true', 'false'] },
                  },
                },
              },
            },
            async (req) => {
              assertNoMatterGrant(req);
              const parentId =
                req.query.parentId === undefined
                  ? undefined
                  : req.query.parentId === '' || req.query.parentId === 'root'
                    ? null
                    : req.query.parentId;
              const includeArchived =
                req.query.includeArchived === '1' || req.query.includeArchived === 'true';
              const listed = await store.listMatters({ parentId, includeArchived });
              const principal = host.getRequestPrincipal(req);
              if (!principal || principal.role === 'admin') return { matters: listed };
              const visible: Matter[] = [];
              for (const matter of listed) {
                if (await canAccessMatter(req, 'read', matter)) visible.push(matter);
              }
              return { matters: visible };
            },
          );

          api.post<{ Body: CreateMatterInput }>(
            '/matters',
            {
              schema: {
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['title'],
                  properties: {
                    title: { type: 'string', minLength: 1, maxLength: matterLimits.titleChars },
                    parentId: { anyOf: [{ type: 'null' }, uuidParam] },
                    summary: { type: 'string', maxLength: matterLimits.summaryChars },
                    ownerId: { type: 'string', minLength: 1, maxLength: 256 },
                    scopeKey: { type: 'string', minLength: 1, maxLength: 128 },
                    policy: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        defaultMaxAutoRounds: {
                          type: 'integer',
                          minimum: 0,
                          maximum: matterLimits.maxAutoRounds,
                        },
                        autoWakeSupervisors: { type: 'boolean' },
                        defaultPermissionMode: {
                          anyOf: [
                            { type: 'null' },
                            { type: 'string', enum: [...matterDefaultPermissionModes] },
                          ],
                        },
                      },
                    },
                  },
                },
              },
            },
            async (req) => {
              assertNoMatterGrant(req);
              const principal = host.getRequestPrincipal(req);
              if (req.body.parentId) {
                const parent = await store.requireMatter(req.body.parentId);
                await assertMatterAccess(req, 'write', parent);
              }
              let ownerId = req.body.ownerId;
              if (principal?.role === 'user') {
                if (ownerId && ownerId.trim() !== principal.id) {
                  throw new PierError('matter_access_denied', '不能代其他用户创建事项。', 403);
                }
                ownerId = principal.id;
              }
              const matter = await store.createMatter({ ...req.body, ownerId });
              host.notifyWorkspaceChange();
              return matter;
            },
          );

          api.post<{ Body: BootstrapMatterInput }>(
            '/matters/bootstrap',
            {
              schema: {
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['title'],
                  properties: {
                    title: { type: 'string', minLength: 1, maxLength: matterLimits.titleChars },
                    parentId: { anyOf: [{ type: 'null' }, uuidParam] },
                    summary: { type: 'string', maxLength: matterLimits.summaryChars },
                    ownerId: { type: 'string', minLength: 1, maxLength: 256 },
                    scopeKey: { type: 'string', minLength: 1, maxLength: 128 },
                    policy: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        defaultMaxAutoRounds: {
                          type: 'integer',
                          minimum: 0,
                          maximum: matterLimits.maxAutoRounds,
                        },
                        autoWakeSupervisors: { type: 'boolean' },
                        defaultPermissionMode: {
                          anyOf: [
                            { type: 'null' },
                            { type: 'string', enum: [...matterDefaultPermissionModes] },
                          ],
                        },
                      },
                    },
                    coordinatorSessionId: sessionIdParam,
                    prompt: { type: 'string', maxLength: 64_000 },
                    launchCoordinator: { type: 'boolean' },
                    locale: { type: 'string', enum: [...coldStartLocales] },
                    agent: { type: 'string', pattern: agentIdPattern.source },
                    cwd: { type: 'string', minLength: 1, maxLength: 4096 },
                    deviceId: { type: 'string', minLength: 1, maxLength: 128 },
                    permissionMode: { type: 'string', minLength: 1, maxLength: 64 },
                    provider: { type: 'string', pattern: providerIdPattern.source },
                    model: { type: 'string', minLength: 1, maxLength: 128 },
                    effort: { type: 'string', minLength: 1, maxLength: 32 },
                    settings: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        model: { type: 'string', minLength: 1, maxLength: 128 },
                        effort: { type: 'string', minLength: 1, maxLength: 32 },
                        permissionMode: { type: 'string', minLength: 1, maxLength: 64 },
                        provider: { type: 'string', pattern: providerIdPattern.source },
                      },
                    },
                    pierMcp: { type: 'string', enum: [...pierMcpAccessModes] },
                    requestId: { type: 'string', format: 'uuid' },
                    initialMemory: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['content'],
                      properties: {
                        key: { type: 'string', pattern: matterMemoryKeyPattern.source },
                        title: {
                          type: 'string',
                          minLength: 1,
                          maxLength: matterLimits.memoryTitleChars,
                        },
                        content: {
                          type: 'string',
                          minLength: 1,
                          maxLength: matterLimits.memoryContentChars,
                        },
                        updatedBy: { type: 'string', maxLength: 200 },
                      },
                    },
                  },
                },
              },
            },
            async (req): Promise<BootstrapMatterResult> => {
              assertNoMatterGrant(req);
              const {
                title,
                parentId,
                summary,
                scopeKey,
                policy,
                coordinatorSessionId: rawCoordinatorSessionId,
                prompt: rawPrompt,
                launchCoordinator,
                locale,
                agent: rawAgent,
                cwd: rawCwd,
                deviceId,
                permissionMode,
                provider,
                model,
                effort,
                settings: rawSettings,
                pierMcp,
                requestId = randomUUID(),
                initialMemory,
              } = req.body;
              if (!title.trim()) {
                throw new PierError('invalid_request', '事项标题不能为空。', 400);
              }
              const hasCoordinatorSession = rawCoordinatorSessionId !== undefined;
              const hasRawPrompt = rawPrompt !== undefined;
              const trimmedPrompt = rawPrompt?.trim();
              const hasPrompt = Boolean(trimmedPrompt);
              const wantsColdStart = launchCoordinator === true && !hasPrompt;
              const wantsLaunch = hasPrompt || wantsColdStart;
              if (hasCoordinatorSession && (hasRawPrompt || launchCoordinator === true)) {
                throw new PierError(
                  'invalid_request',
                  '不能同时指定 coordinatorSessionId 与启动新主控（prompt / launchCoordinator）；请二选一：原地升格已有会话或启动新主控会话。',
                  400,
                );
              }
              const coordinatorId = rawCoordinatorSessionId?.trim();
              if (hasCoordinatorSession && !coordinatorId) {
                throw new PierError('invalid_request', '主控会话 ID 不能为空。', 400);
              }
              if (hasRawPrompt && !hasPrompt && !launchCoordinator) {
                throw new PierError('invalid_request', '首条目标（prompt）不能为空。', 400);
              }
              const hasLaunchOptions = Boolean(
                rawAgent !== undefined ||
                rawCwd !== undefined ||
                deviceId !== undefined ||
                permissionMode !== undefined ||
                provider !== undefined ||
                model !== undefined ||
                effort !== undefined ||
                rawSettings !== undefined ||
                pierMcp !== undefined,
              );
              if (!wantsLaunch && hasLaunchOptions) {
                throw new PierError(
                  'invalid_request',
                  '仅在提供 prompt 或开启 launchCoordinator 启动新主控会话时可指定 agent、cwd、deviceId、permissionMode、provider、settings 或 pierMcp。',
                  400,
                );
              }

              const principal = host.getRequestPrincipal(req);
              if (parentId) {
                const parent = await store.requireMatter(parentId);
                await assertMatterAccess(req, 'write', parent);
              }
              let ownerId = req.body.ownerId;
              if (principal?.role === 'user') {
                if (ownerId && ownerId.trim() !== principal.id) {
                  throw new PierError('matter_access_denied', '不能代其他用户创建事项。', 403);
                }
                ownerId = principal.id;
              }

              let normalizedMemory: UpsertMatterMemoryInput | undefined;
              if (initialMemory !== undefined) {
                const key = (initialMemory.key ?? 'context').trim().toLowerCase();
                if (!matterMemoryKeyPattern.test(key)) {
                  throw new PierError(
                    'invalid_request',
                    '记忆键仅支持小写字母、数字、点、横线或下划线（1-64 字符）。',
                    400,
                  );
                }
                const content = initialMemory.content.trim();
                if (!content) {
                  throw new PierError('invalid_request', '初始共享记忆内容不能为空。', 400);
                }
                if (content.length > matterLimits.memoryContentChars) {
                  throw new PierError(
                    'invalid_request',
                    `记忆内容长度不能超过 ${matterLimits.memoryContentChars} 字。`,
                    400,
                  );
                }
                const memTitle = (
                  initialMemory.title ?? (key === 'context' ? '事项背景与目标' : key)
                ).trim();
                if (!memTitle) {
                  throw new PierError('invalid_request', '记忆标题不能为空。', 400);
                }
                if (memTitle.length > matterLimits.memoryTitleChars) {
                  throw new PierError(
                    'invalid_request',
                    `记忆标题长度不能超过 ${matterLimits.memoryTitleChars} 字。`,
                    400,
                  );
                }
                normalizedMemory = {
                  key,
                  title: memTitle,
                  content,
                  updatedBy:
                    initialMemory.updatedBy?.trim() ||
                    coordinatorId ||
                    principal?.id ||
                    'bootstrap',
                };
              }

              if (coordinatorId) {
                if (principal?.role === 'user') {
                  const allowed = await host.authorizeSession(req, 'reply', coordinatorId);
                  if (!allowed) {
                    throw new PierError('session_access_denied', '无权操作该主控会话。', 403);
                  }
                }
                const liveSessions = (await host.listSessions()).sessions;
                if (!liveSessions.some((s) => s.id === coordinatorId)) {
                  throw new PierError(
                    'session_not_found',
                    '未找到指定的主控会话，请确认会话 ID 是否正确。',
                    404,
                  );
                }
                const existingBinding = await store.getBinding(coordinatorId);
                if (existingBinding) {
                  const previousMatter = await store.getMatter(existingBinding.matterId);
                  if (previousMatter) await assertMatterAccess(req, 'write', previousMatter);
                }
              }

              let launchTarget:
                | {
                    agent: Agent;
                    cwd: string;
                    deviceId?: string;
                    settings?: ReplySettings;
                    pierMcp?: PierMcpAccess;
                  }
                | undefined;
              if (wantsLaunch) {
                const cwd = rawCwd?.trim();
                if (!cwd) {
                  throw new PierError(
                    'invalid_request',
                    '启动新主控会话时请指定工作目录 cwd。',
                    400,
                  );
                }
                let targetAgent = rawAgent;
                if (!targetAgent && !deviceId) {
                  const uniqueAgents = [...new Set(host.listRuntimeRoots().map((r) => r.agent))];
                  targetAgent = uniqueAgents[0];
                  if (!targetAgent) {
                    const visible =
                      principal?.role === 'user'
                        ? (await host.listSessionsForRequest(req)).sessions
                        : (await host.listSessions()).sessions;
                    targetAgent = visible[0]?.agent;
                  }
                }
                if (!targetAgent) {
                  throw new PierError(
                    'invalid_request',
                    '无法自动推断默认运行时，请指定 agent。',
                    400,
                  );
                }
                const mergedSettings: ReplySettings = {
                  ...(rawSettings ?? {}),
                  ...(provider !== undefined && { provider }),
                  ...(model !== undefined && { model }),
                  ...(effort !== undefined && { effort }),
                  ...(permissionMode !== undefined && { permissionMode }),
                };
                if (!mergedSettings.permissionMode && policy?.defaultPermissionMode) {
                  let targetPermissionModes: readonly PermissionMode[] | undefined;
                  try {
                    targetPermissionModes = await host.permissionModes(targetAgent, deviceId);
                  } catch (error) {
                    if (
                      error instanceof PierError &&
                      (error.code === 'permissions_unavailable' ||
                        error.code === 'source_unavailable')
                    ) {
                      targetPermissionModes = [];
                    } else {
                      throw error;
                    }
                  }
                  const inherited = resolveInheritedPermissionMode(
                    policy.defaultPermissionMode,
                    targetPermissionModes,
                  );
                  if (inherited) mergedSettings.permissionMode = inherited;
                }
                const effectivePierMcp =
                  pierMcp !== undefined
                    ? pierMcp
                    : (await host.creationCapabilities(targetAgent, deviceId)).pierMcp
                      ? 'read-write'
                      : undefined;
                launchTarget = {
                  agent: targetAgent,
                  cwd,
                  ...(deviceId && { deviceId }),
                  ...(Object.keys(mergedSettings).length && { settings: mergedSettings }),
                  ...(effectivePierMcp && { pierMcp: effectivePierMcp }),
                };
              }

              const matter = await store.createMatter({
                title,
                parentId,
                summary,
                ownerId,
                scopeKey,
                policy,
              });
              let memory: MatterMemoryEntry | undefined;
              try {
                if (normalizedMemory) {
                  memory = await store.upsertMemory(matter.id, normalizedMemory);
                  emitMemoryUpserted(host, matter);
                }
                if (coordinatorId) {
                  const binding = await store.assignSession(matter.id, {
                    sessionId: coordinatorId,
                    role: 'coordinator',
                    contextMode: 'collaborate',
                  });
                  host.notifyWorkspaceChange();
                  return {
                    matter: await store.requireMatter(matter.id),
                    coordinatorSessionId: binding.sessionId,
                    binding,
                    ...(memory && { memory }),
                  };
                }
                if (wantsLaunch && launchTarget) {
                  const effectivePrompt = trimmedPrompt
                    ? trimmedPrompt
                    : buildCoordinatorColdStartPrompt({
                        title,
                        summary,
                        cwd: launchTarget.cwd,
                        locale,
                      });
                  const receipt = await host.createSession({
                    agent: launchTarget.agent,
                    cwd: launchTarget.cwd,
                    ...(launchTarget.deviceId && { deviceId: launchTarget.deviceId }),
                    text: effectivePrompt,
                    requestId,
                    request: req,
                    ...(launchTarget.pierMcp && { pierMcp: launchTarget.pierMcp }),
                    ...(launchTarget.settings && { settings: launchTarget.settings }),
                    pluginData: {
                      matters: {
                        matterId: matter.id,
                        role: 'coordinator',
                        contextMode: 'collaborate',
                      },
                    },
                  });
                  const createdSessionId = receipt.sessionId;
                  const binding = createdSessionId
                    ? ((await store.getBinding(createdSessionId)) ??
                      (await store.assignSession(matter.id, {
                        sessionId: createdSessionId,
                        role: 'coordinator',
                        contextMode: 'collaborate',
                      })))
                    : undefined;
                  host.notifyWorkspaceChange();
                  return {
                    matter: await store.requireMatter(matter.id),
                    ...(createdSessionId && { coordinatorSessionId: createdSessionId }),
                    ...(binding && { binding }),
                    ...(memory && { memory }),
                    receipt,
                  };
                }
                host.notifyWorkspaceChange();
                return {
                  matter,
                  ...(memory && { memory }),
                };
              } catch (error) {
                await store.deleteMatter(matter.id);
                throw error;
              }
            },
          );

          api.get<{ Params: { matterId: string }; Querystring: RosterQuery }>(
            '/matters/:matterId',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId'],
                  properties: { matterId: uuidParam },
                },
                querystring: rosterQuerySchema,
              },
            },
            async (req) => {
              const matter = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'read', matter);
              return buildMatterContext(
                req.params.matterId,
                req.query.sessionId,
                rosterFilters(req.query),
                req,
              );
            },
          );

          api.patch<{ Params: { matterId: string }; Body: UpdateMatterInput }>(
            '/matters/:matterId',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId'],
                  properties: { matterId: uuidParam },
                },
                body: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    title: { type: 'string', minLength: 1, maxLength: matterLimits.titleChars },
                    parentId: { anyOf: [{ type: 'null' }, uuidParam] },
                    summary: { type: 'string', maxLength: matterLimits.summaryChars },
                    status: { type: 'string', enum: [...matterStatuses] },
                    scopeKey: {
                      anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 128 }],
                    },
                    policy: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        defaultMaxAutoRounds: {
                          type: 'integer',
                          minimum: 0,
                          maximum: matterLimits.maxAutoRounds,
                        },
                        autoWakeSupervisors: { type: 'boolean' },
                        defaultPermissionMode: {
                          anyOf: [
                            { type: 'null' },
                            { type: 'string', enum: [...matterDefaultPermissionModes] },
                          ],
                        },
                      },
                    },
                  },
                },
              },
            },
            async (req) => {
              assertNoMatterGrant(req);
              const existing = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'write', existing);
              if (req.body.parentId && req.body.parentId !== existing.parentId) {
                const parent = await store.requireMatter(req.body.parentId);
                await assertMatterAccess(req, 'write', parent);
              }
              const matter = await store.updateMatter(req.params.matterId, req.body);
              host.notifyWorkspaceChange();
              return matter;
            },
          );

          api.delete<{ Params: { matterId: string } }>(
            '/matters/:matterId',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId'],
                  properties: { matterId: uuidParam },
                },
              },
            },
            async (req) => {
              assertNoMatterGrant(req);
              const existing = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'manage', existing);
              const deleted = await store.deleteMatter(req.params.matterId);
              if (!deleted) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
              host.notifyWorkspaceChange();
              return { deleted: true, matterId: req.params.matterId };
            },
          );

          api.get<{ Params: { matterId: string } }>(
            '/matters/:matterId/grants',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId'],
                  properties: { matterId: uuidParam },
                },
              },
            },
            async (req) => {
              assertNoMatterGrant(req);
              const matter = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'manage', matter);
              return await store.listMatterGrants(req.params.matterId);
            },
          );

          api.post<{ Params: { matterId: string }; Body: IssueMatterGrantInput }>(
            '/matters/:matterId/grants',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId'],
                  properties: { matterId: uuidParam },
                },
                body: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    mode: { type: 'string', enum: [...matterGrantModes] },
                    ttlSeconds: { type: 'integer', minimum: 1, maximum: 2_592_000 },
                    subject: { type: 'string', minLength: 1, maxLength: 256 },
                  },
                },
              },
            },
            async (req) => {
              assertNoMatterGrant(req);
              const matter = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'manage', matter);
              const principal = host.getRequestPrincipal(req);
              return await store.issueMatterGrant(req.params.matterId, {
                ...(req.body ?? {}),
                issuedBy: principal?.id ?? 'admin',
              });
            },
          );

          api.delete<{ Params: { matterId: string; grantId: string } }>(
            '/matters/:matterId/grants/:grantId',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId', 'grantId'],
                  properties: {
                    matterId: uuidParam,
                    grantId: { type: 'string', format: 'uuid' },
                  },
                },
              },
            },
            async (req) => {
              assertNoMatterGrant(req);
              const matter = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'manage', matter);
              if (!(await store.revokeMatterGrant(req.params.matterId, req.params.grantId))) {
                throw new PierError('grant_not_found', '该事项授权凭证不存在。', 404);
              }
              return { ok: true };
            },
          );

          api.patch<{ Params: { sessionId: string }; Body: UpdateMatterSessionIndexInput }>(
            '/matters/sessions/:sessionId/index',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['sessionId'],
                  properties: { sessionId: sessionIdParam },
                },
                body: {
                  type: 'object',
                  additionalProperties: false,
                  minProperties: 1,
                  properties: {
                    summary: {
                      anyOf: [
                        { type: 'string', maxLength: matterLimits.sessionSummaryChars },
                        { type: 'null' },
                      ],
                    },
                    tags: {
                      type: 'array',
                      maxItems: matterLimits.maxSessionTags,
                      items: {
                        type: 'string',
                        minLength: 1,
                        maxLength: matterLimits.sessionTagChars,
                      },
                    },
                    workState: { type: 'string', enum: [...matterSessionWorkStates] },
                    indexedSessionUpdatedAt: { type: 'string', minLength: 1, maxLength: 100 },
                    indexedBy: sessionIdParam,
                  },
                },
              },
            },
            async (req) => {
              const { sessionId } = req.params;
              const existingBinding = await store.getBinding(sessionId);
              if (!existingBinding) {
                assertNoMatterGrant(req);
                throw new PierError('matter_session_not_found', '会话尚未归入事项。', 404);
              }
              await assertMatterAccess(
                req,
                'write',
                await store.requireMatter(existingBinding.matterId),
              );
              const live = (await host.listSessions()).sessions.find((s) => s.id === sessionId);
              const input = { ...req.body };
              if (input.summary?.trim() && input.indexedSessionUpdatedAt === undefined) {
                if (!live?.updatedAt)
                  throw new PierError(
                    'session_unavailable',
                    '当前目录中缺少会话更新时间，无法确认索引水位。',
                    409,
                  );
                input.indexedSessionUpdatedAt = live.updatedAt;
              }
              const binding = await store.updateSessionIndex(sessionId, input);
              if (input.workState === 'done' || input.workState === 'archived') {
                const reviewingDelegations = await store.listDelegations({
                  childSessionId: sessionId,
                  statuses: ['reviewing'],
                });
                for (const del of reviewingDelegations) {
                  const completed = await store.transitionDelegation(del.id, {
                    status: 'completed',
                    pendingCallback: false,
                    lastSummary:
                      del.lastSummary ??
                      (input.workState === 'archived'
                        ? '会话已归档，同步收口待验收托管单。'
                        : '会话已标为已完成，同步收口待验收托管单。'),
                  });
                  if (completed) {
                    await emitTransition(
                      host,
                      store,
                      'delegation.completed',
                      completed,
                      input.workState === 'archived' ? 'session_archived' : 'session_marked_done',
                    );
                  }
                }
              }
              host.notifyWorkspaceChange();
              return {
                binding,
                ...computeMatterSessionIndexStatus({
                  ...binding,
                  sessionUpdatedAt: live?.updatedAt,
                }),
              };
            },
          );

          api.get<{ Params: { sessionId: string } }>(
            '/matters/sessions/:sessionId/role',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['sessionId'],
                  properties: { sessionId: sessionIdParam },
                },
              },
            },
            async (req) => {
              const binding = await store.getBinding(req.params.sessionId);
              if (!binding) {
                assertNoMatterGrant(req);
                return { role: 'standalone' as const };
              }
              await assertMatterAccess(req, 'read', await store.requireMatter(binding.matterId));
              const delegated =
                (
                  await store.listDelegations({
                    childSessionId: req.params.sessionId,
                    onlyOpen: true,
                  })
                ).length > 0;
              return {
                role: binding.role === 'coordinator' ? 'coordinator' : 'member',
                ...(delegated && { delegated: true }),
              };
            },
          );

          api.get<{ Params: { sessionId: string }; Querystring: RosterQuery }>(
            '/matters/sessions/:sessionId/context',
            {
              schema: {
                querystring: rosterQuerySchema,
                params: {
                  type: 'object',
                  required: ['sessionId'],
                  properties: { sessionId: sessionIdParam },
                },
              },
            },
            async (req) => {
              const binding = await store.getBinding(req.params.sessionId);
              if (!binding) {
                assertNoMatterGrant(req);
                return { bound: false, sessionId: req.params.sessionId };
              }
              await assertMatterAccess(req, 'read', await store.requireMatter(binding.matterId));
              const context = await buildMatterContext(
                binding.matterId,
                req.params.sessionId,
                rosterFilters(req.query),
                req,
              );
              return { bound: true, ...context };
            },
          );

          api.post<{
            Params: { matterId: string };
            Body: {
              sessionId: string;
              role?: 'member' | 'coordinator';
              contextMode?: 'organize' | 'collaborate';
            };
          }>(
            '/matters/:matterId/sessions',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId'],
                  properties: { matterId: uuidParam },
                },
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['sessionId'],
                  properties: {
                    sessionId: sessionIdParam,
                    role: { type: 'string', enum: [...matterSessionRoles] },
                    contextMode: { type: 'string', enum: [...matterContextModes] },
                  },
                },
              },
            },
            async (req) => {
              const targetMatter = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'write', targetMatter);
              const existingBinding = await store.getBinding(req.body.sessionId);
              if (existingBinding && existingBinding.matterId !== req.params.matterId) {
                const previousMatter = await store.getMatter(existingBinding.matterId);
                if (previousMatter) await assertMatterAccess(req, 'write', previousMatter);
              }
              const binding = await store.assignSession(req.params.matterId, req.body);
              host.notifyWorkspaceChange();
              return binding;
            },
          );

          api.delete<{
            Params: { sessionId: string };
            Querystring: { cancelDelegations?: string };
          }>(
            '/matters/sessions/:sessionId',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['sessionId'],
                  properties: { sessionId: sessionIdParam },
                },
                querystring: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    cancelDelegations: flag,
                  },
                },
              },
            },
            async (req) => {
              const existingBinding = await store.getBinding(req.params.sessionId);
              if (existingBinding) {
                await assertMatterAccess(
                  req,
                  'write',
                  await store.requireMatter(existingBinding.matterId),
                );
              } else {
                assertNoMatterGrant(req);
              }
              const cancelDelegations =
                req.query.cancelDelegations === undefined
                  ? true
                  : !['0', 'false'].includes(req.query.cancelDelegations);
              const result = await store.unassignSessionWithDetails(req.params.sessionId, {
                cancelDelegations,
              });
              for (const cancelled of result.cancelledDelegations) {
                await emitTransition(
                  host,
                  store,
                  'delegation.cancelled',
                  cancelled,
                  'session_unassigned',
                );
              }
              if (result.unbound) host.notifyWorkspaceChange();
              return {
                unbound: result.unbound,
                sessionId: req.params.sessionId,
                cancelledDelegationIds: result.cancelledDelegations.map((d) => d.id),
              };
            },
          );

          api.get<{ Params: { matterId: string } }>(
            '/matters/:matterId/memory',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId'],
                  properties: { matterId: uuidParam },
                },
              },
            },
            async (req) => {
              const matter = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'read', matter);
              return buildEffectiveMemoryForRequest(req.params.matterId, req);
            },
          );

          api.put<{
            Params: { matterId: string; key: string };
            Body: Omit<UpsertMatterMemoryInput, 'key'>;
          }>(
            '/matters/:matterId/memory/:key',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId', 'key'],
                  properties: {
                    matterId: uuidParam,
                    key: { type: 'string', pattern: matterMemoryKeyPattern.source },
                  },
                },
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['title', 'content'],
                  properties: {
                    title: {
                      type: 'string',
                      minLength: 1,
                      maxLength: matterLimits.memoryTitleChars,
                    },
                    content: {
                      type: 'string',
                      minLength: 1,
                      maxLength: matterLimits.memoryContentChars,
                    },
                    updatedBy: { type: 'string', maxLength: 200 },
                  },
                },
              },
            },
            async (req) => {
              const matter = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'write', matter);
              const entry = await store.upsertMemory(req.params.matterId, {
                key: req.params.key,
                ...req.body,
              });
              emitMemoryUpserted(host, matter);
              host.notifyWorkspaceChange();
              return entry;
            },
          );

          api.delete<{ Params: { matterId: string; key: string } }>(
            '/matters/:matterId/memory/:key',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['matterId', 'key'],
                  properties: {
                    matterId: uuidParam,
                    key: { type: 'string', pattern: matterMemoryKeyPattern.source },
                  },
                },
              },
            },
            async (req) => {
              const matter = await store.requireMatter(req.params.matterId);
              await assertMatterAccess(req, 'write', matter);
              const deleted = await store.removeMemory(req.params.matterId, req.params.key);
              if (!deleted)
                throw new PierError('memory_not_found', '未找到指定的分组记忆条目。', 404);
              host.notifyWorkspaceChange();
              return { deleted: true, matterId: req.params.matterId, key: req.params.key };
            },
          );

          api.get<{
            Querystring: {
              matterId?: string;
              status?: string;
              supervisorSessionId?: string;
              childSessionId?: string;
              onlyOpen?: string;
            };
          }>(
            '/matters/delegations',
            {
              schema: {
                querystring: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    matterId: uuidParam,
                    status: { type: 'string', maxLength: 256 },
                    supervisorSessionId: sessionIdParam,
                    childSessionId: sessionIdParam,
                    onlyOpen: flag,
                  },
                },
              },
            },
            async (req) => {
              const statuses = req.query.status
                ? req.query.status
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean)
                : undefined;
              if (statuses?.some((s) => !delegationStatuses.includes(s as DelegationStatus))) {
                throw new PierError('invalid_request', '托管任务状态筛选无效。', 400);
              }
              const onlyOpen = req.query.onlyOpen === '1' || req.query.onlyOpen === 'true';
              const grant = matterGrants.get(req);
              let matterId = req.query.matterId;
              if (grant) {
                if (matterId && matterId !== grant.matterId) {
                  throw new PierError(
                    'matter_grant_denied',
                    '当前事项授权令牌仅限访问指定事项。',
                    403,
                  );
                }
                matterId = grant.matterId;
              } else if (matterId) {
                const matter = await store.requireMatter(matterId);
                await assertMatterAccess(req, 'read', matter);
              }
              const listed = await store.listDelegations({
                ...(matterId && { matterId }),
                ...(statuses?.length && { statuses: statuses as DelegationStatus[] }),
                ...(req.query.supervisorSessionId && {
                  supervisorSessionId: req.query.supervisorSessionId,
                }),
                ...(req.query.childSessionId && { childSessionId: req.query.childSessionId }),
                ...(onlyOpen && { onlyOpen: true }),
              });
              if (grant || matterId) return { delegations: listed };
              const principal = host.getRequestPrincipal(req);
              if (!principal || principal.role === 'admin') return { delegations: listed };
              const cache = new Map<string, boolean>();
              const visible: MatterDelegation[] = [];
              for (const delegation of listed) {
                let allowed = cache.get(delegation.matterId);
                if (allowed === undefined) {
                  const matter = await store.getMatter(delegation.matterId);
                  allowed = matter ? await canAccessMatter(req, 'read', matter) : false;
                  cache.set(delegation.matterId, allowed);
                }
                if (allowed) visible.push(delegation);
              }
              return { delegations: visible };
            },
          );

          api.post<{ Body: CreateDelegationInput }>(
            '/matters/delegations',
            {
              schema: {
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['matterId', 'supervisorSessionId', 'childSessionId', 'goal'],
                  properties: {
                    matterId: uuidParam,
                    supervisorSessionId: sessionIdParam,
                    childSessionId: sessionIdParam,
                    goal: { type: 'string', minLength: 1, maxLength: matterLimits.goalChars },
                    acceptanceCriteria: {
                      type: 'string',
                      maxLength: matterLimits.acceptanceChars,
                    },
                    maxAutoRounds: {
                      type: 'integer',
                      minimum: 0,
                      maximum: matterLimits.maxAutoRounds,
                    },
                  },
                },
              },
            },
            async (req) => {
              const matter = await store.requireMatter(req.body.matterId);
              await assertMatterAccess(req, 'write', matter);
              const delegation = await store.createDelegation(req.body);
              emitDispatched(host, delegation);
              await engine.observeDelegationCreated(delegation);
              host.notifyWorkspaceChange();
              return await store.requireDelegation(delegation.id);
            },
          );

          api.post<{
            Body: {
              matterId: string;
              supervisorSessionId?: string;
              agent?: Agent;
              cwd?: string;
              text: string;
              goal: string;
              acceptanceCriteria?: string;
              childRole?: 'member' | 'coordinator';
              deviceId?: string;
              settings?: ReplySettings;
              pierMcp?: PierMcpAccess;
              maxAutoRounds?: number;
              requestId?: string;
            };
          }>(
            '/matters/dispatch',
            {
              schema: {
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['matterId', 'text', 'goal'],
                  properties: {
                    matterId: uuidParam,
                    supervisorSessionId: sessionIdParam,
                    agent: { type: 'string', pattern: agentIdPattern.source },
                    cwd: { type: 'string', minLength: 1, maxLength: 4096 },
                    text: { type: 'string', minLength: 1, maxLength: 64_000 },
                    goal: { type: 'string', minLength: 1, maxLength: matterLimits.goalChars },
                    acceptanceCriteria: {
                      type: 'string',
                      maxLength: matterLimits.acceptanceChars,
                    },
                    childRole: { type: 'string', enum: [...matterSessionRoles] },
                    deviceId: { type: 'string', minLength: 1, maxLength: 128 },
                    settings: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        model: { type: 'string', minLength: 1, maxLength: 128 },
                        effort: { type: 'string', minLength: 1, maxLength: 32 },
                        permissionMode: { type: 'string', minLength: 1, maxLength: 64 },
                        provider: { type: 'string', minLength: 1, maxLength: 64 },
                      },
                    },
                    pierMcp: { type: 'string', enum: [...pierMcpAccessModes] },
                    maxAutoRounds: {
                      type: 'integer',
                      minimum: 0,
                      maximum: matterLimits.maxAutoRounds,
                    },
                    requestId: { type: 'string', format: 'uuid' },
                  },
                },
              },
            },
            async (req) => {
              assertNoMatterGrant(req);
              const {
                matterId,
                supervisorSessionId,
                text,
                goal,
                acceptanceCriteria,
                childRole = 'member',
                pierMcp,
                maxAutoRounds,
                requestId = randomUUID(),
              } = req.body;
              const matter = await store.requireMatter(matterId);
              await assertMatterAccess(req, 'write', matter);
              if (!goal.trim() || !text.trim())
                throw new PierError('invalid_request', '任务目标和首条指令不能为空。', 400);
              let lead: SupervisorConfiguration | undefined;
              if (supervisorSessionId) {
                try {
                  lead = await host.readSessionConfiguration(supervisorSessionId);
                } catch (error) {
                  if (!req.body.agent && error instanceof PierError && error.status === 404)
                    throw new PierError('invalid_request', '主控会话不存在，无法继承 agent。', 400);
                  throw error;
                }
              }
              const targetAgent = req.body.agent ?? lead?.session.agent;
              const targetDeviceId = req.body.deviceId ?? lead?.session.device?.id;
              let targetPermissionModes: readonly PermissionMode[] | undefined;
              if (
                targetAgent &&
                !req.body.settings?.permissionMode &&
                (lead?.replySelection?.permissionMode || matter.policy.defaultPermissionMode)
              ) {
                try {
                  targetPermissionModes = await host.permissionModes(targetAgent, targetDeviceId);
                } catch (error) {
                  if (
                    error instanceof PierError &&
                    (error.code === 'permissions_unavailable' ||
                      error.code === 'source_unavailable')
                  ) {
                    targetPermissionModes = [];
                  } else {
                    throw error;
                  }
                }
              }
              const target = dispatchTarget(req.body, lead, {
                targetPermissionModes,
                policyDefaultPermissionMode: matter.policy.defaultPermissionMode,
              });
              const effectivePierMcp =
                pierMcp !== undefined
                  ? pierMcp
                  : (await host.creationCapabilities(target.agent, target.deviceId)).pierMcp
                    ? 'read-write'
                    : undefined;
              const receipt = await host.createSession({
                ...target,
                text,
                requestId,
                request: req,
                ...(effectivePierMcp && { pierMcp: effectivePierMcp }),
                pluginData: {
                  matters: {
                    matterId,
                    role: childRole,
                    contextMode: 'collaborate',
                    supervisorSessionId,
                    goal,
                    acceptanceCriteria,
                    maxAutoRounds,
                  },
                },
              });
              const childSessionId = receipt.sessionId;
              let delegation: MatterDelegation | undefined;
              if (childSessionId && supervisorSessionId) {
                delegation = (
                  await store.listDelegations({ supervisorSessionId, childSessionId })
                ).find((d) => d.matterId === matterId);
              }
              return { receipt, delegation };
            },
          );

          api.patch<{ Params: { delegationId: string }; Body: UpdateDelegationInput }>(
            '/matters/delegations/:delegationId',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['delegationId'],
                  properties: { delegationId: uuidParam },
                },
                body: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    supervisorSessionId: sessionIdParam,
                    goal: { type: 'string', minLength: 1, maxLength: matterLimits.goalChars },
                    acceptanceCriteria: {
                      type: 'string',
                      maxLength: matterLimits.acceptanceChars,
                    },
                    status: { type: 'string', enum: [...delegationStatuses] },
                    maxAutoRounds: {
                      type: 'integer',
                      minimum: 0,
                      maximum: matterLimits.maxAutoRounds,
                    },
                    lastSummary: { type: 'string', maxLength: 2000 },
                    resetAutoRounds: { type: 'boolean' },
                    escalation: {
                      anyOf: [
                        { type: 'null' },
                        {
                          type: 'object',
                          additionalProperties: false,
                          required: ['reason', 'raisedBy', 'raisedAt'],
                          properties: {
                            reason: {
                              type: 'string',
                              maxLength: matterLimits.escalationReasonChars,
                            },
                            options: {
                              type: 'array',
                              maxItems: matterLimits.maxEscalationOptions,
                              items: {
                                type: 'string',
                                maxLength: matterLimits.escalationOptionChars,
                              },
                            },
                            raisedBy: { type: 'string', maxLength: 200 },
                            raisedAt: { type: 'string', maxLength: 64 },
                            escalationRevision: { type: 'integer', minimum: 0 },
                            resolvedAt: { type: 'string', maxLength: 64 },
                            resolution: { type: 'string', maxLength: 1000 },
                            resolvedRequestId: { type: 'string', format: 'uuid' },
                            resolvedTarget: { type: 'string', enum: ['child', 'supervisor'] },
                            resolvedOptionIndex: {
                              type: 'integer',
                              minimum: 0,
                              maximum: matterLimits.maxEscalationOptions - 1,
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
            async (req) => {
              const previous = await store.requireDelegation(req.params.delegationId);
              await assertMatterAccess(req, 'write', await store.requireMatter(previous.matterId));
              const sanitizedBody = req.body.escalation
                ? {
                    ...req.body,
                    escalation: (() => {
                      const {
                        escalationRevision: _ignoredRev,
                        resolvedRequestId: _ignoredReqId,
                        resolvedTarget: _ignoredTarget,
                        resolvedOptionIndex: _ignoredOptIdx,
                        ...clientEscalation
                      } = req.body.escalation;
                      return clientEscalation;
                    })(),
                  }
                : req.body;
              let delegation = await store.updateDelegation(req.params.delegationId, sanitizedBody);
              if (previous.status !== 'active' && delegation.status === 'active') {
                delegation = await engine.observeDelegationResumed(previous, delegation);
              }
              const escalationRevisionChanged =
                delegation.status === 'needs-human' &&
                (delegation.escalation?.escalationRevision ?? 0) !==
                  (previous.escalation?.escalationRevision ?? 0);
              if (delegation.status !== previous.status || escalationRevisionChanged) {
                if (delegation.status === 'needs-human') {
                  await emitTransition(host, store, 'delegation.escalated', delegation);
                } else if (delegation.status === 'completed') {
                  await emitTransition(host, store, 'delegation.completed', delegation);
                } else if (delegation.status === 'cancelled') {
                  await emitTransition(host, store, 'delegation.cancelled', delegation);
                }
              }
              host.notifyWorkspaceChange();
              return delegation;
            },
          );

          api.post<{
            Params: { delegationId: string };
            Body: {
              reason: string;
              options?: string[];
              raisedBy?: string;
              toHuman?: boolean;
            };
          }>(
            '/matters/delegations/:delegationId/escalate',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['delegationId'],
                  properties: { delegationId: uuidParam },
                },
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['reason'],
                  properties: {
                    reason: {
                      type: 'string',
                      minLength: 1,
                      maxLength: matterLimits.escalationReasonChars,
                    },
                    options: {
                      type: 'array',
                      maxItems: matterLimits.maxEscalationOptions,
                      items: { type: 'string', maxLength: matterLimits.escalationOptionChars },
                    },
                    raisedBy: { type: 'string', maxLength: 200 },
                    toHuman: { type: 'boolean' },
                  },
                },
              },
            },
            async (req) => {
              const existing = await store.requireDelegation(req.params.delegationId);
              await assertMatterAccess(req, 'write', await store.requireMatter(existing.matterId));
              return engine.escalate(req.params.delegationId, req.body);
            },
          );

          api.post<{
            Params: { delegationId: string };
            Body: ResolveDelegationEscalationInput;
          }>(
            '/matters/delegations/:delegationId/resolve',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['delegationId'],
                  properties: { delegationId: uuidParam },
                },
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['requestId', 'escalationRevision', 'optionIndex', 'target'],
                  properties: {
                    requestId: { type: 'string', format: 'uuid' },
                    escalationRevision: { type: 'integer', minimum: 1 },
                    optionIndex: {
                      type: 'integer',
                      minimum: 0,
                      maximum: matterLimits.maxEscalationOptions - 1,
                    },
                    target: { type: 'string', enum: ['child', 'supervisor'] },
                  },
                },
              },
            },
            async (req, reply) => {
              assertNoMatterGrant(req);
              const existing = await store.requireDelegation(req.params.delegationId);
              await assertMatterAccess(req, 'write', await store.requireMatter(existing.matterId));
              if (!supportsServerEscalationResolve) {
                throw new PierError(
                  'host_upgrade_required',
                  '当前 Pier 宿主版本不支持服务端拍板，请升级 Pier 宿主后再试。',
                  501,
                );
              }
              const subject = host.captureSubject(req);
              if (!subject) {
                throw new PierError('forbidden', '无权执行拍板操作。', 403);
              }
              const { requestId, escalationRevision, optionIndex, target } = req.body;
              // Pre-fetch child title BEFORE acquiring the atomic claim so there is no async window
              // between claim acquisition and message delivery.
              let prefetchedChildTitle = '';
              if (
                target === 'supervisor' &&
                existing.status === 'needs-human' &&
                existing.escalationRevision === escalationRevision
              ) {
                try {
                  const childDetail = await host.requestAs<Detail>(subject, {
                    origin: 'automation',
                    method: 'GET',
                    url:
                      '/api/sessions/' + encodeURIComponent(existing.childSessionId) + '?turns=1',
                  });
                  prefetchedChildTitle = childDetail.session.title?.trim() || '';
                } catch {
                  /* Caller lacks read access or session is unavailable; fall back to opaque ID suffix. */
                }
              }
              const replyUnknownClaim = (pendingClaim: {
                requestId: string;
                target: 'child' | 'supervisor';
                optionIndex: number;
              }) =>
                reply.status(409).send({
                  error: {
                    code: 'delivery_unknown',
                    message: `原拍板操作（${pendingClaim.requestId}）投递结果尚未确认，请先核对目标会话或稍后重试核对回执，系统不会自动重发。`,
                  },
                  requestId: pendingClaim.requestId,
                  pendingClaim: {
                    requestId: pendingClaim.requestId,
                    escalationRevision,
                    target: pendingClaim.target,
                    optionIndex: pendingClaim.optionIndex,
                  },
                });
              let claim = await store.claimEscalationResolution(existing.id, {
                escalationRevision,
                optionIndex,
                target,
                requestId,
              });
              if (claim.kind === 'already_resolved') {
                return { delegation: claim.delegation, duplicate: true };
              }
              if (claim.kind === 'existing_claim') {
                const pending = claim.claim;
                let op: Operation | undefined;
                try {
                  op = await host.requestAs<Operation>(subject, {
                    origin: 'automation',
                    method: 'GET',
                    url: '/api/operations/' + encodeURIComponent(pending.requestId),
                  });
                } catch (err) {
                  if (err instanceof PierError && err.code === 'operation_not_found') {
                    throw new PierError(
                      'escalation_resolve_in_progress',
                      '已有拍板操作正在处理中，请勿重复提交。',
                      409,
                    );
                  }
                  if (err instanceof PierError && err.status === 403) {
                    throw err;
                  }
                  throw new PierError(
                    'escalation_resolve_in_progress',
                    '已有拍板操作正在处理中，请稍后重试。',
                    409,
                  );
                }
                if (op.state === 'completed') {
                  const savedSeq = pendingClaimSeqBeforeSend.get(pending.requestId);
                  const { delegation: resolved, settled } =
                    await store.completeEscalationResolution(existing.id, {
                      escalationRevision,
                      requestId: pending.requestId,
                      target: pending.target,
                      optionIndex: pending.optionIndex,
                      optionText: pending.optionText,
                    });
                  pendingClaimSeqBeforeSend.delete(pending.requestId);
                  if (settled) {
                    if (pending.target === 'child') {
                      const baselineSeq =
                        savedSeq ?? engine.sessionEventSequence(resolved.childSessionId);
                      await engine.observeEscalationResolvedChild(
                        resolved,
                        op.receipt?.turnStatus,
                        baselineSeq,
                      );
                    }
                    host.notifyWorkspaceChange();
                  }
                  return {
                    delegation: await store.requireDelegation(resolved.id),
                    receipt: op.receipt,
                    duplicate: true,
                  };
                }
                if (op.state === 'unknown') {
                  return replyUnknownClaim(pending);
                }
                if (op.state === 'submitted') {
                  throw new PierError(
                    'escalation_resolve_in_progress',
                    '已有拍板操作正在处理中，请勿重复提交。',
                    409,
                  );
                }
                // op.state === 'failed': confirmed failed -> release old claim and notify workspace.
                pendingClaimSeqBeforeSend.delete(pending.requestId);
                await store.releaseEscalationClaim(
                  existing.id,
                  escalationRevision,
                  pending.requestId,
                  pending.target,
                  pending.optionIndex,
                );
                host.notifyWorkspaceChange();
                if (requestId === pending.requestId) {
                  throw new PierError(
                    'escalation_resolve_failed',
                    op.error?.message
                      ? `原拍板操作已确认失败（${op.error.message}），已释放占位，请重新点击选项发送。`
                      : '原拍板操作已确认失败，已释放占位，请重新点击选项发送。',
                    409,
                  );
                }
                claim = await store.claimEscalationResolution(existing.id, {
                  escalationRevision,
                  optionIndex,
                  target,
                  requestId,
                });
                if (claim.kind === 'already_resolved') {
                  return { delegation: claim.delegation, duplicate: true };
                }
                if (claim.kind !== 'claimed') {
                  throw new PierError(
                    'escalation_resolve_in_progress',
                    '已有拍板操作正在处理中，请勿重复提交。',
                    409,
                  );
                }
              }
              const targetSessionId =
                target === 'child'
                  ? claim.delegation.childSessionId
                  : claim.delegation.supervisorSessionId;
              const messageText =
                target === 'child'
                  ? `人工拍板决定：${claim.optionText}`
                  : `关于子任务「${prefetchedChildTitle || claim.delegation.childSessionId.slice(-12)}」的拍板决定：${claim.optionText}`;
              const seqBeforeSend =
                target === 'child'
                  ? engine.sessionEventSequence(claim.delegation.childSessionId)
                  : 0;
              if (target === 'child') {
                pendingClaimSeqBeforeSend.set(requestId, seqBeforeSend);
              }
              let receipt: Receipt | undefined;
              try {
                receipt = await host.requestAs<Receipt>(subject, {
                  origin: 'automation',
                  method: 'POST',
                  url: '/api/sessions/' + encodeURIComponent(targetSessionId) + '/messages',
                  payload: { text: messageText, requestId },
                });
              } catch (error) {
                if (error instanceof PierError && error.code === 'plugin_delivery_hook_failed') {
                  // Native delivery already succeeded before a post-delivery hook threw; verify operation receipt and settle.
                  let op: Operation | undefined;
                  try {
                    op = await host.requestAs<Operation>(subject, {
                      origin: 'automation',
                      method: 'GET',
                      url: '/api/operations/' + encodeURIComponent(requestId),
                    });
                  } catch {
                    throw error;
                  }
                  if (op?.state === 'completed') {
                    receipt = op.receipt;
                  } else {
                    throw error;
                  }
                } else if (error instanceof PierError && error.code === 'delivery_unknown') {
                  host.notifyWorkspaceChange();
                  return replyUnknownClaim({ requestId, target, optionIndex });
                } else {
                  pendingClaimSeqBeforeSend.delete(requestId);
                  await store.releaseEscalationClaim(
                    existing.id,
                    escalationRevision,
                    requestId,
                    target,
                    optionIndex,
                  );
                  throw error;
                }
              }
              pendingClaimSeqBeforeSend.delete(requestId);
              const { delegation: resolved, settled } = await store.completeEscalationResolution(
                existing.id,
                {
                  escalationRevision,
                  requestId,
                  target,
                  optionIndex,
                  optionText: claim.optionText,
                },
              );
              if (settled) {
                if (target === 'child') {
                  await engine.observeEscalationResolvedChild(
                    resolved,
                    receipt?.turnStatus,
                    seqBeforeSend,
                  );
                }
                host.notifyWorkspaceChange();
              }
              return { delegation: await store.requireDelegation(resolved.id), receipt };
            },
          );

          api.delete<{ Params: { delegationId: string } }>(
            '/matters/delegations/:delegationId',
            {
              schema: {
                params: {
                  type: 'object',
                  required: ['delegationId'],
                  properties: { delegationId: uuidParam },
                },
              },
            },
            async (req) => {
              assertNoMatterGrant(req);
              const existing = await store.requireDelegation(req.params.delegationId);
              await assertMatterAccess(req, 'write', await store.requireMatter(existing.matterId));
              const deleted = await store.deleteDelegation(req.params.delegationId);
              if (!deleted)
                throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
              host.notifyWorkspaceChange();
              return { deleted: true, delegationId: req.params.delegationId };
            },
          );
        },
        {
          allowUserPrincipals: true,
          allowRequestAs: [
            { method: 'GET', path: '/matters/sessions/:sessionId/role' },
            { method: 'POST', path: '/matters/dispatch' },
            { method: 'POST', path: '/matters/delegations/:delegationId/resolve' },
          ],
          async authenticateRequest(rawReq) {
            if (!rawReq || typeof rawReq !== 'object') return false;
            const headers = (rawReq as { headers?: Record<string, unknown> }).headers;
            const auth = typeof headers?.authorization === 'string' ? headers.authorization : '';
            if (!auth.startsWith('Bearer ')) return false;
            const token = auth.slice(7).trim();
            const grant = await store.resolveMatterGrant(token);
            if (!grant) return false;
            matterGrants.set(rawReq, grant);
            return true;
          },
        },
      );
      return {
        async close() {
          pendingClaimSeqBeforeSend.clear();
          for (const stop of unsubscribes.splice(0)) stop();
          engine.close();
          await store.close();
        },
      };
    },
  };
}
export * from './cold-start.ts';
export * from './model.ts';
export * from './client.ts';
export * from './tools.ts';
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const webRoot = new URL(manifest.pierWeb, import.meta.url);
export const mattersPlugin = createMattersPlugin();
export default mattersPlugin;
