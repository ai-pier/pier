import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PierError,
  agentIdPattern,
  delegationStatuses,
  formatMatterEnvelope,
  matterContextModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterStatuses,
  pierMcpAccessModes,
  type Agent,
  type CreateDelegationInput,
  type CreateMatterInput,
  type MatterContextSnapshot,
  type MatterDelegation,
  type MatterMemberSummary,
  type PierMcpAccess,
  type ReplySettings,
  type Session,
  type UpdateDelegationInput,
  type UpdateMatterInput,
  type UpsertMatterMemoryInput,
} from '@ai-pier/core';
import {
  serverExtensionVersion,
  type PierServerExtension,
  type PierServerExtensionHost,
} from '@ai-pier/core/runtime';
import { RecursiveDelegationEngine } from './engine.ts';
import { MattersStore, type MatterMemoryStore } from './store.ts';

export { MattersStore, SqliteMatterMemoryStore, type MatterMemoryStore } from './store.ts';
export { RecursiveDelegationEngine } from './engine.ts';

const uuidParam = { type: 'string', minLength: 1, maxLength: 128 };
const sessionIdParam = { type: 'string', minLength: 1, maxLength: 200 };

export interface MattersExtensionOptions {
  memoryStore?: MatterMemoryStore;
  coalesceMs?: number;
}

