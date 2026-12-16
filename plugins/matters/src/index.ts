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
  resolveInheritedPermissionMode,
  type Agent,
  type PermissionMode,
  type PierMcpAccess,
  type ReplySettings,
} from '@ai-pier/core';
import {
  readMatterContext,
  delegationStatuses,
  formatMatterEnvelope,
  matterContextModes,
  matterDefaultPermissionModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterStatuses,
  compareMatterTimestamps,
  computeMatterSessionIndexStatus,
  defaultMatterContextMode,
  matchesMatterMember,
  matterSessionWorkStates,
  type MatterDefaultPermissionMode,
  type MatterRosterSummary,
  type MatterContextFilter,
  type UpdateMatterSessionIndexInput,
  type CreateDelegationInput,
  type CreateMatterInput,
  type MatterContextSnapshot,
  type MatterDelegation,
  type MatterMemberSummary,
  type UpdateDelegationInput,
  type UpdateMatterInput,
  type UpsertMatterMemoryInput,
} from './model.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginServerHost,
} from '@ai-pier/core/runtime';
import { RecursiveDelegationEngine } from './engine.ts';
import { MattersStore, type MatterMemoryStore } from './store.ts';

export { MattersStore, SqliteMatterMemoryStore, type MatterMemoryStore } from './store.ts';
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
    name: 'Recursive Matters, Memory & Delegation',
    description: 'Group sessions, share inherited memory and coordinate delegated work.',
    version: manifest.version,
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      const unsubscribes: Array<() => void> = [];
      for (const tool of matterTools) host.registerAgentTool(tool);
      const coalesceMs = options.coalesceMs ?? host.options.coalesceMs;
      if (
        coalesceMs !== undefined &&
        (typeof coalesceMs !== 'number' || !Number.isFinite(coalesceMs) || coalesceMs < 0)
      )
        throw new Error('Invalid coalesceMs');
      const store = new MattersStore(host.stateDir, options.memoryStore);
      const engine = new RecursiveDelegationEngine(store, host, { coalesceMs });

      // 1. Subscribe cleanly to Pier's native event stream & human sends.
      unsubscribes.push(host.onEvent((event) => engine.handleEvent(event)));
      unsubscribes.push(host.onHumanSend((sessionId) => engine.handleHumanSend(sessionId)));

      // Validate before native creation. Only collaborating sessions receive a role pointer.
      host.registerCreatePromptContributor(({ text, pierMcp, pluginData }) => {
        const matterContext = readMatterContext(pluginData);
        if (!matterContext) return text;
        const matter = store.requireMatter(matterContext.matterId);
        if (matterContext.goal !== undefined && !matterContext.goal.trim())
          throw new PierError('invalid_request', '任务目标不能为空。', 400);
        if (
          (matterContext.contextMode ?? defaultMatterContextMode(matterContext.role)) !==
          'collaborate'
        )
          return text;
        const ancestors = store.ancestorChain(matter.id);
        const memory = store.effectiveMemory(matter.id);
        const memoryKeys = [
          ...memory.ancestors.flatMap((g) => g.entries.map((e) => e.key)),
          ...memory.own.map((e) => e.key),
        ];
        return formatMatterEnvelope(text, {
          matterId: matter.id,
          matterTitle: matter.title,
          ancestorTitles: ancestors.map((a) => a.title),
          role: matterContext.role ?? 'member',
          supervisorSessionId: matterContext.supervisorSessionId,
          goal: matterContext.goal,
          acceptanceCriteria: matterContext.acceptanceCriteria,
          memoryKeys: [...new Set(memoryKeys)],
          hasMcp: !!pierMcp,
        });
      });

      // 2b. One-time lazy introduction for existing sessions explicitly switched to collaborate mode.
      //     Standalone & organize-only sessions return unmodified text with ZERO injection.
      host.registerSendPromptContributor(({ sessionId, text, requestId, pierMcp }) => {
        const binding = store.getBinding(sessionId);
        if (!binding || binding.contextMode !== 'collaborate') return { text };
        const matter = store.getMatter(binding.matterId);
        if (!matter || matter.status !== 'active') return { text };
        const targetSig = `${binding.matterId}:${binding.role}`;
        const intro = store.getIntroductionState(sessionId);
        if (intro.signature === targetSig && intro.requestId !== requestId) {
          return { text };
        }
        const ancestors = store.ancestorChain(matter.id);
        const memory = store.effectiveMemory(matter.id);
        const memoryKeys = [
          ...memory.ancestors.flatMap((g) => g.entries.map((e) => e.key)),
          ...memory.own.map((e) => e.key),
        ];
        const openSupervised = store.listDelegations({
          childSessionId: sessionId,
          onlyOpen: true,
        })[0];
        const enriched = formatMatterEnvelope(text, {
          matterId: matter.id,
          matterTitle: matter.title,
          ancestorTitles: ancestors.map((a) => a.title),
          role: binding.role,
          supervisorSessionId: openSupervised?.supervisorSessionId,
          goal: openSupervised?.goal,
          acceptanceCriteria: openSupervised?.acceptanceCriteria,
          memoryKeys: [...new Set(memoryKeys)],
          hasMcp: !!pierMcp,
        });
        return {
          text: enriched,
          onDelivered: () => {
            store.markSessionIntroduced(sessionId, targetSig, requestId);
            host.notifyWorkspaceChange();
          },
        };
      });

      // 3. After session creation, persist binding & optional delegation automatically.
      unsubscribes.push(
        host.onSessionCreated(async ({ sessionId, requestId, pluginData }) => {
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
          if (store.getBinding(sessionId)) return;
          store.assignSession(matterContext.matterId, {
            sessionId,
            role,
            contextMode,
          });
          if (goal)
            store.updateSessionIndex(sessionId, {
              summary: goal.slice(0, matterLimits.sessionSummaryChars),
              workState: 'active',
              indexedBy: 'dispatch',
              indexedSessionUpdatedAt: createdSession?.updatedAt ?? now,
            });
          if (contextMode === 'collaborate') {
            store.markSessionIntroduced(sessionId, `${matterContext.matterId}:${role}`, requestId);
          }
          if (matterContext.supervisorSessionId && goal) {
            const existing = store
              .listDelegations({
                supervisorSessionId: matterContext.supervisorSessionId,
                childSessionId: sessionId,
                onlyOpen: true,
              })
              .find((d) => d.matterId === matterContext.matterId);
            if (!existing) {
              const delegation = store.createDelegation({
                matterId: matterContext.matterId,
                supervisorSessionId: matterContext.supervisorSessionId,
                childSessionId: sessionId,
                goal,
                acceptanceCriteria: matterContext.acceptanceCriteria,
                maxAutoRounds: matterContext.maxAutoRounds,
              });
              engine.markChildRunning(delegation.id, sessionId);
            }
          }
          host.notifyWorkspaceChange();
        }),
      );

      async function buildMatterContext(
        matterId: string,
        focusSessionId?: string,
        filters: MatterContextFilter = {},
      ): Promise<MatterContextSnapshot> {
        const catalog = await host.listSessions();
        const sessionsById = new Map(catalog.sessions.map((s) => [s.id, s]));
        const matter = store.requireMatter(matterId);
        const ancestors = store.ancestorChain(matterId).map((a) => ({
          id: a.id,
          parentId: a.parentId,
          title: a.title,
          summary: a.summary,
        }));
        const allMatters = store.listMatters({ includeArchived: true });
        const allBindings = store.listBindings();
        const allDelegations = store.listDelegations();

        const scope = filters.includeDescendants ? store.subtreeIds(matterId) : new Set([matterId]);
        const titles = new Map(allMatters.map((m) => [m.id, m.title]));
        const directChildren = allMatters
          .filter((m) => m.parentId === matterId)
          .map((child) => {
            const subtree = store.subtreeIds(child.id);
            const subBindings = allBindings.filter((b) => subtree.has(b.matterId));
            const subDelegations = allDelegations.filter((d) => subtree.has(d.matterId));
            return {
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
              needsHumanCount: subDelegations.filter(
                (d) => d.status === 'needs-human' || d.status === 'waiting-approval',
              ).length,
            };
          });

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
        const focusBinding = focusSessionId ? store.getBinding(focusSessionId) : undefined;

        return {
          matter,
          ancestors,
          children: directChildren,
          memory: store.effectiveMemory(matterId),
          ...selectRoster(members, filters),
          delegations,
          ...(focusSessionId &&
            focusBinding && {
              session: {
                sessionId: focusSessionId,
                role: focusBinding.role,
                contextMode: focusBinding.contextMode,
                supervisedBy: allDelegations.filter((d) => d.childSessionId === focusSessionId),
                supervising: allDelegations.filter((d) => d.supervisorSessionId === focusSessionId),
              },
            }),
        };
      }

      // 4. Mount REST routes inside Pier's authenticated /api scope.
      host.registerRoutes((rawApi) => {
        const api = rawApi as FastifyInstance;

        api.get('/matters/workspace', async () => store.workspaceSnapshot());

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
            const parentId =
              req.query.parentId === undefined
                ? undefined
                : req.query.parentId === '' || req.query.parentId === 'root'
                  ? null
                  : req.query.parentId;
            const includeArchived =
              req.query.includeArchived === '1' || req.query.includeArchived === 'true';
            return { matters: store.listMatters({ parentId, includeArchived }) };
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
            const matter = store.createMatter(req.body);
            host.notifyWorkspaceChange();
            return matter;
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
          async (req) =>
            buildMatterContext(req.params.matterId, req.query.sessionId, rosterFilters(req.query)),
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
            const matter = store.updateMatter(req.params.matterId, req.body);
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
            const deleted = store.deleteMatter(req.params.matterId);
            if (!deleted) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
            host.notifyWorkspaceChange();
            return { deleted: true, matterId: req.params.matterId };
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
            const live = (await host.listSessions()).sessions.find((s) => s.id === sessionId);
            const input = { ...req.body };
            if (!store.getBinding(sessionId))
              throw new PierError('matter_session_not_found', '会话尚未归入事项。', 404);
            if (input.summary?.trim() && input.indexedSessionUpdatedAt === undefined) {
              if (!live?.updatedAt)
                throw new PierError(
                  'session_unavailable',
                  '当前目录中缺少会话更新时间，无法确认索引水位。',
                  409,
                );
              input.indexedSessionUpdatedAt = live.updatedAt;
            }
            const binding = store.updateSessionIndex(sessionId, input);
            host.notifyWorkspaceChange();
            return {
              binding,
              ...computeMatterSessionIndexStatus({ ...binding, sessionUpdatedAt: live?.updatedAt }),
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
            const binding = store.getBinding(req.params.sessionId);
            if (!binding) return { bound: false, sessionId: req.params.sessionId };
            const context = await buildMatterContext(
              binding.matterId,
              req.params.sessionId,
              rosterFilters(req.query),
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
            const binding = store.assignSession(req.params.matterId, req.body);
            host.notifyWorkspaceChange();
            return binding;
          },
        );

        api.delete<{ Params: { sessionId: string } }>(
          '/matters/sessions/:sessionId',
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
            const unbound = store.unassignSession(req.params.sessionId);
            if (unbound) host.notifyWorkspaceChange();
            return { unbound, sessionId: req.params.sessionId };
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
          async (req) => store.effectiveMemory(req.params.matterId),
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
                  title: { type: 'string', minLength: 1, maxLength: matterLimits.memoryTitleChars },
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
            const entry = store.upsertMemory(req.params.matterId, {
              key: req.params.key,
              ...req.body,
            });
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
            const deleted = store.removeMemory(req.params.matterId, req.params.key);
            if (!deleted)
              throw new PierError('memory_not_found', '未找到指定的分组记忆条目。', 404);
            host.notifyWorkspaceChange();
            return { deleted: true, matterId: req.params.matterId, key: req.params.key };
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
                  acceptanceCriteria: { type: 'string', maxLength: matterLimits.acceptanceChars },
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
            const delegation = store.createDelegation(req.body);
            engine.observeDelegationCreated(delegation);
            host.notifyWorkspaceChange();
            return store.requireDelegation(delegation.id);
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
                  acceptanceCriteria: { type: 'string', maxLength: matterLimits.acceptanceChars },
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
            const matter = store.requireMatter(matterId);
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
                  (error.code === 'permissions_unavailable' || error.code === 'source_unavailable')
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
              delegation = store
                .listDelegations({ supervisorSessionId, childSessionId })
                .find((d) => d.matterId === matterId);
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
                  acceptanceCriteria: { type: 'string', maxLength: matterLimits.acceptanceChars },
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
                          reason: { type: 'string', maxLength: matterLimits.escalationReasonChars },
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
                          resolvedAt: { type: 'string', maxLength: 64 },
                          resolution: { type: 'string', maxLength: 1000 },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
          async (req) => {
            const delegation = store.updateDelegation(req.params.delegationId, req.body);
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
          async (req) => engine.escalate(req.params.delegationId, req.body),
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
            const deleted = store.deleteDelegation(req.params.delegationId);
            if (!deleted)
              throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
            host.notifyWorkspaceChange();
            return { deleted: true, delegationId: req.params.delegationId };
          },
        );
      });
      return {
        close() {
          for (const stop of unsubscribes.splice(0)) stop();
          engine.close();
          store.close();
        },
      };
    },
  };
}
export * from './model.ts';
export * from './client.ts';
export * from './tools.ts';
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const webRoot = new URL(manifest.pierWeb, import.meta.url);
export const mattersPlugin = createMattersPlugin();
export default mattersPlugin;