export function createMattersExtension(options: MattersExtensionOptions = {}): PierServerExtension {
  let store: MattersStore | undefined;
  let engine: RecursiveDelegationEngine | undefined;
  const unsubscribes: Array<() => void> = [];

  return {
    protocolVersion: serverExtensionVersion,
    id: 'matters',
    label: 'Recursive Matters, Memory & Delegation',
    register(host: PierServerExtensionHost) {
      store = new MattersStore(host.stateDir, options.memoryStore);
      engine = new RecursiveDelegationEngine(store, host, {
        coalesceMs: options.coalesceMs,
      });

      const activeStore = store;
      const activeEngine = engine;

      // 1. Subscribe cleanly to Pier's native event stream & human sends.
      unsubscribes.push(host.onEvent((event) => activeEngine.handleEvent(event)));
      unsubscribes.push(host.onHumanSend((sessionId) => activeEngine.handleHumanSend(sessionId)));

      // 2. Strictly opt-in prompt contributor: ONLY fires when caller explicitly passes matterContext
      //    with contextMode === 'collaborate'. Standalone & organize-only sessions get ZERO injection.
      host.registerCreatePromptContributor(({ text, pierMcp, matterContext }) => {
        if (matterContext.contextMode !== 'collaborate') return text;
        const matter = activeStore.requireMatter(matterContext.matterId);
        const ancestors = activeStore.ancestorChain(matter.id);
        const memory = activeStore.effectiveMemory(matter.id);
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
        const binding = activeStore.getBinding(sessionId);
        if (!binding || binding.contextMode !== 'collaborate') return { text };
        const matter = activeStore.getMatter(binding.matterId);
        if (!matter || matter.status !== 'active') return { text };
        const targetSig = `${binding.matterId}:${binding.role}`;
        const intro = activeStore.getIntroductionState(sessionId);
        if (intro.signature === targetSig && intro.requestId !== requestId) {
          return { text };
        }
        const ancestors = activeStore.ancestorChain(matter.id);
        const memory = activeStore.effectiveMemory(matter.id);
        const memoryKeys = [
          ...memory.ancestors.flatMap((g) => g.entries.map((e) => e.key)),
          ...memory.own.map((e) => e.key),
        ];
        const openSupervised = activeStore.listDelegations({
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
            activeStore.markSessionIntroduced(sessionId, targetSig, requestId);
            host.notifyWorkspaceChange();
          },
        };
      });

      // 3. After session creation, persist binding & optional delegation automatically.
      unsubscribes.push(
        host.onSessionCreated(({ sessionId, requestId, matterContext }) => {
          if (!matterContext) return;
          const role = matterContext.role ?? 'member';
          const contextMode = matterContext.contextMode ?? 'organize';
          activeStore.assignSession(matterContext.matterId, {
            sessionId,
            role,
            contextMode,
          });
          if (contextMode === 'collaborate') {
            activeStore.markSessionIntroduced(
              sessionId,
              `${matterContext.matterId}:${role}`,
              requestId,
            );
          }
          if (matterContext.supervisorSessionId && matterContext.goal) {
            const existing = activeStore
              .listDelegations({
                supervisorSessionId: matterContext.supervisorSessionId,
                childSessionId: sessionId,
                onlyOpen: true,
              })
              .find((d) => d.matterId === matterContext.matterId);
            if (!existing) {
              const delegation = activeStore.createDelegation({
                matterId: matterContext.matterId,
                supervisorSessionId: matterContext.supervisorSessionId,
                childSessionId: sessionId,
                goal: matterContext.goal,
                acceptanceCriteria: matterContext.acceptanceCriteria,
                maxAutoRounds: matterContext.maxAutoRounds,
              });
              activeEngine.markChildRunning(delegation.id, sessionId);
            }
          }
          host.notifyWorkspaceChange();
        }),
      );

      async function buildMatterContext(
        matterId: string,
        focusSessionId?: string,
      ): Promise<MatterContextSnapshot> {
        const matter = activeStore.requireMatter(matterId);
        const ancestors = activeStore.ancestorChain(matterId).map((a) => ({
          id: a.id,
          parentId: a.parentId,
          title: a.title,
          summary: a.summary,
        }));
        const allMatters = activeStore.listMatters({ includeArchived: true });
        const allBindings = activeStore.listBindings();
        const allDelegations = activeStore.listDelegations();

        let sessionsById = new Map<string, Session>();
        try {
          const catalog = await host.listSessions();
          sessionsById = new Map(catalog.sessions.map((s) => [s.id, s]));
        } catch {
          // Graceful fallback if catalog read fails transiently.
        }

        const directChildren = allMatters
          .filter((m) => m.parentId === matterId)
          .map((child) => {
            const subtree = activeStore.subtreeIds(child.id);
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
          .filter((b) => b.matterId === matterId)
          .map((b) => {
            const live = sessionsById.get(b.sessionId);
            return {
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
        const focusBinding = focusSessionId ? activeStore.getBinding(focusSessionId) : undefined;

        return {
          matter,
          ancestors,
          children: directChildren,
          memory: activeStore.effectiveMemory(matterId),
          members,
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

        api.get('/matters/workspace', async () => activeStore.workspaceSnapshot());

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
            return { matters: activeStore.listMatters({ parentId, includeArchived }) };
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
                    },
                  },
                },
              },
            },
          },
          async (req) => {
            const matter = activeStore.createMatter(req.body);
            host.notifyWorkspaceChange();
            return matter;
          },
        );

        api.get<{ Params: { matterId: string }; Querystring: { sessionId?: string } }>(
          '/matters/:matterId',
          {
            schema: {
              params: {
                type: 'object',
                required: ['matterId'],
                properties: { matterId: uuidParam },
              },
              querystring: {
                type: 'object',
                additionalProperties: false,
                properties: { sessionId: sessionIdParam },
              },
            },
          },
          async (req) => buildMatterContext(req.params.matterId, req.query.sessionId),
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
                    },
                  },
                },
              },
            },
          },
          async (req) => {
            const matter = activeStore.updateMatter(req.params.matterId, req.body);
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
            const deleted = activeStore.deleteMatter(req.params.matterId);
            if (!deleted) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
            host.notifyWorkspaceChange();
            return { deleted: true, matterId: req.params.matterId };
          },
        );

        api.get<{ Params: { sessionId: string } }>(
          '/matters/sessions/:sessionId/context',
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
            const binding = activeStore.getBinding(req.params.sessionId);
            if (!binding) return { bound: false, sessionId: req.params.sessionId };
            const context = await buildMatterContext(binding.matterId, req.params.sessionId);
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
            const binding = activeStore.assignSession(req.params.matterId, req.body);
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
            const unbound = activeStore.unassignSession(req.params.sessionId);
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
          async (req) => activeStore.effectiveMemory(req.params.matterId),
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
            const entry = activeStore.upsertMemory(req.params.matterId, {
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
            const deleted = activeStore.removeMemory(req.params.matterId, req.params.key);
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
            const delegation = activeStore.createDelegation(req.body);
            activeEngine.observeDelegationCreated(delegation);
            host.notifyWorkspaceChange();
            return activeStore.requireDelegation(delegation.id);
          },
        );

        api.post<{
          Body: {
            matterId: string;
            supervisorSessionId: string;
            agent: Agent;
            cwd: string;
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
                required: ['matterId', 'supervisorSessionId', 'agent', 'cwd', 'text', 'goal'],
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
                      model: { type: 'string', maxLength: 120 },
                      effort: { type: 'string', maxLength: 32 },
                      permissionMode: { type: 'string', maxLength: 64 },
                      provider: { type: 'string', maxLength: 64 },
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
              agent,
              cwd,
              text,
              goal,
              acceptanceCriteria,
              childRole = 'member',
              deviceId,
              settings,
              pierMcp = 'read-write',
              maxAutoRounds,
              requestId = randomUUID(),
            } = req.body;
            activeStore.requireMatter(matterId);
            const receipt = await host.createSession({
              deviceId,
              agent,
              cwd,
              text,
              requestId,
              pierMcp,
              settings,
              matterContext: {
                matterId,
                role: childRole,
                contextMode: 'collaborate',
                supervisorSessionId,
                goal,
                acceptanceCriteria,
                maxAutoRounds,
              },
            });
            const childSessionId = receipt.sessionId;
            let delegation: MatterDelegation | undefined;
            if (childSessionId) {
              delegation = activeStore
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
            const delegation = activeStore.updateDelegation(req.params.delegationId, req.body);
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
          async (req) => activeEngine.escalate(req.params.delegationId, req.body),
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
            const deleted = activeStore.deleteDelegation(req.params.delegationId);
            if (!deleted)
              throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
            host.notifyWorkspaceChange();
            return { deleted: true, delegationId: req.params.delegationId };
          },
        );
      });
    },
    close() {
      for (const stop of unsubscribes.splice(0)) stop();
      engine?.close();
      engine = undefined;
      store?.close();
      store = undefined;
    },
  };
}
